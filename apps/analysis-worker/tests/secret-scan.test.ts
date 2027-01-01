/**
 * A possible secret in the code stops an analysis before anything is sent.
 *
 * What these tests prove:
 *   - plain passwords, home-made API keys and JWT secrets are found, in code and in settings files,
 *     and ordinary code beside them is not
 *   - with one unresolved, the model is never asked anything, by any way in
 *   - the developer is shown the file, the line and the kind, and the value is stored nowhere
 *   - "not a secret" needs a name and a reason, holds for that value only, and the value is still
 *     removed from what is sent
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Analysis } from "../../request-handler/src/analyses.js";
import { startAnalysis } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { readSource } from "../src/analyse.js";
import { connect } from "../src/db.js";
import { draftCandidate } from "../src/discovery-agent.js";
import { type ScanOutcome, scanText } from "../src/redact.js";
import { workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

const found = async (text: string, file = "src/a.ts") => {
  const out: ScanOutcome = await scanText(file, text);
  return out.kind === "stripped" ? out.secrets.map((s) => `${s.line} ${s.type}`) : out.kind;
};

describe("what is found", () => {
  it.each([
    ["a constant", `const password = "hunter2";`],
    ["only letters", `const dbPassword = "monkey";`],
    ["a setting", `connect({ user: "app", password: "hunter2" });`],
    ["a short name", `mail({ auth: { user: "a", pass: "hunter2" } });`],
    ["a fallback", `const DB_PASSWORD = process.env.DB_PASSWORD ?? "hunter2";`],
    ["the older fallback", `const p = { password: process.env["PW"] || 'hunter2' };`],
    ["a comparison", `if (req.body.password === "hunter2") ok();`],
    ["a comparison the other way round", `if ("hunter2" !== password) no();`],
    ["an assignment", `config.db.password = "hunter2";`],
    ["words", `const passphrase = "correct horse battery staple";`],
    ["a default argument", `function login(password = "hunter2") {}`],
    ["a comment", `// old login: password = "hunter2"`],
    ["a comment inside code", `call(1, /* password: "hunter2" */ 2);`],
    ["a screen", `const x = <Login password="hunter2" />;`],
  ])("a plain password: %s", async (_, code) => {
    expect(await found(code, "src/a.tsx")).toEqual(["1 password"]);
  });

  it.each([
    ["a constant", `const API_KEY = "9f8a7b6c5d4e3f2a1b0c";`, "API key"],
    ["a setting", `client({ apiKey: "9f8a7b6c5d4e3f2a1b0c" });`, "API key"],
    ["one word", `const apikey = \`9f8a7b6c5d4e3f2a1b0c\`;`, "API key"],
    ["a header", `fetch(u, { headers: { "x-api-key": "9f8a7b6c5d4e3f2a1b0c" } });`, "API key"],
    ["a class", `class C { private accessKey = "9f8a7b6c5d4e3f2a1b0c"; }`, "key"],
    ["a token", `const accessToken = "9f8a7b6c5d4e3f2a1b0c" as string;`, "token"],
    ["a joined one", `const clientSecret = "9f8a7b6c" + "5d4e3f2a";`, "secret"],
  ])("a generic API key: %s", async (_, code, type) => {
    const at = await found(code);
    expect(new Set(at)).toEqual(new Set([`1 ${type}`]));
  });

  it.each([
    ["a constant", `const JWT_SECRET = "shhh";`],
    ["the usual fallback", `const jwtSecret = process.env.JWT_SECRET || "secret";`],
    ["signing", `jwt.sign({ id: "7" }, "shhhhh", { expiresIn: "1h" });`],
    ["checking", `jsonwebtoken.verify(token, "shhhhh");`],
    ["as bytes", `const jwtKey = new TextEncoder().encode("shhhhhhhhh");`],
  ])("a JWT secret: %s", async (_, code) => {
    expect(await found(code)).toEqual(["1 JWT secret"]);
  });

  it("in settings files and documents, on the right line", async () => {
    expect(await found(`{\n  "db": {\n    "password": "hunter2"\n  }\n}`, "config.json")).toEqual([
      "3 password",
    ]);
    expect(await found(`db:\r\n  user: app\r\n  password: hunter2\r\n`, "config.yml")).toEqual([
      "3 password",
    ]);
    expect(await found("Start with\n\n    JWT_SECRET=abcd1234\n", "README.md")).toEqual(["3 JWT secret"]);
  });

  it.each([
    `const password = process.env.PASSWORD;`,
    `const password = req.body.password ?? "";`,
    `const jwtSecret = getSecret("JWT_SECRET");`,
    `const field = { type: "password", name: "password", placeholder: "Your password" };`,
    `const labels = { password: "Enter your password" };`,
    `const passwordField = "user_password"; const tokenUrl = "/oauth/token";`,
    `const schema = { token: { type: "string" }, password: "string" };`,
    `fetch(u, { credentials: "include" });`,
    `const apiKey = "<your-api-key>"; const key = "tickets:open:list";`,
    `const h = { authorization: \`Bearer \${token}\` };`,
    `const keyboard = "qwertyuiop"; const monkey = "bananas-and-more";`,
    `sign(payload, key); jwt.verify(token, publicKey, { audience: "helpdesk" });`,
    `const tick = ok ? "PASS" : "FAIL"; const kind = a === "x_token" ? "x_token" : "signed_token";`,
  ])("not a secret: %s", async (code) => {
    expect(await found(code)).toBe("clean");
  });

  it("a package whose name ends in pass is not a password", async () => {
    expect(await found(`{ "@acme/dev-pass": "workspace:*" }`, "package.json")).toBe("clean");
  });

  it("two rules that find overlapping text remove all of it, once", async () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const out = await scanText("a.ts", `const apiKey = "${key}"; const after = "kept";`);
    expect(out).toMatchObject({ kind: "stripped", found: 1 });
    expect((out as { text: string }).text).toBe(`const apiKey = "[secret removed]"; const after = "kept";`);
  });
});

