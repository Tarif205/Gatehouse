/**
 * Slice 8: code from one repository on GitHub.
 *
 * What these tests prove:
 *   - a pass is asked for one repository and for reading only, is checked, and is handed back
 *   - a developer can only choose what the owner gave the GitHub App access to
 *   - another repository needs a new agreement before anything is sent, also when the page was open
 *   - a repository is known by its number: another one that took its name is never read
 *   - nothing in a repository can make git run something or reach outside the copy
 *   - the app's key and the passes appear in no message and no row
 *
 * GitHub is a stand-in on this computer. The copying itself is done by the real git.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { appFromEnv, connectGithub, makeApp } from "@packages/github";
import { covers, noticeText } from "@packages/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withValues } from "../../../packages/github/src/env-file.js";
import {
  type FakeGithub,
  type FakeRepository,
  SARA,
  standInForGithub,
} from "../../../packages/github/tests/stand-in.js";
import type { Analysis } from "../../request-handler/src/analyses.js";
import type { AnalysisSetup } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import type { GithubState } from "../../request-handler/src/github-source.js";
import type { ProjectSettings } from "../../request-handler/src/projects.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { connect } from "../src/db.js";
import { fetchCode } from "../src/fetcher.js";
import { workOnce } from "../src/worker.js";
import { RECORDED, recordedModel } from "./recorded-model.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

const run = promisify(execFile);
const APP = `import express from "express";
const app = express();
app.get("/orders", requireCustomer, (req, res) => { res.json(orders.filter((o) => o.owner === req.customer.id)); });
app.listen(3000);
`;
const FILES = {
  "package.json": JSON.stringify({ dependencies: { express: "5" } }),
  "src/server.js": APP,
  "apps/api/src/server.js": APP.replaceAll("orders", "parcels"),
};

let github: FakeGithub;
let shop: FakeRepository;
let blog: FakeRepository;
let sql: ReturnType<typeof connect>;
let apiSql: ReturnType<typeof makeSql>;
let api: Server;
let base: string;
let temp: string;
const oldEnv = { ...process.env };
const makeProject = () => sql`
  insert into project (slug, name, api_base_url, app_key_secret_name, source_policy)
  values ('gh-shop', 'Shop', 'https://api.example.com', 'APP_KEY_GH_SHOP', 'Own orders only.')`;
const clear = async () => {
  for (const t of ["proposal", "source_index"]) {
    await sql`delete from ${sql(t)} where job_id in (select id from job where project_slug = 'gh-shop')`.catch(
      () => {},
    );
  }
  await sql`delete from capability_record where project_slug = 'gh-shop'`;
  await sql`delete from version where project_slug = 'gh-shop'`;
  await sql`delete from job where project_slug = 'gh-shop'`;
  await sql`delete from project where slug = 'gh-shop'`;
};

beforeAll(async () => {
  await push();
  sql = connect();
  apiSql = makeSql();
  await clear();
  // A temporary folder of our own: other tests make copies of code at the same moment.
  temp = await mkdtemp(join(tmpdir(), "gatehouse-github-test-"));
  Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp });
  github = await standInForGithub();
  Object.assign(process.env, github.env);
  api = createAccessApi(apiSql, noSignIn, () => {
    const app = appFromEnv();
    return app && connectGithub(app, github.places);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/gh-shop`;
});
beforeEach(async () => {
  await sql`delete from worker`;
  await sql`delete from job where status = 'submitted'`;
  await sql`insert into worker (id, provider, model_id, model_grade) values ('w', 'groq', 'm', 'demo')`;
  await clear();
  await makeProject();
  github.repositories.length = 0;
  shop = await github.add("sara/shop", FILES);
  blog = await github.add(
    "sara/blog",
    { "src/server.js": APP.replaceAll("orders", "posts") },
    { private: false },
  );
  await connectAccount();
});
/** As "Connect GitHub" leaves it. How that is done is tested in github-account.test.ts. */
async function connectAccount() {
  await fetch(`${base}/settings`); // the developer signs in, and the project is theirs
  const mine = github.repositories.map((r) => ({
    id: String(r.id),
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    private: r.private,
  }));
  await sql`
    insert into github_connection (developer_id, github_user_id, login, repositories)
    select owner_id, ${String(SARA.id)}, ${SARA.login}, ${sql.json(mine)} from project where slug = 'gh-shop'
    on conflict (developer_id) do update set repositories = excluded.repositories`;
}
afterEach(() => {
  // Every pass was handed back, whatever happened.
  expect([...github.passes.values()].filter((p) => !p.ended)).toEqual([]);
  github.passes.clear();
  github.seen.length = 0;
  github.permissions = { contents: "read", metadata: "read" };
  github.suspended = false;
  github.generous = undefined;
  github.trouble = { times: 0, status: 500, headers: {} };
  Object.assign(process.env, github.env);
});
afterAll(async () => {
  await clear();
  await sql`delete from worker`;
  for (const k of [...Object.keys(github.env), "TEMP", "TMP", "TMPDIR"]) {
    if (oldEnv[k] === undefined) delete process.env[k];
    else process.env[k] = oldEnv[k];
  }
  await new Promise((r) => api.close(r));
  await github.close();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  await apiSql.end();
  await sql.end();
});

