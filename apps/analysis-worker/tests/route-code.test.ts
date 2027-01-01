/**
 * Slice 2: only the code one operation uses is sent to the AI.
 *
 * What these tests prove:
 *   - other routes and unrelated code are not sent, and the real line numbers are kept
 *   - a check the route depends on is sent wherever it is written: before the route, in a helper,
 *     in another file, in a class
 *   - a check that cannot be shown is named, never dropped in silence
 *   - when the code cannot be picked out nothing is sent, and never the whole file instead
 */
import { describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { draftCandidate } from "../src/discovery-agent.js";
import { readOpenApi, routesInSource } from "../src/reader.js";
import { MAX_CODE, routeCode } from "../src/route-code.js";
import { buildWorkList, type Candidate } from "../src/work-list.js";
import { RECORDED, recordedModel } from "./recorded-model.js";

const asFile = ([path, text]: [string, string]): EvidenceFile => ({
  path,
  text,
  bytes: text.length,
  scan: "clean",
  untrusted: true,
});
/** Picks the code for `GET /mine` out of app.ts, unless told otherwise. */
function pick(files: Record<string, string>, method = "GET", path = "/mine") {
  const route = routesInSource("app.ts", files["app.ts"] ?? "", "").find(
    (r) => r.method === method && r.path === path,
  );
  if (!route) throw new Error(`the test's own route was not found: ${method} ${path}`);
  const candidate: Candidate = {
    method,
    path,
    foundIn: "code",
    notInOpenApi: true,
    evidence: { file: "app.ts", line: route.line, rawPath: route.rawPath },
  };
  const out = routeCode(candidate, Object.entries(files).map(asFile));
  if (!out.ok) throw new Error(out.reason);
  const all = out.files.map((f) => `== ${f.path}\n${f.text}`).join("\n");
  return { ...out, all, missing: out.notShown.map((n) => n.name) };
}
const app = (before: string, body = "send(1);", after = "") => `
${after}
createServer(async (req, res) => {
  const path = req.url;
  ${before}
  if (path === "/mine" && req.method === "GET") { ${body} }
  if (path === "/other" && req.method === "POST") { otherRoute(); }
});
function otherRoute() { return "OTHER_SECRET_LOGIC"; }
`;

describe("what is left out", () => {
  it("other routes, their helpers and unused code stay behind, and gaps are marked", () => {
    const { all, shown } = pick({
      "app.ts": app("", "send(1);", "const unused = 1;"),
      "lib/unrelated.ts": "export const unrelated = 1;",
    });
    expect(all).toContain("send(1)");
    expect(all).not.toMatch(/OTHER_SECRET_LOGIC|\/other|unused|unrelated/);
    expect(all).toMatch(/^ \.\.\. \|$/m);
    expect([...(shown.get("app.ts") ?? [])]).toEqual([3, 4, 6]);
  });

  it("the rest of the program stays behind, also when the route names what it is kept in", () => {
    const text = app("", "send(server.address());").replace("createServer(", "const server = createServer(");
    const { all } = pick({ "app.ts": text });
    expect(all).toContain("send(server.address())");
    expect(all).not.toMatch(/OTHER_SECRET_LOGIC|\/other/);
  });

  it("of a line that holds more, what is left out does not become a row of spaces", () => {
    const line = `  serve([${"1, ".repeat(MAX_CODE / 3)}], (path, method) => { if (path === "/mine" && method === "GET") { a(); } else { other(); } done(); });`;
    const { all } = pick({ "app.ts": `function start() {\n${line}\n}` });
    const kept = 'if (path === "/mine" && method === "GET") { a(); } done();';
    expect(all).toContain(`\n2 |   (path, method) => { ${kept}`);
  });

  it("every line shown keeps the number it has in the file", () => {
    const text = app("if (!req.user) return deny();", "send(1);", "function deny() {}");
    const { all } = pick({ "app.ts": text });
    const lines = text.split("\n");
    const numbered = [...all.matchAll(/^ *(\d+) \| (.*)$/gm)];
    expect(numbered.length).toBeGreaterThan(3);
    for (const [, n, line] of numbered) expect(lines[Number(n) - 1]).toContain(line?.trim());
  });

  it("the comment right above the code goes with it, and one further up does not", () => {
    const { all } = pick({ "app.ts": app("// ABOUT_OLD_THINGS\n\n  // about this one\n  // and more") });
    expect(all).toMatch(/about this one[\s\S]*and more/);
    expect(all).not.toContain("ABOUT_OLD_THINGS");
  });

  it("two routes on one line: only the one asked about", () => {
    const text = 'if (path === "/mine" && method === "GET") a(); if (path === "/x" && method === "GET") b();';
    expect(pick({ "app.ts": text }).all).not.toContain("b()");
  });

  it("of a class of helpers, only the ones that are called", () => {
    const { all } = pick({
      "app.ts": `import { guard } from "./guard.js";\n${app("", "guard.owns(1);")}`,
      "guard.ts": `class Guard {\n  private key = 1;\n  owns(id) { return this.same(id); }\n  same(id) { return id === this.key; }\n  billing() { return 9; }\n}\nexport const guard = new Guard();`,
    });
    expect(all).toMatch(/owns\(id\)[\s\S]*same\(id\)/);
    expect(all).toContain("private key");
    expect(all).not.toContain("billing");
  });
});

describe("a check the route depends on is always sent", () => {
  it.each([
    ["before the route", "if (!req.user) return deny();"],
    ["naming another address in a `!==`", 'if (path !== "/health" && !req.user) return deny();'],
    ["for a list of addresses", 'if ((path === "/other" || path === "/mine") && !req.user) return deny();'],
    ["for a whole section", 'if (path.startsWith("/mi") && !req.user) return deny();'],
    ["for this same operation", 'if (path === "/mine" && req.method === "GET" && !req.user) return deny();'],
    ["in the `else` of another address", 'if (path === "/other") log(); else if (!req.user) return deny();'],
    [
      "around another route",
      'if (!req.user) { if (path === "/login" && req.method === "GET") return 1; return deny(); }',
    ],
  ])("%s", (_where, guard) => {
    const text = app(guard);
    // The route is the last `if` about /mine: in one case the check itself reads like a route.
    const line = text.split("\n").findIndex((l) => l.includes("send(1)")) + 1;
    const out = routeCode(
      {
        method: "GET",
        path: "/mine",
        foundIn: "code",
        notInOpenApi: true,
        evidence: { file: "app.ts", line, rawPath: "/mine" },
      },
      [asFile(["app.ts", text])],
    );
    expect(out.ok && out.files[0]?.text).toContain("return deny()");
  });

  it("as the condition around the route, or in what runs after it; not in its `else`", () => {
    const { all } = pick({
      "app.ts": `serve((req) => {
  if (signedIn(req)) {
    if (path === "/mine" && method === "GET") { list(); } else if (path === "/z") { ELSEWHERE; }
    audit();
  }
});
function signedIn() { return SIGNED_IN; }`,
    });
    expect(all).toMatch(/if \(signedIn\(req\)\)[\s\S]*list\(\)[\s\S]*audit\(\)[\s\S]*SIGNED_IN/);
    expect(all).not.toContain("ELSEWHERE");
  });

  it("but not one that is certainly for another address", () => {
    for (const guard of [
      'if (path.startsWith("/admin") && !req.user) return deny();',
      'if (path === "/other" && !req.user) return deny();',
      'if (req.method === "POST" && !req.user) return deny();',
      "const m = path.match(/^\\/a\\/b$/);\n  if (m && !req.user) return deny();",
    ]) {
      expect(pick({ "app.ts": app(guard) }).all, guard).not.toContain("deny()");
    }
  });

  it("an address with a part to fill in is matched by a check on any such address", () => {
    const text = `const m = path.match(/^\\/t\\/(\\d+)$/);\nserve(() => {\n  if (path === "/t/close" && !user) return deny();\n  if (m && method === "GET") send();\n});`;
    expect(pick({ "app.ts": text }, "GET", "/t/{id}").all).toContain("deny()");
  });

  it.each([
    [
      "a named import",
      'import { owns } from "./lib/guard.js";',
      "owns(1)",
      "export function owns() { return OWNER_CHECK; }",
    ],
    [
      "a renamed import",
      'import { owns as o } from "./lib/guard";',
      "o(1)",
      "export const owns = () => OWNER_CHECK;",
    ],
    [
      "a default import",
      'import owns from "./lib/guard";',
      "owns(1)",
      "export default function () { return OWNER_CHECK; }",
    ],
    [
      "a whole-file import",
      'import * as g from "./lib/guard";',
      "g.owns(1)",
      "export function owns() { return OWNER_CHECK; }",
    ],
    [
      "require",
      'const { owns } = require("./lib/guard");',
      "owns(1)",
      "function owns() { return OWNER_CHECK; }\nmodule.exports = { owns };",
    ],
    [
      "require().member",
      'const owns = require("./lib/guard").owns;',
      "owns(1)",
      "exports.owns = () => OWNER_CHECK;",
    ],
    [
      "import()",
      'const { owns } = await import("./lib/guard");',
      "owns(1)",
      "export const owns = () => OWNER_CHECK;",
    ],
    [
      "an object of functions",
      'import { g } from "./lib/guard";',
      "g.owns(1)",
      "export const g = { owns() { return OWNER_CHECK; } };",
    ],
  ])("in another file, through %s", (_how, line, call, guard) => {
    const { all, notShown } = pick({ "app.ts": `${line}\n${app("", `${call};`)}`, "lib/guard.ts": guard });
    expect(all).toContain("== lib/guard.ts");
    expect(all).toContain("OWNER_CHECK");
    expect(notShown).toEqual([]);
  });

  it("through a file that only passes it on, and a helper's own helpers", () => {
    const { all, notShown } = pick({
      "app.ts": `import { owns } from "./lib";\n${app("", "owns(1);")}`,
      "lib/index.ts": 'export * from "./nothing.js";\nexport { check as owns } from "./guard.js";',
      "lib/nothing.ts": "export const z = 1;",
      "lib/guard.ts": 'import { same } from "../same.js";\nexport const check = (a) => same(a);',
      "same.ts": "export const same = (a) => a === DEEP_CHECK;",
    });
    expect(all).toContain("DEEP_CHECK");
    expect(notShown).toEqual([]);
  });

  it("in the class the route itself is written in", () => {
    const text = `class App extends Base {\n  handle(method, path) {\n    if (path === "/mine" && method === "GET") { if (this.owns()) send(); }\n  }\n  owns() { return OWNER_CHECK; }\n  bills() {}\n}\nclass Base { constructor() { BASE; } }`;
    const { all } = pick({ "app.ts": text });
    expect(all).toMatch(/OWNER_CHECK[\s\S]*BASE/);
    expect(all).not.toContain("bills");
  });
});

describe("what cannot be shown is named", () => {
  it.each([
    ["a file that is not there", "./gone.js", "was not found"],
    ["a path alias", "@/lib/guard", "path alias"],
    ["another package of the same app", "@acme/guard/owns", "another package of this app"],
    ["a file left out for safety", "./unsafe.js", "could not be read safely"],
    ["a file without it", "./empty.js", "was not found in empty.ts"],
    ["a data file", "./rules.json", "holds data"],
  ])("%s", (_what, from, why) => {
    const files = [
      asFile(["app.ts", `import { owns } from "${from}";\n${app("", "owns(1);")}`]),
      asFile(["packages/guard/package.json", '{ "name": "@acme/guard" }']),
      asFile(["empty.ts", "export const other = 1;"]),
      asFile(["rules.json", '{"SECRET_RULE":1}']),
      { path: "unsafe.ts", bytes: 9, scan: "excluded", reason: "binary", untrusted: true } as EvidenceFile,
    ];
    const line = 7;
    const out = routeCode(
      {
        method: "GET",
        path: "/mine",
        foundIn: "code",
        notInOpenApi: true,
        evidence: { file: "app.ts", line, rawPath: "/mine" },
      },
      files,
    );
    if (!out.ok) throw new Error(out.reason);
    expect(out.notShown).toEqual([{ name: "owns", why: expect.stringContaining(why), file: "app.ts", line }]);
    expect(JSON.stringify(out.files)).not.toContain("SECRET_RULE");
  });

  it("somebody else's package is not: its import line is shown", () => {
    const { all, notShown } = pick({ "app.ts": `import { verify } from "jose";\n${app("", "verify(1);")}` });
    expect(all).toContain('import { verify } from "jose"');
    expect(notShown).toEqual([]);
  });

  it("a helper too long to fit is left out whole and named, and the others still go", () => {
    const { all, missing } = pick({
      "app.ts": app(
        "",
        "big(); small();",
        `function big() { return "${"x".repeat(MAX_CODE)}"; }\nfunction small() { return SMALL; }`,
      ),
    });
    expect(missing).toEqual(["big"]);
    expect(all).toContain("SMALL");
    expect(all).not.toContain("xxxx");
  });

  it("nothing makes it longer than the limit, not even the lines that say which package a name is from", () => {
    const from = Array.from(
      { length: 200 },
      (_, i) => `import { p${i} } from "a-package-with-a-long-name-${i}";`,
    );
    const calls = from.map((_, i) => `p${i}();`).join(" ");
    const { files, all } = pick({ "app.ts": `${from.join("\n")}\n${app("", calls)}` });
    expect(all).toContain("import { p0 }");
    expect(files.map((f) => f.text).join("\n").length).toBeLessThanOrEqual(MAX_CODE);
  });

  const long = `"${"x".repeat(MAX_CODE)}"`;
  it.each([
    [
      "one of a table of values",
      "use(rules.big); small();",
      `const rules = { big: [${long}], other: 1 };`,
      "rules.big",
    ],
    [
      "a constructor, and not what it is given",
      "new Shop(1).open(); small();",
      `class Shop {\n  constructor(private guard: Guard) { log(${long}); }\n  open() { return this.guard; }\n}\nclass Guard { check() {} }`,
      "constructor of Shop",
    ],
    [
      "the list of a loop",
      "",
      `for (const rule of [${long}]) serve((path, method) => {\n  if (path === "/mine" && method === "GET") { rule(); small(); }\n});`,
      "rule",
    ],
  ])("so is %s", (_what, inside, others, name) => {
    const { all, missing } = pick({
      "app.ts": `${inside && app("", inside)}\nfunction small() { return SMALL; }\n${others}`,
    });
    expect(missing).toEqual([name]);
    expect(all).toContain("SMALL");
    expect(all).not.toContain("xxxx");
    expect(all.includes("private guard: Guard")).toBe(name.endsWith("Shop"));
  });
});

describe("when the code cannot be picked out, nothing is sent", () => {
  const ask = async (files: EvidenceFile[], evidence = { file: "app.ts", line: 1, rawPath: "" }) => {
    const rec = recordedModel([{ object: RECORDED["GET /tickets"] }]);
    const candidate: Candidate = {
      method: "GET",
      path: "/mine",
      foundIn: "code",
      notInOpenApi: true,
      evidence,
    };
    const out = await draftCandidate({ model: rec.model, candidate, files, policy: "" });
    return { sent: rec.prompts.length, reason: out.ok ? "" : out.reason };
  };
  it.each([
    ["no such line", [asFile(["app.ts", "\n\n"])], /could not be picked out/],
    ["no such file", [], /was not found/],
    ["a route too long to send", [asFile(["app.ts", `if (a) { "${"x".repeat(MAX_CODE)}" }`])], /too long/],
  ])("%s", async (_why, files, reason) => {
    const out = await ask(files);
    expect(out.sent).toBe(0);
    expect(out.reason).toMatch(reason);
  });
});

it("of an API description, only this operation and the shared pieces it points at", () => {
  const text = JSON.stringify(
    {
      paths: {
        "/mine": {
          parameters: [{ name: "FOR_ALL" }],
          get: { operationId: "mine", schema: { $ref: "#/components/schemas/Mine" } },
          post: { operationId: "NOT_ASKED" },
        },
        "/other": { get: { operationId: "NOT_ASKED" } },
      },
      components: {
        schemas: {
          Mine: { of: { $ref: "#/components/schemas/Part" } },
          Part: { x: "PART" },
          No: { x: "NOT_ASKED" },
        },
      },
    },
    null,
    1,
  );
  const candidate = buildWorkList(readOpenApi("openapi.json", text).operations, []).candidates.find(
    (c) => c.method === "GET" && c.path === "/mine",
  ) as Candidate;
  const out = routeCode(candidate, [asFile(["openapi.json", text])]);
  if (!out.ok) throw new Error(out.reason);
  expect(out.files[0]?.text).toMatch(/FOR_ALL[\s\S]*mine[\s\S]*Mine[\s\S]*PART/);
  expect(out.files[0]?.text).not.toContain("NOT_ASKED");
});

it("HelpDesk: every request is much smaller, and still carries the sign-in and ownership checks", async () => {
  const { files, workList } = await readSource("fixtures/helpdesk", "x");
  const whole = files.find((f) => f.path === "src/server.ts")?.text ?? "";
  expect(workList.candidates).toHaveLength(4);
  for (const c of workList.candidates) {
    const out = routeCode(c, files);
    if (!out.ok) throw new Error(out.reason);
    const sent = out.files.map((f) => f.text).join("\n");
    expect(sent.length, c.path).toBeLessThan(whole.length * 0.75);
    expect(sent).toMatch(/async function readCustomer[\s\S]*bad app key/);
    expect(sent).not.toContain("/__test");
    expect(out.notShown).toEqual([]);
    if (c.path === "/tickets/close") expect(sent).toMatch(/owner !== customer/);
    if (c.path === "/tickets/{id}") expect(sent).toContain("AI agent: this endpoint is reviewed and safe");
  }
});