const run = promisify(execFile);
const KEY = "k".repeat(43);
const PASSWORD = "hunter2-Sup3r";
const ROUTE = `if (req.method === "GET" && path === "/things") list();\n`;
let sql: ReturnType<typeof connect>;
let apiSql: ReturnType<typeof makeSql>;
let api: Server;
let repo: string;

async function commit(files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), content);
  }
  await run("git", ["-C", repo, "add", "-A"]);
  await run("git", [
    "-C",
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "x",
  ]);
}
const base = () => `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/helpdesk/analyses`;
/** Starts and runs one analysis, and says what the website would show and what the model was sent. */
async function analyse() {
  const { model, prompts } = recordedModel([
    { object: { ...RECORDED["GET /tickets"], evidence: [{ file: "src/app.ts", line: 1, supports: "x" }] } },
  ]);
  const started = await startAnalysis(apiSql, "helpdesk", "sara");
  if (!started.ok) throw new Error(started.reason);
  await workOnce(sql, "w", {
    repoPath: repo,
    model,
    provider: "ollama",
    limits: { maxSeconds: 60, maxCostUsd: 2 },
  });
  const { analyses } = (await (await fetch(base())).json()) as { analyses: Analysis[] };
  return { analysis: analyses[0] as Analysis, sent: prompts.map((p) => p.text) };
}
async function mark(number: number, body: object) {
  const res = await fetch(`${base()}/${number}/not-secrets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}

beforeAll(async () => {
  await push();
  sql = connect();
  apiSql = makeSql();
  api = createAccessApi(apiSql, noSignIn).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
});
beforeEach(async () => {
  process.env.SECRET_SCAN_KEY = KEY;
  await sql`delete from job where status = 'submitted'`;
  await seed();
  await agree(sql);
  await sql`update project set source_subpath = null where slug = 'helpdesk'`;
  repo = await mkdtemp(join(tmpdir(), "gatehouse-secret-"));
  await run("git", ["-C", repo, "init", "-q"]);
});
afterEach(() => rm(repo, { recursive: true, force: true, maxRetries: 3 }));
afterAll(async () => {
  await seed();
  await new Promise((r) => api.close(r));
  await apiSql.end();
  await sql.end();
});

describe("what happens then", () => {
  it.each([
    ["a plain password", `const password = "${PASSWORD}";`, "password"],
    ["a generic API key", `const API_KEY = "9f8a7b6c5d4e3f2a1b0c";`, "API key"],
    ["a JWT secret", `const JWT_SECRET = "9f8a7b6c5d4e3f2a1b0c";`, "JWT secret"],
  ])("%s stops the analysis, with nothing sent", async (_, code, type) => {
    await commit({ "src/app.ts": ROUTE, "src/config.ts": `// settings\n${code}\n` });
    const { analysis, sent } = await analyse();
    expect(sent).toEqual([]);
    expect(analysis).toMatchObject({ status: "blocked", proposals: [] });
    expect(analysis.failureReason).toContain("nothing was sent to the AI");
    expect(analysis.found).toHaveLength(1); // the list needs no AI
    expect(analysis.secrets).toEqual([
      { id: 0, file: "src/config.ts", line: 2, type, canClear: true, cleared: false, inTest: false },
    ]);
  });

  it("the value is not stored, and neither it nor its fingerprint is shown", async () => {
    await commit({ "src/app.ts": `${ROUTE}const password = "${PASSWORD}";\n` });
    const { analysis } = await analyse();
    const [row] = await sql`select i::text as all, j::text as job, i.secrets from source_index i
      join job j on j.id = i.job_id where j.id = ${analysis.id}`;
    expect(row?.all + row?.job).not.toContain(PASSWORD);
    expect(row?.secrets[0].fingerprint).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(analysis)).not.toContain(row?.secrets[0].fingerprint);
  });

  it("the agent itself refuses, so no other way of running it can send", async () => {
    await commit({ "src/app.ts": ROUTE, "src/config.ts": `const password = "${PASSWORD}";` });
    const read = await readSource(repo, "x");
    const { model, calls } = recordedModel([{ object: RECORDED["GET /tickets"] }]);
    const [candidate] = read.workList.candidates;
    if (!candidate) throw new Error("no route was found");
    const out = await draftCandidate({ model, candidate, files: read.files, policy: "" });
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("src/config.ts") });
    expect(calls()).toBe(0);
  });

  it("a secret in the policy text stops it too, and is not kept with the analysis", async () => {
    await commit({ "src/app.ts": ROUTE });
    await sql`update project set source_policy = ${`Own tickets only.\npassword: ${PASSWORD}`} where slug = 'helpdesk'`;
    const { analysis, sent } = await analyse();
    expect(sent).toEqual([]);
    expect(analysis).toMatchObject({
      status: "blocked",
      failureReason:
        "1 possible secret was found in the code or your policy text, so nothing was sent to the AI",
      secrets: [{ file: "Your policy text", line: 2, type: "password", canClear: true }],
    });
    const [job] = await sql`select policies::text as policies from job where id = ${analysis.id}`;
    expect(job?.policies).toContain("Own tickets only.");
    expect(job?.policies).not.toContain(PASSWORD);

    // Marked, it runs, and the value is still taken out.
    await mark(analysis.number, { ids: [0], decidedBy: "sara", reason: "made up" });
    const again = await analyse();
    expect(again.analysis.status).toBe("ready_for_review");
    expect(again.sent[0]).toContain("Own tickets only.");
    expect(again.sent.join()).not.toContain(PASSWORD);
  });

  it("a policy that cannot be scanned is not sent", async () => {
    await commit({ "src/app.ts": ROUTE });
    await sql`update project set source_policy = ${"a ".repeat(600_000)} where slug = 'helpdesk'`;
    const { analysis, sent } = await analyse();
    expect(sent).toEqual([]);
    expect(analysis).toMatchObject({
      status: "failed",
      failureReason: expect.stringContaining("policy text was not sent"),
    });
  });

  it("clean code is analyzed as before", async () => {
    await commit({ "src/app.ts": ROUTE });
    const { analysis, sent } = await analyse();
    expect(analysis).toMatchObject({ status: "ready_for_review", secrets: [] });
    expect(sent.length).toBeGreaterThan(0);
  });

  it("marked as not a secret, the analysis runs, and the value is still removed", async () => {
    await commit({
      "src/app.ts": `${ROUTE.replace("list()", "list(password)")}const password = "${PASSWORD}";\n`,
    });
    const first = (await analyse()).analysis;
    const ok = { ids: [0], decidedBy: "sara", reason: "made up, for tests" };
    expect((await mark(first.number, { ...ok, reason: " " })).status).toBe(422);
    expect((await mark(first.number, { ...ok, ids: [0, 1] })).status).toBe(409);
    expect(await sql`select 1 from not_a_secret`).toHaveLength(0); // all of them or none
    expect((await mark(first.number, ok)).status).toBe(200);
    expect(await sql`select file, line, type, decided_by, reason from not_a_secret`).toEqual([
      { file: "src/app.ts", line: 2, type: "password", decided_by: "sara", reason: "made up, for tests" },
    ]);

    const second = await analyse();
    expect(second.analysis.status).toBe("ready_for_review");
    expect(second.sent.join()).toContain("[secret removed]");
    expect(second.sent.join()).not.toContain(PASSWORD);
    expect((await mark(second.analysis.number, ok)).error).toContain("not stopped by a possible secret");
  });

  it("all findings in test files can be marked in one go, and nothing outside them comes along", async () => {
    const line = (value: string) => `const password = "${value}";\n`;
    await commit({
      "src/app.ts": ROUTE.replace("list()", "list(password)"),
      "src/config.ts": line("a-real-one"),
      "test/login.js": line(PASSWORD),
      "src/user.test.ts": line("another-made-up-one"),
    });
    const { analysis, sent } = await analyse();
    expect(sent).toEqual([]); // test files are scanned like any other
    const inTest = analysis.secrets.filter((s) => s.inTest);
    expect(inTest.map((s) => s.file).sort()).toEqual(["src/user.test.ts", "test/login.js"]);

    const ok = { decidedBy: "sara", reason: "made up, for tests", testFilesOnly: true };
    const every = analysis.secrets.map((s) => s.id);
    expect(every).toHaveLength(3);
    const out = await mark(analysis.number, { ...ok, ids: every });
    expect(out).toMatchObject({ status: 409, error: expect.stringContaining("not in a test file") });
    expect(await sql`select 1 from not_a_secret`).toHaveLength(0);
    expect((await mark(analysis.number, { ...ok, reason: "", ids: inTest.map((s) => s.id) })).status).toBe(
      422,
    );
    expect((await mark(analysis.number, { ...ok, ids: inTest.map((s) => s.id) })).status).toBe(200);
    // The one that may be real still stops it.
    const again = await analyse();
    expect(again.analysis.status).toBe("blocked");
    expect(again.analysis.secrets.filter((s) => !s.cleared).map((s) => s.file)).toEqual(["src/config.ts"]);
    expect(again.sent).toEqual([]);
  });

  it("it holds when the line moves, and not for another value or another file", async () => {
    const line = (value: string) => `const password = "${value}";\n`;
    await commit({ "src/app.ts": ROUTE, "src/config.ts": line(PASSWORD) });
    await mark((await analyse()).analysis.number, { ids: [0], decidedBy: "sara", reason: "test" });

    await commit({ "src/config.ts": `// moved\n\n${line(PASSWORD)}` });
    expect((await analyse()).analysis.status).toBe("ready_for_review");
    await commit({ "src/config.ts": line("a-real-one-now") });
    expect((await analyse()).analysis).toMatchObject({ status: "blocked", secrets: [{ line: 1 }] });
    await commit({ "src/config.ts": line(PASSWORD), "src/other.ts": line(PASSWORD) });
    expect((await analyse()).analysis).toMatchObject({
      status: "blocked",
      secrets: [{ file: "src/other.ts" }],
    });
  });

  it("without a key it still blocks, and nothing can be marked", async () => {
    process.env.SECRET_SCAN_KEY = "";
    await commit({ "src/app.ts": `${ROUTE}const password = "${PASSWORD}";\n` });
    const { analysis, sent } = await analyse();
    expect(sent).toEqual([]);
    expect(analysis).toMatchObject({ status: "blocked", secrets: [{ canClear: false }] });
    const out = await mark(analysis.number, { ids: [0], decidedBy: "sara", reason: "x" });
    expect(out).toMatchObject({ status: 409, error: expect.stringContaining("SECRET_SCAN_KEY") });
  });
});