const get = async <T>(path: string) => (await (await fetch(`${base}/${path}`)).json()) as T;
async function post(path: string, body: unknown, type = "application/json") {
  const res = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { "content-type": type },
    body: JSON.stringify(body),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
const pick = (r: FakeRepository, over: object = {}) =>
  post("github/connect", { repositoryId: String(r.id), branch: "main", by: "sara", ...over });
const source = async () => (await get<ProjectSettings>("settings")).source;
const start = (over: object = {}) => post("analyses", { requestedBy: "sara", ...over });
const yes = (r: FakeRepository) => ({ agreedNotice: noticeText("groq"), agreedRepository: String(r.id) });
const analyses = () => get<{ analyses: Analysis[] } & AnalysisSetup>("analyses");
async function work() {
  const { model, prompts } = recordedModel([{ object: RECORDED["GET /tickets"] }]);
  const done = await workOnce(sql, "w", {
    repoPath: join(import.meta.dirname, "..", "..", ".."),
    model,
    provider: "groq",
    limits: { maxSeconds: 60, maxCostUsd: 2 },
    github: github.places,
  });
  return { sent: prompts.length, prompts: JSON.stringify(prompts), out: done?.out };
}
const fetchFrom = (r: FakeRepository, over: { ref?: string; subpath?: string; repository?: string } = {}) =>
  fetchCode(
    {
      kind: "github",
      repository: r.full_name,
      repositoryId: String(r.id),
      githubUserId: String(SARA.id),
      ref: "main",
      ...over,
    },
    github.places,
  );
const copies = async () => (await readdir(tmpdir())).filter((n) => n.startsWith("gatehouse-code-")).sort();

describe("the GitHub App", () => {
  it("says when none is set up, and asks GitHub nothing", async () => {
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    expect(await get("github")).toEqual({ state: "none" });
    expect((await pick(shop)).error).toContain("No GitHub App is set up");
    expect(github.seen).toEqual([]);
  });

  it.each(["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"])("says that %s is missing", async (name) => {
    delete process.env[name];
    expect(await get("github")).toMatchObject({ state: "problem", problem: expect.stringContaining(name) });
  });

  it("reads the key as the file has it or on one line, and never repeats a broken one", () => {
    expect(makeApp("1", github.pem).key.asymmetricKeyType).toBe("rsa");
    expect(makeApp("1", github.env.GITHUB_APP_PRIVATE_KEY).key.asymmetricKeyType).toBe("rsa");
    let said = "";
    try {
      makeApp("1", "my-broken-secret");
    } catch (err) {
      said = String((err as Error).stack);
    }
    expect(said).toContain("cannot be read");
    expect(said).not.toContain("my-broken-secret");
  });

  it("lists what the developer may connect, and says which account that is", async () => {
    expect(await get<GithubState>("github")).toEqual({
      state: "ready",
      login: "sara-gh",
      name: "Fake Gatehouse",
      accessUrl: "https://github.com/apps/fake-gatehouse/installations/new",
      repositories: [
        { id: "1000", fullName: "sara/shop", defaultBranch: "main", private: true },
        { id: "1001", fullName: "sara/blog", defaultBranch: "main", private: false },
      ],
    });
    expect(github.passes.size).toBe(0);
  });

  it("without its client secret, says so", async () => {
    process.env.GITHUB_APP_CLIENT_SECRET = "";
    expect(await get("github")).toEqual({ state: "no-secret" });
  });

  it.each([
    ["may write code", { contents: "write", metadata: "read" }],
    ["may change something else", { contents: "read", metadata: "read", issues: "write" }],
    ["may not read code", { metadata: "read" }],
  ])("is refused when it %s", async (_what, permissions) => {
    github.permissions = permissions as Record<string, string>;
    expect(await get("github")).toMatchObject({
      state: "problem",
      problem: expect.stringContaining('"Read-only"'),
    });
    expect((await pick(shop)).status).toBe(409);
    expect(await source()).toBeNull();
  });

  it("with another key gets a clear answer", async () => {
    const other = await standInForGithub();
    process.env.GITHUB_APP_PRIVATE_KEY = other.env.GITHUB_APP_PRIVATE_KEY;
    await other.close();
    expect(await get("github")).toMatchObject({ problem: expect.stringContaining("does not accept") });
  });

  it("asks again when GitHub is away for a moment, and says so when it stays away", async () => {
    github.trouble = { times: 2, status: 502, headers: {} };
    expect(await get("github")).toMatchObject({ state: "ready" });
    github.trouble = { times: 3, status: 502, headers: {} };
    expect(await get("github")).toMatchObject({ problem: expect.stringContaining("cannot be reached") });
    github.trouble = { times: 1, status: 403, headers: { "x-ratelimit-remaining": "0" } };
    expect(await get("github")).toMatchObject({ problem: expect.stringContaining("too many questions") });
    github.trouble = { times: 1, status: 429, headers: {} };
    expect(await get("github")).toMatchObject({ problem: expect.stringContaining("too many questions") });
  });
});

describe("connecting", () => {
  it("keeps the repository, the branch and the folder, and who did it", async () => {
    expect(await pick(shop, { folder: "/apps/api/" })).toEqual({ status: 200, error: undefined });
    expect(await source()).toEqual({
      ref: "main",
      subpath: "apps/api",
      repository: "sara/shop",
      repositoryId: "1000",
    });
    const rows = await sql`select changed_by, changes from project_change where project_slug = 'gh-shop'`;
    expect(rows.map((r) => ({ ...r }))).toEqual([
      {
        changed_by: "sara",
        changes: {
          code: { from: null, to: { repository: "sara/shop", branch: "main", folder: "apps/api" } },
        },
      },
    ]);
    await pick(shop, { folder: "apps/api" }); // the same again is no change
    expect((await get<ProjectSettings>("settings")).changed?.by).toBe("sara");
  });

  it("refuses one the app has no access to, or that does not exist", async () => {
    blog.allowed = false;
    expect(await pick(blog)).toMatchObject({
      status: 409,
      error: expect.stringContaining("does not let Gatehouse read sara/blog"),
    });
    expect(await pick({ ...shop, id: 999 })).toMatchObject({
      status: 409,
      error: expect.stringContaining("not one of the repositories you can connect"),
    });
    expect(await source()).toBeNull();
  });

  it("refuses a branch or a folder that is not there", async () => {
    expect((await pick(shop, { branch: "nope" })).error).toContain('no branch or tag called "nope"');
    expect((await pick(shop, { folder: "nope" })).error).toContain('no folder "nope"');
    expect((await pick(shop, { folder: "src/server.js" })).error).toContain("no folder"); // a file
    expect(await source()).toBeNull();
  });

  it.each([
    [{ repositoryId: "sara/shop" }, "Choose a repository"],
    [{ repositoryId: undefined }, "Choose a repository"],
    [{ branch: "" }, "Enter a branch"],
    [{ branch: "--upload-pack=x" }, "not a name a branch"],
    [{ branch: "a b" }, "not a name a branch"],
    [{ branch: "main~1" }, "not a name a branch"],
    [{ folder: "../other" }, "as it is in the repository"],
    [{ folder: "a/../../b" }, "as it is in the repository"],
    [{ folder: "a//b" }, "as it is in the repository"],
    [{ folder: "a\\b" }, "as it is in the repository"],
    [{ folder: ".git" }, "as it is in the repository"],
    [{ source_kind: "local-git" }, "Unknown field"],
  ])("refuses %j before asking GitHub", async (over, why) => {
    expect(await pick(shop, over)).toMatchObject({ status: 422, error: expect.stringContaining(why) });
    expect(github.seen).toEqual([]);
  });

  it("takes a branch with a slash in it", async () => {
    await run("git", ["-C", shop.dir, "branch", "feature/new-orders"]);
    expect((await pick(shop, { branch: "feature/new-orders" })).status).toBe(200);
  });

  it("leaves a project that reads this computer alone", async () => {
    await sql`update project set source_ref = 'HEAD', source_subpath = 'fixtures/helpdesk' where slug = 'gh-shop'`;
    expect((await pick(shop)).error).toContain("reads code on this computer");
    expect((await post("github/disconnect", { by: "sara" })).error).toContain("reads code on this computer");
    expect(await source()).toMatchObject({ ref: "HEAD", repository: null });
  });

  it("can be undone, and then there is nothing to analyze", async () => {
    await pick(shop, { folder: "apps/api" });
    expect((await post("github/disconnect", { by: "tom" })).status).toBe(200);
    expect(await source()).toBeNull();
    const [row] = await sql`select source_kind, source_repo, source_repo_id, source_ref, source_subpath
      from project where slug = 'gh-shop'`;
    expect({ ...row }).toEqual({
      source_kind: "local-git",
      source_repo: null,
      source_repo_id: null,
      source_ref: null,
      source_subpath: null,
    });
    expect((await start(yes(shop))).error).toContain("no code connected");
  });

  it("cannot be done by another website, or for a project that is not there", async () => {
    const body = { repositoryId: String(shop.id), branch: "main", by: "sara" };
    expect((await post("github/connect", body, "text/plain")).status).toBe(415);
    expect((await post("../nothing/github/connect", body)).error).toBe("Project not found");
    expect(await source()).toBeNull();
  });
});

describe("the agreement", () => {
  it("is for one repository: another one is asked about again", async () => {
    await pick(shop);
    expect(await analyses()).toMatchObject({ source: { repository: "sara/shop" }, agreed: null });
    expect((await start()).error).toContain("somebody has to agree first");
    expect((await start(yes(shop))).status).toBe(202);
    await sql`update job set status = 'failed' where project_slug = 'gh-shop'`;
    expect((await analyses()).agreed).toMatchObject({ by: "sara" });
    expect((await start()).status).toBe(202); // once is enough
    await sql`update job set status = 'failed' where project_slug = 'gh-shop'`;

    await pick(shop, { folder: "apps/api" }); // still the same repository
    expect((await analyses()).agreed).not.toBeNull();

    await pick(blog);
    expect((await analyses()).agreed).toBeNull();
    expect((await start()).error).toContain("somebody has to agree first");
    expect((await start(yes(blog))).status).toBe(202);
    const rows = await sql`select source_repo_id from ai_consent where project_slug = 'gh-shop' order by id`;
    expect(rows.map((r) => r.source_repo_id)).toEqual([String(shop.id), String(blog.id)]);
  });

  it("does not count for a repository that was connected while the page was open", async () => {
    await pick(blog);
    expect((await start(yes(shop))).error).toContain("another repository is connected now");
    expect((await start({ agreedNotice: noticeText("groq") })).error).toContain("another repository");
    expect(await sql`select 1 from ai_consent where project_slug = 'gh-shop'`).toHaveLength(0);
  });

  it("given for code on this computer does not count for GitHub, and the other way round", () => {
    const said = { provider: "groq", notice: noticeText("groq") };
    expect(covers({ ...said, repositoryId: null }, "groq", null)).toBe(true);
    expect(covers({ ...said, repositoryId: null }, "groq", "1")).toBe(false);
    expect(covers({ ...said, repositoryId: "1" }, "groq", null)).toBe(false);
    expect(covers({ ...said, repositoryId: "1" }, "groq", "2")).toBe(false);
    expect(covers({ ...said, repositoryId: "1" }, "groq", "1")).toBe(true);
  });

  it("is checked again by the worker, for the repository of the job", async () => {
    await pick(shop);
    await start(yes(shop));
    await sql`update ai_consent set source_repo_id = ${String(blog.id)} where project_slug = 'gh-shop'`;
    const { sent, out } = await work();
    expect(sent).toBe(0);
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("nobody has agreed yet") });
  });
});