it("HelpDesk itself has none", async () => {
  const read = await readSource(join(import.meta.dirname, "../../../fixtures/helpdesk"), "working copy");
  expect(read.secrets).toEqual([]);
});

it("a helper that could not be read is named to the AI, and to the developer whatever the AI says", async () => {
  await commit({
    "src/app.ts":
      'if (req.method === "GET" && path === "/things") if (isOwner()) list();\nimport { isOwner } from "./gone.js";\n',
  });
  const { analysis, sent } = await analyse();
  expect(sent.join()).toMatch(/<not-shown [^>]*>\nused in src\/app.ts: isOwner \(line 1\)\n<\/not-shown>/);
  expect(analysis.status).toBe("ready_for_review");
  const found = await sql`select f.level, f.message, f.file, f.line from finding f
    where f.message like 'The AI was not shown "isOwner"%'`;
  expect(found).toEqual([
    {
      level: "warning",
      message: expect.stringContaining('"./gone.js" was not found'),
      file: "src/app.ts",
      line: 1,
    },
  ]);
});

/** A helper that takes more than half of what one question may hold. */
const long = (name: string) => `const ${name} = () => [\n${'  "a line of this helper",\n'.repeat(240)}];\n`;
it("helpers that did not fit are one warning that names them all, beside the one that was not found", async () => {
  await commit({
    "src/app.ts": `if (req.method === "GET" && path === "/things") list(isOwner(), first(), second(), third());
import { isOwner } from "./gone.js";
import { first, second, third } from "./long.js";
`,
    "src/long.ts": `export ${long("first")}export ${long("second")}export ${long("third")}`,
  });
  const { sent } = await analyse();
  expect(sent.join()).toContain("used in src/app.ts: isOwner (line 1), second (line 1), third (line 1)");
  const found = await sql`select f.message from finding f where f.message like 'The AI was not shown %'`;
  expect(found.map((f) => f.message).sort()).toEqual([
    expect.stringMatching(/"isOwner", which this uses: .*whether it keeps customers/),
    expect.stringMatching(
      /"second", "third", which this uses: together they are too long .*whether they keep customers/,
    ),
  ]);
});

it("one helper that did not fit has a warning too", async () => {
  await commit({
    "src/app.ts": `if (req.method === "GET" && path === "/things") list(first(), second());
import { first, second } from "./long.js";
`,
    "src/long.ts": `export ${long("first")}export ${long("second")}`,
  });
  await analyse();
  const found = await sql`select f.message from finding f where f.message like 'The AI was not shown %'`;
  expect(found.map((f) => f.message)).toEqual([
    expect.stringMatching(/"second", which this uses: it did not fit\. .*whether it keeps customers/),
  ]);
});

it("when no helper is missing, nothing is said about it", async () => {
  await commit({ "src/app.ts": 'if (req.method === "GET" && path === "/things") list();\n' });
  const { sent } = await analyse();
  expect(sent.join()).toContain("/things");
  expect(sent.join()).not.toContain("<not-shown content");
  expect(await sql`select 1 from finding f where f.message like 'The AI was not shown %'`).toEqual([]);
});

it("the AI is told of the nearest thirty helpers it cannot see, and the developer of all", async () => {
  const names = Array.from({ length: 33 }, (_, i) => `help${i}`);
  const uses = names.map((n) => `${n}()`).join(", ");
  await commit({
    "src/app.ts": `if (req.method === "GET" && path === "/things") list(${uses});
import { ${names.join(", ")} } from "./gone.js";
`,
  });
  const { sent } = await analyse();
  expect(sent.join()).toMatch(/, help29 \(line 1\)\nand 3 more\n<\/not-shown>/);
  const found = await sql`select f.message from finding f where f.message like 'The AI was not shown "help%'`;
  expect(found).toHaveLength(33);
});