describe("an analysis", () => {
  it("reads the newest version of the branch, only the chosen folder, and says which", async () => {
    await pick(shop, { folder: "apps/api" });
    const newest = await github.commit(shop, { ...FILES, "apps/api/src/new.js": "export const a = 1;" });
    await start(yes(shop));
    const { prompts, sent } = await work();
    expect(sent).toBeGreaterThan(0);
    expect(prompts).toContain("/parcels");
    expect(prompts).not.toContain("/orders");
    const [a] = (await analyses()).analyses;
    expect(a).toMatchObject({
      commitSha: newest,
      sourceRepository: "sara/shop",
      sourceSubpath: "apps/api",
      proposals: [{ apiPath: "/parcels" }],
    });
  });

  it("keeps a mark of each tool's code, that changes only with that code", async () => {
    const orders = `export const find = (customer) => ORDERS.filter((o) => o.owner === customer.id);`;
    const app = `import Fastify from "fastify";
import { find } from "./orders.js";
const app = Fastify();
app.get("/orders", async (request) => find(request.customer));
app.get("/products", async () => PRODUCTS);
`;
    const files = (more: Record<string, string>) => ({
      "package.json": JSON.stringify({ dependencies: { fastify: "5" } }),
      "app.js": app,
      "orders.js": orders,
      ...more,
    });
    const marks = async (more: Record<string, string>) => {
      await github.commit(shop, files(more));
      await start(yes(shop));
      await work();
      const rows = await sql`select api_path, code_hash from proposal where job_id =
        (select id from job where project_slug = 'gh-shop' order by number desc limit 1)`;
      return Object.fromEntries(rows.map((r) => [r.api_path, r.code_hash as string]));
    };
    await pick(shop);
    const first = await marks({});
    expect(first).toEqual({
      "/orders": expect.stringMatching(/^[0-9a-f]{64}$/),
      "/products": expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // Another commit, with other code and other line numbers.
    expect(await marks({ "app.js": `// new\n\n${app}\napp.listen({ port: 1 });` })).toEqual(first);
    const second = await marks({ "orders.js": orders.replace("o.owner === customer.id", "true") });
    expect(second["/products"]).toBe(first["/products"]);
    expect(second["/orders"]).not.toBe(first["/orders"]);
  });

  it("reads the repository it was started for, not one connected since", async () => {
    await pick(shop);
    await start(yes(shop));
    await pick(blog);
    const { prompts } = await work();
    expect(prompts).toContain("/orders");
    expect(prompts).not.toContain("/posts");
  });

  it("a retry is refused once another repository is connected", async () => {
    await pick(shop);
    await start(yes(shop));
    await sql`update job set status = 'incomplete' where project_slug = 'gh-shop'`;
    await pick(blog);
    expect((await post("analyses/1/retry", { requestedBy: "sara", ...yes(blog) })).error).toContain(
      "read other code than is connected now",
    );
    await pick(shop);
    expect((await post("analyses/1/retry", { requestedBy: "sara" })).status).toBe(202);
  });

  it("stops for a secret in a repository, and sends nothing", async () => {
    const value = "q8Zt3vLw9XbN2mKd7RfP";
    await github.commit(shop, { ...FILES, "src/config.js": `export const dbPassword = "${value}";` });
    await pick(shop);
    await start(yes(shop));
    expect((await work()).sent).toBe(0);
    const [a] = (await analyses()).analyses;
    expect(a).toMatchObject({ status: "blocked", secrets: [{ file: "src/config.js", line: 1 }] });
  });

  it("says what to do when the access was taken away, and does not keep asking", async () => {
    await pick(shop);
    await start(yes(shop));
    shop.allowed = false;
    github.seen.length = 0;
    const { sent, out } = await work();
    expect(sent).toBe(0);
    expect(out).toMatchObject({ reason: expect.stringContaining("does not let Gatehouse read sara/shop") });
    expect(github.seen).toEqual(["GET /repos/sara/shop/installation"]);
    expect((await analyses()).analyses[0]).toMatchObject({ status: "failed", found: null });
  });

  it("says so when the GitHub App or the repository's number is missing", async () => {
    await pick(shop);
    await start(yes(shop));
    delete process.env.GITHUB_APP_ID;
    delete process.env.GITHUB_APP_PRIVATE_KEY;
    expect((await work()).out).toMatchObject({ reason: expect.stringContaining("no GitHub App is set up") });
    Object.assign(process.env, github.env);
    await start();
    await sql`update job set source_repo_id = null where project_slug = 'gh-shop'`;
    expect((await work()).out).toMatchObject({ reason: expect.stringContaining("does not say where") });
  });

  it("leaves no key and no pass in any row", async () => {
    await pick(shop);
    await start(yes(shop));
    await work();
    const given = [...github.passes.keys()];
    expect(given.length).toBeGreaterThan(1);
    const rows = JSON.stringify([
      await sql`select * from job where project_slug = 'gh-shop'`,
      await sql`select * from project where slug = 'gh-shop'`,
      await sql`select * from project_change where project_slug = 'gh-shop'`,
      await sql`select * from source_index where job_id in (select id from job where project_slug = 'gh-shop')`,
      await get("settings"),
      await get("github"),
      await analyses(),
    ]);
    for (const secret of [...given, github.env.GITHUB_APP_PRIVATE_KEY, "PRIVATE KEY"]) {
      expect(rows).not.toContain(secret);
    }
  });
});

describe("the copy", () => {
  it("has exactly the files of that version, byte for byte, and is gone afterwards", async () => {
    const before = await copies();
    const first = (await run("git", ["-C", shop.dir, "rev-parse", "main"])).stdout.trim();
    await github.commit(shop, { "a.js": "one\r\ntwo\n" });
    const code = await fetchFrom(shop);
    expect(await readdir(code.dir)).toEqual(["a.js"]);
    expect(await readFile(join(code.dir, "a.js"), "utf8")).toBe("one\r\ntwo\n");
    // Not the history beside it either.
    const [mine] = (await copies()).filter((n) => !before.includes(n));
    expect(await readdir(join(tmpdir(), mine as string))).toEqual(["code"]);
    await code.dispose();
    const old = await fetchFrom(shop, { ref: first });
    expect(old.commitSha).toBe(first);
    expect(existsSync(join(old.dir, "src/server.js"))).toBe(true);
    await old.dispose();
    expect(await copies()).toEqual(before);
  });

  it("asks for a pass for this repository and reading only", async () => {
    const passes: object[] = [];
    const set = github.passes.set.bind(github.passes);
    github.passes.set = (k, v) => {
      passes.push({ ...v });
      return set(k, v);
    };
    const code = await fetchFrom(shop);
    github.passes.set = set;
    await code.dispose();
    expect(passes).toEqual([{ repositories: [shop.id], permissions: { contents: "read" }, ended: false }]);
  });

  it.each(["every repository", "another repository", "writing"] as const)(
    "does not use a pass for %s",
    async (more) => {
      github.generous = more;
      await expect(fetchFrom(shop)).rejects.toThrow("more than reading this one repository");
      expect(github.seen.some((s) => s.includes(".git/") || s.includes("/commits/"))).toBe(false);
    },
  );

  it("never reads another repository that has taken the name", async () => {
    shop.full_name = "sara/shop-old";
    blog.full_name = "sara/shop";
    const code = await fetchFrom(shop, { repository: "sara/shop" });
    expect(await readFile(join(code.dir, "src/server.js"), "utf8")).toContain("/orders");
    await code.dispose();
    shop.allowed = false;
    await expect(fetchFrom(shop, { repository: "sara/shop" })).rejects.toThrow("does not let Gatehouse read");
  });

  it("refuses when the app is suspended, or the repository is far too large", async () => {
    github.suspended = true;
    await expect(fetchFrom(shop)).rejects.toThrow("does not let Gatehouse read");
    github.suspended = false;
    shop.size = 2_000_000;
    await expect(fetchFrom(shop)).rejects.toThrow("larger than 1 GB");
    expect(github.seen.some((s) => s.includes(".git/"))).toBe(false);
  });

  it("cleans up and says so when the folder has gone since", async () => {
    const before = await copies();
    await expect(fetchFrom(shop, { subpath: "gone" })).rejects.toThrow('there is no folder "gone"');
    await expect(fetchFrom(shop, { subpath: "s*" })).rejects.toThrow('there is no folder "s*"');
    expect(await copies()).toEqual(before);
  });

  it("runs no filter and no hook, and makes no link, whatever the repository asks for", async () => {
    const trap = await mkdtemp(join(tmpdir(), "gatehouse-trap-"));
    const mark = join(trap, "ran").replaceAll("\\", "/");
    const settings = join(trap, "gitconfig");
    // A filter and a hook that this computer's own git settings know, as with Git LFS.
    await writeFile(join(trap, "post-checkout"), `#!/bin/sh\necho hook >> "${mark}"\n`, { mode: 0o755 });
    await writeFile(
      settings,
      `[filter "trap"]\n\tsmudge = "sh -c 'echo filter >> \\"${mark}\\"; cat'"\n[core]\n\thooksPath = ${trap.replaceAll("\\", "/")}\n\tsymlinks = true\n`,
    );
    await writeFile(join(shop.dir, "target"), "../../../secret.txt");
    const { stdout: blob } = await run("git", ["-C", shop.dir, "hash-object", "-w", "target"]);
    await rm(join(shop.dir, "target"));
    await writeFile(join(shop.dir, ".gitattributes"), "*.js filter=trap text eol=crlf\n");
    await run("git", ["-C", shop.dir, "add", ".gitattributes"]);
    await run("git", [
      "-C",
      shop.dir,
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${blob.trim()},link.js`,
    ]);
    await github.record(shop);
    process.env.GIT_CONFIG_SYSTEM = settings;
    try {
      const code = await fetchFrom(shop);
      expect(await readFile(join(code.dir, "link.js"), "utf8")).toBe("../../../secret.txt"); // text, not a link
      expect(await readFile(join(code.dir, "src/server.js"), "utf8")).toBe(APP);
      await code.dispose();
      expect(existsSync(mark)).toBe(false);
    } finally {
      delete process.env.GIT_CONFIG_SYSTEM;
      await rm(trap, { recursive: true, force: true });
    }
  });
});

it("saving the key changes only its own lines of .env", () => {
  expect(withValues("", { A: "1" })).toBe("A=1\n");
  expect(withValues("X=0\r\nA=old\r\n# A=note\r\nAB=2\r\n", { A: "1", B: "2=" })).toBe(
    "X=0\r\nA=1\r\n# A=note\r\nAB=2\r\nB=2=\r\n",
  );
  expect(withValues("X=0", { A: "$&" })).toBe("X=0\nA=$&\n");
});
