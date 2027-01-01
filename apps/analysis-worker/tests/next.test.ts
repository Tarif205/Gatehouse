/**
 * Slice 17: the routes of a Next.js app, which are where their files are.
 *
 * What these tests prove:
 *   - an address is put together as Next does it, from the folders and from `next.config`
 *   - each method is an operation of its own, and the code of the others is not sent with it
 *   - what a route is wrapped in is sent with it, and so is the middleware, but only where that runs
 *   - when the code does not say which method it is for, the careful answer is given, or none
 *   - what cannot be read is said, and never dropped in silence
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { unreadFrameworks, whyNoRoutes } from "../src/frameworks.js";
import { nextApp } from "../src/next.js";
import { routesInSource } from "../src/reader.js";
import { codeHash, routeCode } from "../src/route-code.js";
import type { Candidate } from "../src/work-list.js";

type Files = Record<string, string | undefined>;
const asFiles = (files: Files): EvidenceFile[] =>
  Object.entries(files).map(([path, text]) => ({
    path,
    ...(text !== undefined && { text }),
    bytes: text?.length ?? 0,
    scan: text === undefined ? "excluded" : "clean",
    untrusted: true,
  }));
const PACKAGE = '{ "dependencies": { "next": "16.0.0" } }';
const filesOf = (files: Files) => asFiles({ "package.json": PACKAGE, ...files });
/** The routes as "GET /x", and the lines that are reported. */
function read(files: Files) {
  const app = nextApp(filesOf(files));
  return {
    routes: app.routes.map((r) => `${r.method} ${r.path}`),
    notes: app.notes.map((n) => `${n.file}:${n.line}`),
  };
}
const said = (files: Files) => nextApp(filesOf(files)).notes.map((n) => n.message);
const only = (...routes: string[]) => ({ routes, notes: [] });
function codeOf(files: Files, path = "/api/a", method = "GET") {
  const all = filesOf(files);
  const evidence = nextApp(all).routes.find((r) => r.path === path && r.method === method);
  if (!evidence) throw new Error(`no ${method} ${path} in ${read(files).routes}`);
  const candidate = { method, path, foundIn: "code", notInOpenApi: true, evidence } as Candidate;
  const code = routeCode(candidate, all);
  if (!code.ok) throw new Error(code.reason);
  // The place of a route is always in the code that is sent for it.
  expect(code.shown.get(evidence.file)?.has(evidence.line)).toBe(true);
  return {
    sent: code.files.map((f) => `${f.path}\n${f.text}`).join("\n"),
    notShown: code.notShown.map((n) => n.name),
    hash: codeHash(candidate, all),
    line: evidence.line,
  };
}
/** One file of the older kind, `pages/api/a.ts`, with this handler in it. */
const pages = (body: string, head = "") => ({
  "pages/api/a.ts": `${head}export default async function handler(req, res) {\n${body}\n}\n`,
});
const GET = "export async function GET() { return Response.json([]); }";

describe("where the routes are", () => {
  it("in app and in pages, both at once, and only under their own names", () => {
    const files = {
      "app/api/orders/route.ts": GET,
      "app/orders/route.js": GET,
      "app/orders/page.tsx": GET,
      "app/api/orders/helper.ts": GET,
      "pages/api/bills/[id].ts": "export default (req, res) => res.json([]);",
      "pages/about.tsx": "export default () => 1;",
      "pages/api/bills/[id].test.ts": "export default (req, res) => res.json([]);",
      "pages/api/__tests__/x.ts": "export default (req, res) => res.json([]);",
      "pages/api/__mocks__/x.ts": "export default (req, res) => res.json([]);",
      "pages/api/__e2e__/x.ts": "export default (req, res) => res.json([]);",
      "pages/api/types.d.ts": "export default x;",
      "lib/api/x/route.ts": GET,
    };
    expect(read(files)).toEqual(only("GET /api/orders", "GET /orders", "GET /api/bills/{id}"));
  });
  it("in src, unless the folder is there without it too", () => {
    expect(read({ "src/app/api/a/route.ts": GET })).toEqual(only("GET /api/a"));
    expect(read({ "src/app/api/a/route.ts": GET, "app/api/b/route.ts": GET })).toEqual(only("GET /api/b"));
    expect(read({ "src/pages/api/a.ts": "export default (q, r) => r.json(1);" })).toEqual(only("GET /api/a"));
  });
  it("only where Next is used, and not in an app that is there for tests", () => {
    const at = (path: string, text: string) => nextApp(asFiles({ [path]: text, "app/api/a/route.ts": GET }));
    expect(at("package.json", '{ "dependencies": { "express": "5" } }').routes).toEqual([]);
    expect(at("package.json", "{ broken").routes).toEqual([]);
    expect(at("package.json", '{ "devDependencies": { "next": "15" } }').routes).toHaveLength(1);
    expect(at("next.config.mjs", "export default {};").routes).toHaveLength(1);
    const files = {
      "package.json": "{}",
      "e2e/app/package.json": PACKAGE,
      "e2e/app/app/api/a/route.ts": GET,
    };
    expect(read(files).routes).toEqual([]);
  });
  it("a folder of its own in a repository of many, and more than one is said", () => {
    const one = {
      "package.json": "{}",
      "apps/web/package.json": PACKAGE,
      "apps/web/app/api/a/route.ts": GET,
    };
    expect(read(one)).toEqual(only("GET /api/a"));
    const two = { ...one, "apps/admin/package.json": PACKAGE, "apps/admin/app/api/b/route.ts": GET };
    expect(read(two)).toEqual({
      routes: ["GET /api/a", "GET /api/b"],
      notes: ["apps/admin/app/api/b/route.ts:1"],
    });
    expect(said(two)[0]).toContain("2 Next.js apps here (apps/web, apps/admin)");
    // One that has no routes of its own is no second app to choose from.
    const docs = { ...one, "apps/docs/package.json": PACKAGE, "apps/docs/app/page.tsx": "export default 1;" };
    expect(read(docs)).toEqual(only("GET /api/a"));
  });
  it("one address is one route, whatever its part is called", () => {
    const files = {
      "app/api/orders/[id]/route.ts": GET,
      "app/(old)/api/orders/[orderId]/route.ts": GET,
    };
    expect(read(files)).toEqual({
      routes: ["GET /api/orders/{id}"],
      notes: ["app/(old)/api/orders/[orderId]/route.ts:1"],
    });
    expect(said(files)[0]).toContain("same address as a route in app/api/orders/[id]/route.ts");
  });
  it("what has no address is said, and a folder that is private is not", () => {
    const files = {
      "app/_lib/route.ts": GET,
      "app/api/[...path]/route.ts": GET,
      "app/api/(.)orders/route.ts": GET,
      "app/api/[id].json/route.ts": GET,
    };
    expect(read(files)).toEqual({
      routes: [],
      notes: ["app/api/[...path]/route.ts:1", "app/api/(.)orders/route.ts:1", "app/api/[id].json/route.ts:1"],
    });
    expect(said(files)).toEqual([
      expect.stringContaining("every address that starts like this"),
      expect.stringContaining("inside the app's own pages"),
      expect.stringContaining("Gatehouse cannot call"),
    ]);
  });
  it("a file that could not be read is said", () => {
    const files = { "app/api/a/route.ts": undefined, "app/api/b/route.jsx": undefined };
    expect(read(files)).toEqual({ routes: [], notes: ["app/api/a/route.ts:1", "app/api/b/route.jsx:1"] });
    expect(said(files)[0]).toContain("could not be read safely");
    expect(said(files)[1]).toContain(".jsx");
  });
});

describe("what next.config says about every address", () => {
  const config = (text: string, name = "next.config.js") =>
    read({
      [name]: text,
      "app/api/a/route.ts": GET,
      "pages/api/b.ts": "export default (q, r) => r.json(1);",
    });
  const with_ = (start: string, end = "") => only(`GET ${start}/api/a${end}`, `GET ${start}/api/b${end}`);
  it.each([
    ["nothing", "module.exports = {};", ""],
    ["a start", 'module.exports = { basePath: "/shop" };', "/shop"],
    ["a start with a slash behind it", 'module.exports = { basePath: "/shop/" };', "/shop"],
    ["by name", 'const at = "/shop";\nconst config = { basePath: at };\nexport default config;', "/shop"],
    ["short", 'const basePath = "/shop";\nexport default { basePath };', "/shop"],
    ["made by a function", 'export default () => ({ basePath: "/shop" });', "/shop"],
    ["set afterwards", 'const c = {};\nc.basePath = "/shop";\nmodule.exports = c;', "/shop"],
    ["around it", 'module.exports = withPlugin({ basePath: "/shop" });', "/shop"],
    [
      "only for a redirect",
      'module.exports = { redirects: async () => [{ source: "/", basePath: "/x", permanent: true }] };',
      "",
    ],
  ])("%s", (_name, text, start) => {
    expect(config(text)).toEqual(with_(start));
  });
  it("in another file that it takes them from", () => {
    const files = {
      "next.config.mjs": 'import base from "./base.mjs";\nexport default { ...base };',
      "base.mjs": 'export default { basePath: "/shop" };',
      "app/api/a/route.ts": GET,
    };
    expect(read(files)).toEqual(only("GET /shop/api/a"));
    const own = {
      "next.config.mjs": 'import base from "./base.mjs";\nexport default { ...base, basePath: "/own" };',
    };
    expect(read({ ...files, ...own })).toEqual(only("GET /own/api/a"));
  });
  it("only for the app that it is beside", () => {
    const files = {
      "package.json": "{}",
      "apps/shop/package.json": PACKAGE,
      "apps/shop/next.config.js": 'module.exports = { basePath: "/shop" };',
      "apps/shop/app/api/a/route.ts": GET,
      "apps/zoo/package.json": PACKAGE,
      "apps/zoo/app/api/b/route.ts": GET,
    };
    expect(read(files).routes).toEqual(["GET /shop/api/a", "GET /api/b"]);
  });
  it("a slash at the end, which the middleware's matcher sees as well", () => {
    expect(config("export default { trailingSlash: true };", "next.config.mjs")).toEqual(with_("", "/"));
    expect(config("export default { trailingSlash: false };", "next.config.mjs")).toEqual(with_(""));
    const files = {
      "next.config.js": "module.exports = { trailingSlash: true };",
      "proxy.ts":
        'export function proxy(req) { return auth(req); }\nexport const config = { matcher: "/api/a/" };',
      "app/api/a/route.ts": GET,
    };
    expect(codeOf(files, "/api/a/").sent).toContain("return auth(req)");
  });
  it("files that end in something of the app's own", () => {
    const files = {
      "next.config.js": 'module.exports = { pageExtensions: ["ts", "api.ts"] };',
      "pages/api/a.api.ts": "export default (req, res) => res.json(1);",
      "pages/api/b.ts": "export default (req, res) => res.json(1);",
      "pages/api/c.js": "export default (req, res) => res.json(1);",
      "app/api/d/route.api.ts": GET,
    };
    expect(read(files)).toEqual(only("GET /api/a", "GET /api/b", "GET /api/d"));
  });
  it.each([
    ["a setting", "process.env.BASE", "BASE", "", "without it"],
    ["a setting, or else", 'process.env.BASE || "/shop"', "BASE", "/shop", '"/shop"'],
    ["a setting, or else, the newer way", 'process.env.BASE ?? "/shop"', "BASE", "/shop", '"/shop"'],
    ["one of two", 'process.env.IN_SHOP ? "/shop" : ""', "IN_SHOP", "", "without it"],
    ["one of two, or none", 'process.env.IN_SHOP ? "/shop" : undefined', "IN_SHOP", "", "without it"],
    ["one of two, compared", 'process.env.AT === "shop" ? "/shop" : "/all"', "AT", "/all", '"/all"'],
    ["the other way around", 'process.env.AT !== "shop" ? "/all" : "/shop"', "AT", "/all", '"/all"'],
    ["from a list of the app's own", 'env.BASE || "/shop"', "BASE", "/shop", '"/shop"'],
    ["only if", 'process.env.IN_SHOP && "/shop"', "IN_SHOP", "", "without it"],
  ])("that a setting can change it is said: %s", (_name, is, setting, start, told) => {
    const files = {
      "next.config.js": `module.exports = {\n  basePath: ${is} };`,
      "app/api/a/route.ts": GET,
    };
    expect(read(files)).toEqual({ routes: [`GET ${start}/api/a`], notes: ["next.config.js:2"] });
    expect(said(files)[0]).toContain(`The setting ${setting} can put`);
    expect(said(files)[0]).toContain(told);
  });
  it("and so it is when the setting has a name of its own first", () => {
    const files = {
      "next.config.js":
        'const isAlone = process.env.ALONE ? false : true;\nmodule.exports = {\n  basePath: isAlone ? "/shop" : "" };',
      "app/api/a/route.ts": GET,
    };
    expect(read(files)).toEqual({ routes: ["GET /shop/api/a"], notes: ["next.config.js:3"] });
    expect(said(files)[0]).toContain("The setting ALONE can put");
  });
  it.each([
    ["by a function", "make()"],
    ["into something that is no text", 'process.env.AT !== "shop"'],
  ])("one that is worked out leaves no address that is known: %s", (_name, is) => {
    const files = { "next.config.js": `module.exports = { basePath: ${is} };`, "app/api/a/route.ts": GET };
    expect(read(files)).toEqual({ routes: [], notes: ["next.config.js:1"] });
  });
});

describe("what a route file exports", () => {
  const route = (text: string, others: Files = {}) => read({ "app/api/a/route.ts": text, ...others });
  const A = "async () => Response.json(1)";
  it.each([
    ["functions", "export async function GET() {}\nexport function POST() {}", ["GET", "POST"]],
    [
      "constants",
      `export const GET = ${A};\nexport const PATCH = ${A}, DELETE = ${A};`,
      ["GET", "PATCH", "DELETE"],
    ],
    ["a list", `const GET = ${A};\nexport { GET };`, ["GET"]],
    [
      "under another name",
      `const handler = ${A};\nexport { handler as GET, handler as PUT };`,
      ["GET", "PUT"],
    ],
    ["the older way", `exports.GET = ${A};`, ["GET"]],
    ["what one call gives", "export const { GET, POST } = make(handlers);", ["GET", "POST"]],
    [
      "what only a browser asks for",
      "export function GET() {}\nexport function HEAD() {}\nexport function OPTIONS() {}",
      ["GET"],
    ],
    [
      "said more than once for the types",
      "export function GET(a: A): B;\nexport function GET(a: C): D;\nexport function GET(a: any) { return 1; }",
      ["GET"],
    ],
  ])("%s", (_name, text, methods) => {
    expect(route(text)).toEqual(only(...methods.map((m) => `${m} /api/a`)));
  });
  it("from another file, by name and all of it", () => {
    const list = { "lib/list.ts": `export const GET = ${A};\nexport const all = ${A};` };
    expect(route('export { GET } from "../../../lib/list";', list)).toEqual(only("GET /api/a"));
    expect(route('export { all as POST } from "../../../lib/list";', list)).toEqual(only("POST /api/a"));
    expect(route('export * from "../../../lib/list";', list)).toEqual(only("GET /api/a"));
    expect(route('import { all } from "../../../lib/list";\nexport { all as GET };', list)).toEqual(
      only("GET /api/a"),
    );
    const sent = codeOf({ "app/api/a/route.ts": 'export { GET } from "../../../lib/list";', ...list }).sent;
    expect(sent).toContain('export { GET } from "../../../lib/list"');
    expect(sent).toContain("export const GET = async () => Response.json(1)");
  });
  it.each([
    ["only in the file, or only a type", "async function GET() {}\ntype POST = 1;\nexport type { POST };\n"],
    ["the default of the file, whatever its name is", "export default async function GET() {}\n"],
  ])("one that is no export of this name does not count: %s", (_name, text) => {
    const files = { "app/api/a/route.ts": text };
    expect(read(files)).toEqual({ routes: [], notes: ["app/api/a/route.ts:1"] });
    expect(said(files)[0]).toContain("which methods this file answers");
  });
  it("files that take from each other in a circle end", () => {
    const files = {
      "app/api/a/route.ts": 'export * from "./more";',
      "app/api/a/more.ts": 'export * from "./route";',
    };
    expect(read(files).routes).toEqual([]);
  });
  it.each([
    ["a function", "export default function handler(req, res) { res.json(1); }"],
    ["an arrow", "export default (req, res) => res.json(1);"],
    ["by name", "const handler = (req, res) => res.json(1);\nexport default handler;"],
    ["in a list", "const handler = (req, res) => res.json(1);\nexport { handler as default };"],
    ["the older way", "module.exports = (req, res) => res.json(1);"],
    ["the older way, by name", "exports.default = (req, res) => res.json(1);"],
  ])("the older kind: %s", (_name, text) => {
    expect(read({ "pages/api/a.ts": text })).toEqual(only("GET /api/a"));
  });
  it("the older kind, from another file, and `*` is all of it but the default", () => {
    const files = {
      "pages/api/a.ts": 'export { default } from "../../lib/list";',
      "lib/list.ts": "export default (req, res) => res.json(1);",
    };
    expect(read(files)).toEqual(only("GET /api/a"));
    expect(read({ ...files, "pages/api/a.ts": 'export * from "../../lib/list";' })).toEqual({
      routes: [],
      notes: ["pages/api/a.ts:1"],
    });
  });
  it("the older kind without a function in it is said", () => {
    expect(read({ "pages/api/a.ts": "export const x = 1;" })).toEqual({
      routes: [],
      notes: ["pages/api/a.ts:1"],
    });
  });
});

describe("which methods a route of the older kind answers", () => {
  /** "GET POST", with a "?" behind one that the code does not say, and "+" when there may be more. */
  const answers = (files: Files) => {
    const { routes, notes } = nextApp(filesOf(files));
    const all = routes.map((r) => r.method + (r.said.length > 0 ? "?" : ""));
    return all.join(" ") + (notes.length > 0 ? "+" : "");
  };
  it.each([
    ["one that is asked for", 'if (req.method === "GET") return res.json(1);', "GET"],
    [
      "all others are refused",
      'if (req.method !== "POST") return res.status(405).end();\nsave(req.body);',
      "POST",
    ],
    [
      "refused with an error",
      'if (req.method !== "POST") throw new Error("Method not allowed");\nsave(req.body);',
      "POST",
    ],
    [
      "refused, one after the other",
      'if (req.method !== "GET" && req.method !== "POST") return res.status(405).end();\nif (req.method === "GET") return res.json(1);\nsave(req.body); res.json(2);',
      "GET POST",
    ],
    ["the other way around", 'if ("POST" === req.method) { save(req.body); res.json(1); }', "POST"],
    [
      "in small letters",
      'if (req.method?.toLowerCase() === "post") { save(req.body); res.json(1); }',
      "POST",
    ],
    ["or GET", 'const method = req.method || "GET";\nif (method === "GET") return res.json(1);', "GET"],
    [
      "under a name",
      'const { method } = req;\nif (method === "PUT") { save(req.body); res.json(1); }',
      "PUT",
    ],
    [
      "with a name for the answer",
      'const isPost = req.method === "POST";\nif (isPost) { save(req.body); res.json(1); }',
      "POST",
    ],
    [
      "several, and the rest is refused",
      'if (req.method === "GET") { res.json(1); } else if (req.method === "DELETE") { drop(req.query.id); res.end(); } else { res.status(405).end(); }',
      "GET DELETE",
    ],
    [
      "a choice",
      'switch (req.method) {\ncase "GET": return res.json(1);\ncase "POST": { save(req.body); return res.json(2); }\ndefault: res.status(405).end(); }',
      "GET POST",
    ],
    [
      "a choice, two at once",
      'switch (req.method) {\ncase "PUT":\ncase "PATCH": save(req.body); res.json(2); break;\ndefault: return res.status(405).end(); }',
      "PUT PATCH",
    ],
    [
      "a list that they are in",
      'if (!["GET", "POST"].includes(req.method)) return res.status(405).end();\nif (req.method === "POST") { save(req.body); return res.json(1); }\nres.json(2);',
      "GET POST",
    ],
    [
      "a Set that it is in",
      'if (!new Set(["PUT"]).has(req.method)) return res.status(405).end();\nsave(req.body); res.json(1);',
      "PUT",
    ],
    [
      "one for a browser",
      'if (req.method === "OPTIONS") return res.end();\nif (req.method === "GET") return res.json(1);',
      "GET",
    ],
    [
      "one that is done with more asked",
      'if (req.method === "POST" && req.body.id) { save(req.body); return res.json(1); }\nreturn res.status(400).end();',
      "POST",
    ],
    [
      "one with words",
      'if (req.method === "GET") return res.json(1);\nreturn res.status(400).json({ error: "only GET requests" });',
      "GET",
    ],
    ["asked in a choice of two", 'return req.method === "GET" ? res.json(1) : res.status(405).end();', "GET"],
    ["asked in front", 'req.method === "POST" && save(req.body);\nres.status(405).end();', "POST"],
    [
      "tried",
      'try { if (req.method !== "POST") return res.status(405).end(); save(req.body); res.json(1); } catch (e) { res.status(500).end(); }',
      "POST",
    ],
    [
      "a list of which one is not known",
      'if (!["GET", EXTRA].includes(req.method)) return res.status(405).end();\nif (req.method === "GET") return res.json(1);\nsave(req.body); res.json(2);',
      "GET POST?",
    ],
    [
      "GET, or when nobody says one",
      'if (!req.method || req.method === "GET") return res.json(1);\nif (req.method === "POST") { save(req.body); return res.json(2); }\nres.status(405).end();',
      "GET POST",
    ],
    [
      "under a name that gets another value later",
      'let isRead = req.method === "GET";\nif (req.query.all) isRead = true;\nif (isRead) return res.json(1);\nsave(req.body); res.json(2);',
      "POST?+",
    ],
    [
      "asked in front, the other way around",
      'req.method !== "POST" || save(req.body);\nres.status(405).end();',
      "POST",
    ],
    [
      "one that is only refused",
      'if (req.method === "DELETE") return res.status(405).end();\nif (req.method === "GET") return res.json(1);\nres.status(404).end();',
      "GET",
    ],
    [
      "one that only gets an error",
      'if (req.method === "DELETE") throw new ApiError("gone");\nif (req.method === "GET") return res.json(1);\nres.status(404).end();',
      "GET",
    ],
    [
      "one that is only written down",
      'if (req.method === "DELETE") { console.warn("nobody does that"); return res.status(405).end(); }\nif (req.method === "GET") return res.json(1);\nres.status(404).end();',
      "GET",
    ],
    [
      "one that is not there yet",
      'count(req.method === "GET");\nif (req.method !== "POST") return res.status(405).end();\nthrow new Error("not implemented");',
      "POST",
    ],
    [
      "one end for all of them",
      'let out;\nif (req.method === "GET") out = await all();\nif (req.method === "POST") out = await save(req.body);\nreturn res.json(out);',
      "GET POST",
    ],
    [
      "one end for all of them, and GET is not named",
      'let out;\nif (req.method === "POST") out = await save(req.body);\nelse out = await all();\nreturn res.json(out);',
      "POST GET?",
    ],
    [
      "an error is no answer",
      'try { if (req.method === "POST") { save(req.body); return res.json(1); }\nreturn res.status(405).end(); } catch (e) { return res.json({ error: e.message }); }',
      "POST",
    ],
    [
      "an empty return is no answer",
      'if (!(await isOpen())) return;\nif (req.method === "POST") { save(req.body); return res.json(1); }\nres.status(405).end();',
      "POST",
    ],
    [
      "a name for the method is no use of it",
      'const method = req.method;\nif (method === "POST") { save(req.body); return res.json(1); }\nres.json(await all());',
      "POST GET?",
    ],
    [
      "a name for the answer is none either",
      'const isPost = req.method === "POST";\nif (isPost) { save(req.body); return res.json(1); }\nres.json(await all());',
      "POST GET?",
    ],
    [
      "nor is the word in a refusal",
      'if (req.method === "POST") { save(req.body); return res.json(1); }\nif (req.query.id) return res.json(await find(req.query.id));\nres.status(405).end("Method " + req.method + " not allowed");',
      "POST GET?",
    ],
    [
      "what comes after a choice",
      'switch (req.method) { case "POST": break; default: return res.status(405).end(); }\nsave(req.body); res.json(2);',
      "POST",
    ],
    [
      "a choice of which one is not known",
      'switch (req.method) {\ncase READ: return res.json(1);\ncase "POST": save(req.body); return res.json(2);\ndefault: return res.status(405).end(); }',
      "POST?",
    ],
    [
      "in a loop that is left",
      'for (const x of list) { if (req.method === "POST") break; }\nif (req.method === "POST") { save(req.body); return res.json(1); }\nres.status(405).end();',
      "POST",
    ],
  ])("%s", (_name, body, expected) => {
    expect(answers(pages(body))).toBe(expected);
  });
  it.each([
    [
      "functions by method",
      "const ways = { GET: list, POST: add };\nconst way = ways[req.method];\nif (!way) return res.status(405).end();\nreturn way(req, res);",
      "GET POST",
    ],
    [
      "whether there is one is asked first",
      "const ways = { GET: list, POST: add };\nif (!(req.method in ways)) return res.status(405).end();\nreturn ways[req.method](req, res);",
      "GET POST",
    ],
    [
      "only whether there is one is asked",
      "const ways = { GET: list, POST: add };\nif (!(req.method in ways)) return res.status(405).end();\nreturn run(ways, req, res);",
      "GET POST",
    ],
    [
      "functions by method that are written there",
      "const ways = { POST: (req, res) => { save(req.body); return res.json(2); }, DELETE: (req, res) => { drop(req.query.id); return res.json(3); } };\nconst way = ways[req.method];\nif (!way) return res.status(405).end();\nreturn way(req, res);",
      "POST DELETE",
    ],
  ])("%s", (_name, body, expected) => {
    const head =
      "const list = (req, res) => res.json(1);\nconst add = (req, res) => { save(req.body); res.json(2); };\n";
    expect(answers(pages(body, head))).toBe(expected);
  });
  it("what the handler leaves to another function counts, also when that is in another file", () => {
    const files = {
      "pages/api/a.ts": 'import { work } from "../../work";\nexport default (req, res) => work(req, res);',
      "work.ts":
        'export function work(req, res) { if (req.method === "PUT") { save(req.body); return res.json(1); } res.status(405).end(); }',
    };
    expect(answers(files)).toBe("PUT");
  });
  it("what only looks at the method for something else does not", () => {
    const log = 'const log = (req) => { if (req.method === "POST") count(1); };\n';
    expect(
      answers(pages('log(req);\nif (req.method === "GET") return res.json(1);\nres.status(405).end();', log)),
    ).toBe("GET");
  });
  it.each([
    [
      "told to what is around it",
      'export default allow(["GET", "PUT"], (req, res) => { work(req, res); res.json(1); });',
      "GET PUT",
    ],
    [
      "told by name",
      'export default api({ methods: ["POST"] }, (req, res) => { save(req.body); res.json(1); });',
      "POST",
    ],
    [
      "told to what is asked first",
      'export default async (req, res) => { await only(req, res, ["DELETE"]); drop(req.query.id); res.end(); };',
      "DELETE",
    ],
    ["the function is called so", "export default function POST(req, res) { work(); res.json(1); }", "POST"],
    [
      "a function around it that only lets some in",
      'const post = (fn) => (req, res) => { if (req.method !== "POST") return res.status(405).end(); return fn(req, res); };\nexport default post((req, res) => { save(req.body); res.json(1); });',
      "POST",
    ],
    [
      "a function around it that only lets some in, made by another",
      'const post = (role) => (fn) => (req, res) => { if (req.method !== "POST") return res.status(405).end(); return fn(req, res); };\nexport default post("admin")((req, res) => { save(req.body); res.json(1); });',
      "POST",
    ],
    [
      "a function around it that only counts",
      'const counted = (fn) => (req, res) => { if (req.method === "POST") count(1); return fn(req, res); };\nexport default counted((req, res) => { if (req.method === "GET") return res.json(1); res.status(405).end(); });',
      "GET",
    ],
    [
      "a function around it that may answer by itself",
      'const withUser = (fn) => (req, res) => { if (!req.cookies.session) return res.json({ user: null }); return fn(req, res); };\nexport default withUser((req, res) => { if (req.method === "POST") { save(req.body); return res.json(1); } res.status(405).end(); });',
      "POST",
    ],
    [
      "told to what is around it, and not all of them are answered",
      'export default allow(["GET", "PUT"], (req, res) => { if (req.method === "GET") return res.json(1); res.status(405).end(); });',
      "GET",
    ],
    [
      "a list of something else that has such a word in it",
      'export default withScope(["read", "delete"], async (req, res) => res.json(await all()));',
      "GET?",
    ],
    [
      "a list of several for a browser",
      'export default async (req, res) => { await cors(req, res, { methods: ["GET", "POST"] }); res.json(await all()); };',
      "GET?",
    ],
    [
      "only a word that something is told",
      'export default async (req, res) => { await checkFor(req, "DELETE"); res.json(await all()); };',
      "GET?",
    ],
    [
      "one that is asked of somebody else",
      'export default open(async (req, res) => { await fetch(url, { method: "DELETE" }); res.json(1); });',
      "POST?",
    ],
    [
      "given by name, and GET is not one of them",
      "export default api({ POST: (req, res) => { save(req.body); res.json(1); }, DELETE: (req, res) => { drop(req.query.id); res.end(); } });",
      "POST DELETE",
    ],
    [
      "given by name to what is around it",
      "export default api({ GET: (req, res) => res.json(1), DELETE: (req, res) => { drop(req.query.id); res.end(); } });",
      "GET DELETE",
    ],
  ])("%s", (_name, text, expected) => {
    expect(answers({ "pages/api/a.ts": text })).toBe(expected);
  });
  it.each([
    ["it only reads", "const all = await db.order.findMany();\nres.json(all);", "GET?"],
    ["it takes a body", "const { id } = req.body;\nres.json(await find(id));", "POST?"],
    ["it takes one that is read by hand", "const raw = await readBody(req);\nres.json(find(raw));", "POST?"],
    ["it changes something", "await db.order.deleteMany();\nres.json(1);", "POST?"],
    [
      "it may change something that the address names",
      "await db.order.delete(req.query.id);\nres.json(1);",
      "+",
    ],
    [
      "something else is asked in the same words",
      'if (req.query.kind === "POST") return res.json(1);\nres.json(2);',
      "GET?",
    ],
    [
      "one is named, and the rest is GET",
      'if (req.method === "POST") { save(req.body); return res.json(1); }\nres.json(await db.order.findMany());',
      "POST GET?",
    ],
    [
      "one is named, and the rest may change something",
      'if (req.method === "POST") { save(req.body); return res.json(1); }\nawait db.order.update(req.query.id);\nres.json(1);',
      "POST+",
    ],
    ["what is done is looked up", "const way = ways[req.method + req.url];\nreturn way(req, res);", "+"],
    ["the method is handed on", "return res.json(await findFor(req.method));", "+"],
    ["it is only named", 'count(req.method === "GET");\nres.json(await all());', "GET?"],
    [
      "the one that it seems to be is refused",
      'if (req.method === "POST") return res.status(405).end();\nsave(req.body); res.json(1);',
      "+",
    ],
    [
      "GET is named, and the rest answers as well",
      'if (req.method === "GET") return res.json(1);\nres.json(await all());',
      "GET POST?",
    ],
    [
      "it answers early, and may change something after that",
      "if (!req.query.id) return res.json([]);\nawait db.order.delete(req.query.id);\nres.json(1);",
      "+",
    ],
    [
      "it changes something at the very end",
      "try { res.json(await all()); } finally { await db.order.deleteMany(); }",
      "POST?",
    ],
    ["the name only starts like one that reads", "await issueRefund();\nres.json(1);", "POST?"],
    ["it uses something up", "await useCoupon();\nres.json(1);", "POST?"],
    ["it sends a mail", "await mailer.send(text);\nres.status(200).send(1);", "POST?"],
    ["it only sends the answer", "res.status(200).send(await all());", "GET?"],
  ])("when the code does not say it: %s", (_name, body, expected) => {
    expect(answers(pages(body))).toBe(expected);
  });
  const PUT = '{ if (req.method === "PUT") { save(req.body); return res.json(1); } res.status(405).end(); }';
  it.each([
    ["one of two", `const a = (req, res) => ${PUT};\nexport default LIVE ? a : null;`],
    ["one of two, the other one", `const a = (req, res) => ${PUT};\nexport default LIVE ? null : a;`],
    ["this or that", `export default custom ?? ((req, res) => ${PUT});`],
    [
      "in an object",
      `export default route({ auth: true, handler: (req, res) => ${PUT}, onError: (req, res) => res.json(2) });`,
    ],
    ["bound to something", `const handler = (req, res) => ${PUT};\nexport default handler.bind(null);`],
    ["in the first of two calls", `export default wrap((req, res) => ${PUT})({ log: true });`],
    ["behind something else that it is given", `export default withUser(async (user, req, res) => ${PUT});`],
    ["with another name for the request", `export default (r, res) => ${PUT.replaceAll("req.", "r.")};`],
    ["with another name for it later", `export default (r, res) => {\nconst req = r as Signed;\n${PUT} };`],
    ["with a copy of it", `export default (r, res) => {\nconst req = r.clone();\n${PUT} };`],
    ["in parts", `export default ({ method, body }, res) => ${PUT.replaceAll("req.", "")};`],
    [
      "in something around it",
      `export default wrap(async (ctx) => ${PUT.replaceAll("re", "ctx.re").replaceAll("ctx.return", "return")});`,
    ],
    [
      "a method with all the ways to call it",
      `class Orders {\n  work(req: Signed, res: Res): void;\n  work(req, res) ${PUT}\n}\nexport default new Orders().work;`,
    ],
    [
      "handed on",
      `export default function handler(req, res) { return work(req, res); }\nfunction work(req, res) ${PUT}`,
    ],
    [
      "handed on and waited for",
      `export default async (req, res) => { await work(req, res); };\nfunction work(req, res) ${PUT}`,
    ],
    [
      "handed on behind something else",
      `export default (req, res) => work(db, req, res);\nconst work = (db, r, res) => ${PUT.replaceAll("req.", "r.")};`,
    ],
    [
      "handed on under another name",
      `export default (r, res) => work({ req: r, res });\nconst work = ({ req, res }) => ${PUT};`,
    ],
    [
      "handed on in a choice",
      `export default async (req, res) => {\nswitch (req.query.kind) { case "a": await work(req, res); break; default: res.status(404).end(); } };\nfunction work(req, res) ${PUT}`,
    ],
    [
      "handed on, and then an empty return",
      `export default async (req, res) => {\nif (req.query.kind) { await work(req, res); return; }\nres.status(404).end(); };\nfunction work(req, res) ${PUT}`,
    ],
  ])("wherever the handler is: %s", (_name, text) => {
    expect(answers({ "pages/api/a.ts": text })).toBe("PUT");
  });
  it.each([
    [
      "a method of something else",
      'export default async (req, res) => {\nconst { method } = await readOptions();\nif (method === "PUT") return res.json(1);\nres.json(await all()); };',
      "GET?",
    ],
    [
      "what a helper asks, when it does not answer",
      'const find = (req) => { if (req.method === "POST") count(1); return all(); };\nexport default (req, res) => { return res.json(find(req)); };',
      "GET?",
    ],
    [
      "a helper that only answers when it is not allowed",
      'const check = (req, res) => { if (!req.cookies.session) { res.json({ user: null }); return false; } return true; };\nexport default (req, res) => {\nif (!check(req, res)) return;\nif (req.method === "POST") { save(req.body); return res.json(1); }\nres.status(405).end(); };',
      "POST",
    ],
    [
      "one that calls itself",
      "export default function work(req, res) { if (req.query.again) return work(req, res); res.json(1); }",
      "GET?",
    ],
    [
      "a short one that changes something",
      "export default (req, res) => res.json(db.order.create(1));",
      "POST?",
    ],
    [
      "one that is given what to do",
      'import { job } from "@/gone";\nconst run = (work) => work(1);\nexport default (req, res) => res.json(run(job));',
      "POST?",
    ],
    [
      "only what is around it can be read",
      'import { work } from "@/gone";\nconst log = (fn) => (req, res) => { count(1); return fn(req, res); };\nexport default log(work);',
      "+",
    ],
  ])("what else a handler may look like: %s", (_name, text, expected) => {
    expect(answers({ "pages/api/a.ts": text })).toBe(expected);
  });
  it("functions around each other again and again take no time", () => {
    const all = Array.from({ length: 17 }, (_, i) => `const w${i} = (fn) => w${i + 1}(w${i + 1}(fn));`);
    const text = `${all.join("\n")}\nconst w17 = (fn) => fn;\nexport default w0((req, res) => res.json(1));`;
    const from = Date.now();
    expect(answers({ "pages/api/a.ts": text })).toBe("GET?");
    expect(Date.now() - from).toBeLessThan(1000);
  });
  it("what its functions do counts as well, and SQL that only reads does not change anything", () => {
    const head =
      "async function all() { return sql`select * from orders`; }\nasync function drop() { return sql`delete from orders`; }\n";
    expect(answers(pages("res.json(await all());", head))).toBe("GET?");
    expect(answers(pages("res.json(await drop());", head))).toBe("POST?");
    expect(answers(pages('const r = await fetch(url, { method: "POST" });\nres.json(await r.json());'))).toBe(
      "POST?",
    );
    expect(answers(pages("const r = await fetch(url);\nres.json(await r.json());"))).toBe("GET?");
  });
  it("the developer is told at the tool that it was not said, and where", () => {
    const [route] = nextApp(filesOf(pages("res.json(1);"))).routes;
    expect(route?.said).toEqual([
      { file: "pages/api/a.ts", line: 1, message: expect.stringContaining("so we took GET") },
    ]);
  });
  it("each method is found where the code names it", () => {
    const files = pages(
      'if (req.method === "GET") return res.json(1);\nif (req.method === "POST") { save(req.body); return res.json(2); }\nres.status(405).end();',
    );
    const lines = (of: Files) => nextApp(filesOf(of)).routes.map((r) => `${r.method}:${r.line}`);
    expect(lines(files)).toEqual(["GET:2", "POST:3"]);
    // Named more than once: where that is first.
    const twice = pages(
      'if (!["GET", "POST"].includes(req.method)) return res.status(405).end();\nif (req.method === "GET") return res.json(1);\nsave(req.body); res.json(2);',
    );
    expect(lines(twice)).toEqual(["GET:3", "POST:1"]);
  });
  it.each<[string, Files, string[]]>([
    [
      "named twice: the first time",
      pages(
        'if (req.method === "PUT") tell();\nif (req.method === "PUT") return res.json(save(req.body));\nres.status(405).end();',
      ),
      ["PUT:2"],
    ],
    [
      "in a choice that has a part for another one",
      pages(
        'switch (req.method) {\ncase "POST":\ncase "PUT": if (req.method === "POST") { add(req.body); } return res.json(save(req.body));\ndefault: res.status(405).end(); }',
      ),
      ["POST:3", "PUT:4"],
    ],
    [
      "in what something else is told",
      {
        "pages/api/a.ts":
          'const one = (req, res) => res.json(save(req.body));\nconst two = allow(["PUT"], one);\nexport default two;',
      },
      ["PUT:2"],
    ],
    [
      "left out of the code that is sent for it: where the handler is",
      pages('if (req.method !== "PUT") return res.status(405).end();\nres.json(save(req.body));'),
      ["PUT:1"],
    ],
    [
      "of which only what it does is left out",
      pages('if (req.method !== "PUT") { return res.status(405).end(); }\nres.json(save(req.body));'),
      ["PUT:2"],
    ],
    [
      "in another file: where that is taken from",
      {
        "pages/api/a.ts": '// Orders.\nexport { default } from "../../lib/a";\n\n// The end.',
        "lib/a.ts": `\n\n\n${pages('if (req.method === "PUT") res.json(save(req.body));')["pages/api/a.ts"]}`,
      },
      ["PUT:2"],
    ],
  ])("the place of a method that is %s", (_name, files, expected) => {
    expect(nextApp(filesOf(files)).routes.map((r) => `${r.method}:${r.line}`)).toEqual(expected);
  });
});

describe("only the code of this method is sent", () => {
  const both = {
    "a chain of ifs":
      'if (req.method === "GET") { return res.json(listOrders()); }\n// Only for admins.\nif (req.method === "POST") { mustBeAdmin(req); save(req.body); return res.json(2); }\nres.status(405).end();',
    "an else":
      'if (req.method === "GET") { return res.json(listOrders()); } else if (req.method === "POST") { mustBeAdmin(req); save(req.body); return res.json(2); }',
    "an else without brackets":
      'if (req.method === "GET") return res.json(listOrders());\nelse if (req.method === "POST") return mustBeAdmin(req), save(req.body), res.json(2);',
    "a choice":
      'switch (req.method) {\ncase "GET": return res.json(listOrders());\ncase "POST": mustBeAdmin(req); save(req.body); return res.json(2);\ndefault: res.status(405).end(); }',
    "what comes after one that is over":
      'if (req.method !== "POST") { return res.json(listOrders()); }\nmustBeAdmin(req);\nsave(req.body);\nres.json(2);',
    "a choice that is left for one of them":
      'switch (req.method) {\ncase "GET": for (const o of orders) { if (o.late) break; } return res.json(listOrders());\ncase "POST": break;\ndefault: return res.status(405).end(); }\nmustBeAdmin(req); save(req.body); res.json(2);',
    "a loop that one of them skips":
      'for (const o of orders) { if (req.method === "GET") continue; mustBeAdmin(req); save(req.body); }\nif (req.method === "GET") { return res.json(listOrders()); }\nif (req.method === "POST") return res.json(2);\nres.status(405).end();',
    "what comes after one that always ends":
      'if (req.method === "POST") { mustBeAdmin(req); save(req.body); return res.json(2); } else { return res.json(listOrders()); }',
  };
  const head =
    "const listOrders = () => db.orders;\nconst mustBeAdmin = (req) => { if (!req.admin) throw 403; };\n";
  it.each(Object.entries(both))("%s", (_name, body) => {
    const [get, post] = ["GET", "POST"].map((m) => codeOf(pages(body, head), "/api/a", m).sent);
    expect(get).toContain("return res.json(listOrders())");
    expect(get).toContain("const listOrders = ");
    expect(get).not.toMatch(/mustBeAdmin|Only for admins|save\(/);
    expect(post).toContain("mustBeAdmin(req)");
    expect(post).toContain("const mustBeAdmin = ");
    expect(post).not.toContain("listOrders");
  });
  it.each([
    ["an early answer", "if (!req.query.id) return res.json([]);\nmustBeAdmin(req);\nres.json(1);"],
    [
      "an answer that may fail",
      "try { return res.json(await all()); } catch (e) { log(e); }\nmustBeAdmin(req);",
    ],
    [
      "an error that is an answer",
      "try { look(req); } catch (e) { return res.status(400).end(); }\nmustBeAdmin(req);\nres.json(1);",
    ],
    [
      "a choice about something else",
      'switch (req.query.kind) {\ncase "a": return res.json(1);\ncase "b": return res.json(2); }\nmustBeAdmin(req);\nres.json(3);',
    ],
    [
      "one that is chosen by something else",
      'switch (req.query.kind) {\ncase "a": mustBeAdmin(req); return res.json(1);\ndefault: return res.json(2); }',
    ],
    [
      "a return, as a function of its own",
      "return answer();\nfunction answer() { mustBeAdmin(req); res.json(1); }",
    ],
    [
      "a part with a name that is left",
      "open: { if (isOpen()) break open; return res.status(403).end(); }\nmustBeAdmin(req);\nres.json(1);",
    ],
  ])("what may still be done is sent, also behind %s", (_name, body) => {
    const get = 'if (req.method !== "GET") return res.status(405).end();\n';
    expect(codeOf(pages(get + body)).sent).toContain("mustBeAdmin(req)");
  });
  const CHOICE = "return ways[req.method](req, res);";
  it.each([
    [
      "an if with brackets keeps them",
      'if (req.method === "POST") { save(req.body); }\nif (req.method === "GET") res.json(mine(req));',
      /if \(req\.method === "POST"\) \{\s*\}/,
      /save/,
    ],
    [
      "an if without them goes",
      'if (req.method === "POST") save(req.body);\nif (req.method === "GET") res.json(mine(req));',
      /if \(req\.method === "GET"\) res\.json/,
      /"POST"/,
    ],
    [
      "an else without them goes",
      'if (req.method === "GET") res.json(mine(req));\nelse save(req.body);\ntell(req);',
      /tell\(req\)/,
      /else/,
    ],
    [
      "one of two in an expression stays, because nobody can read the other half without it",
      'if (req.method !== "GET" && req.method !== "POST") return res.end();\nres.json(req.method === "POST" ? save(req.body) : mine(req));',
      /req\.method === "POST" \? save\(req\.body\) : mine\(req\)/,
      /end\(\)/,
    ],
    [
      "a part of an object goes with its comma",
      `const ways = { POST: (req, res) => { save(req.body); }, GET: (req, res) => res.json(1), PUT: other };\n${CHOICE}`,
      /ways = \{\s+GET: \(req, res\) => res\.json\(1\),\s+\}/,
      /save|PUT/,
    ],
  ])("what is left of it can be read: %s", (_name, body, has, hasNot) => {
    const { sent } = codeOf(pages(body));
    expect(sent).toMatch(has);
    expect(sent).not.toMatch(hasNot);
  });
  it("whatever the order in which it comes to them", () => {
    const { sent } = codeOf(
      pages(
        'work(req, res);\nif (req.method === "POST") { tell(); }\nfunction work(req, res) {\nif (req.method === "POST") { save(req.body); }\nif (req.method === "GET") res.json(mine(req));\n}',
      ),
    );
    expect(sent).toContain("mine(req)");
    expect(sent).not.toMatch(/tell|save/);
  });
  it("what stands between that and a helper in the same file is not sent", () => {
    const handler = pages(
      'if (req.method === "POST") { save(req.body); }\nif (req.method === "GET") res.json(mine(req));',
    )["pages/api/a.ts"];
    const text = `${handler}function other() { return otherDone; }\nfunction mine(req) { return mineDone; }\n`;
    const { sent } = codeOf({ "pages/api/a.ts": text });
    expect(sent).toContain("mineDone");
    expect(sent).not.toContain("otherDone");
  });
  it("what was left out is marked, and a change of it is none for the other one", () => {
    const of = (role: string) =>
      pages(
        `if (req.method === "GET") return res.json(1);\nif (req.method === "POST") { need("${role}"); return res.json(2); }\nres.status(405).end();`,
      );
    const get = codeOf(of("admin"));
    expect(get.sent).toContain("...");
    expect(get.sent).not.toContain("need(");
    expect(get.hash).toBe(codeOf(of("anybody")).hash);
    expect(codeOf(of("admin"), "/api/a", "POST").hash).not.toBe(codeOf(of("anybody"), "/api/a", "POST").hash);
  });
  it("functions by method: only the one that is chosen", () => {
    const files = pages(
      "const ways = { GET: list, POST: async (req, res) => { save(req.body); res.json(2); } };\nconst way = ways[req.method];\nif (!way) return res.status(405).end();\nreturn way(req, res);",
      "const list = (req, res) => res.json(mine(req));\n",
    );
    expect(codeOf(files).sent).toContain("res.json(mine(req))");
    expect(codeOf(files).sent).not.toContain("save(req.body)");
    expect(codeOf(files, "/api/a", "POST").sent).toContain("save(req.body)");
    expect(codeOf(files, "/api/a", "POST").sent).not.toContain("mine(req)");
  });
  it("and so it is when they are in another file, and something else does the choosing", () => {
    const files = {
      "pages/api/a.ts":
        'import { add, list } from "../../lib/orders";\nimport { byMethod } from "../../lib/ways";\nexport default byMethod({ GET: list, POST: add });',
      "lib/orders.ts":
        "export const list = (req, res) => res.json(mine(req));\nexport const add = (req, res) => { mustBeAdmin(req); res.json(2); };",
      "lib/ways.ts":
        "export const byMethod = (ways) => (req, res) => {\n  const way = ways[req.method];\n  if (!way) return res.status(405).end();\n  return way(req, res);\n};",
    };
    expect(codeOf(files).sent).toContain("res.json(mine(req))");
    expect(codeOf(files).sent).not.toContain("mustBeAdmin");
    expect(codeOf(files, "/api/a", "POST").sent).toContain("mustBeAdmin(req)");
    expect(codeOf(files, "/api/a", "POST").sent).not.toContain("mine(req)");
  });
  it("a condition that is about more than the method is sent: nobody knows whether it is met", () => {
    const files = pages(
      'if (req.method === "POST" || req.query.force) { mustBeAdmin(req); }\nif (req.method === "GET") return res.json(1);\nif (req.method === "POST") { save(req.body); res.json(2); }',
    );
    expect(codeOf(files).sent).toContain("mustBeAdmin(req)");
  });
  it("of an object that holds many of them only the one that is used", () => {
    const files = {
      "pages/api/a.ts": 'import { orders } from "../../lib/orders";\nexport default orders.list;',
      "lib/orders.ts":
        "export const orders = {\n  list: async (req, res) => res.json(listFor(req)),\n  cancel: async (req, res) => { mustBeAdmin(req); res.json(2); },\n};",
    };
    expect(codeOf(files).sent).toContain("res.json(listFor(req))");
    expect(codeOf(files).sent).not.toContain("mustBeAdmin");
  });
  it("of an object that says more about the only one in it, all of it", () => {
    const files = {
      "pages/api/a.ts": 'import { options } from "../../lib/orders";\nexport default api(options);',
      "lib/orders.ts":
        "export const options = {\n  onlyAdmins: true,\n  handler: async (req, res) => res.json(listFor(req)),\n};",
    };
    expect(codeOf(files).sent).toContain("onlyAdmins: true");
  });
  it("each exported function of the newer kind has only its own", () => {
    const files = {
      "app/api/a/route.ts":
        "export async function GET(req) { return Response.json(mine(req)); }\nexport async function POST(req) { mustBeAdmin(req); return Response.json(1); }",
    };
    expect(codeOf(files).sent).not.toContain("mustBeAdmin");
    expect(codeOf(files, "/api/a", "POST").sent).not.toContain("mine(");
  });
});

describe("what a route is wrapped in", () => {
  const wrap = {
    "lib/wrap.ts":
      "export const withUser = (fn) => async (req, res) => {\n  if (!(await userOf(req))) return refuse(res);\n  return fn(req, res);\n};\nconst userOf = (req) => db.user.find(req.headers.token);\nconst refuse = (res) => res.status(401).end();",
  };
  const A = 'import { withUser } from "../../lib/wrap";\n';
  it.each([
    ["the older kind", { "pages/api/a.ts": `${A}export default withUser((req, res) => res.json(1));` }],
    [
      "by name",
      {
        "pages/api/a.ts": `${A}const handler = (req, res) => res.json(1);\nexport default withUser(handler);`,
      },
    ],
    [
      "under a new name first",
      {
        "pages/api/a.ts": `${A}const handler = withUser((req, res) => res.json(1));\nexport default handler;`,
      },
    ],
    [
      "the newer kind",
      {
        "app/api/a/route.ts": `${A.replace("../../", "../../../")}export const GET = withUser(async () => Response.json(1));`,
      },
    ],
    [
      "in a wrapper with a say of its own",
      {
        "pages/api/a.ts": `${A}const withRole = (role) => (fn) => withUser(fn);\nexport default withRole("admin")((req, res) => res.json(1));`,
      },
    ],
  ])("is sent with it, with what that uses: %s", (_name, files) => {
    const { sent, notShown } = codeOf({ ...files, ...wrap });
    expect(sent).toContain("if (!(await userOf(req))) return refuse(res)");
    expect(sent).toContain("db.user.find(req.headers.token)");
    expect(notShown).toEqual([]);
  });
  it("one that cannot be found is named", () => {
    const files = {
      "pages/api/a.ts":
        'import { withUser } from "@/lib/gone";\nexport default withUser((req, res) => res.json(1));',
    };
    expect(codeOf(files).notShown).toEqual(["withUser"]);
  });
  it("what the handler hands the request to comes along, also when that is in an object", () => {
    const files = {
      "pages/api/a.ts":
        'import { work } from "../../lib/work";\nexport default (req, res) => work({ req, res });',
      "lib/work.ts":
        'export async function work({ req, res }) {\n  if (req.method !== "PUT") return res.status(405).end();\n  res.json(await save(req.body));\n}',
    };
    expect(codeOf(files, "/api/a", "PUT").sent).toContain("res.json(await save(req.body))");
  });
});

describe("what runs before every route", () => {
  const on = (matcher: string) =>
    `export function middleware(req) {\n  if (!req.cookies.get("session")) return NextResponse.redirect("/login");\n}\nexport const config = { matcher: ${matcher} };`;
  const app = (text: string, name = "middleware.ts", version = "15.0.0") => ({
    "package.json": `{ "dependencies": { "next": "${version}" } }`,
    [name]: text,
    "app/api/a/route.ts": GET,
    "app/api/b/[id]/route.ts": GET,
  });
  const runsFor = (files: Files) =>
    ["/api/a", "/api/b/{id}"].filter((path) =>
      codeOf(files, path).sent.includes('req.cookies.get("session")'),
    );
  it.each([
    ["one address", '"/api/a"', ["/api/a"]],
    ["a list", '["/login", "/api/b/:path*"]', ["/api/b/{id}"]],
    ["an object", '[{ source: "/api/b/:id", has: [{ type: "header", key: "x" }] }]', ["/api/b/{id}"]],
    ["all but some", '"/((?!api).*)"', []],
    ["everything", '"/(.*)"', ["/api/a", "/api/b/{id}"]],
    ["worked out, so it may be all of them", "made()", ["/api/a", "/api/b/{id}"]],
    ["partly worked out", '["/login", PLACES]', ["/api/a", "/api/b/{id}"]],
  ])("only for the addresses in its matcher: %s", (_name, matcher, expected) => {
    expect(runsFor(app(on(matcher)))).toEqual(expected);
  });
  it("for all of them when it has no matcher", () => {
    const text = on('"/x"').replace(/\nexport const config.*/, "");
    expect(runsFor(app(text))).toEqual(["/api/a", "/api/b/{id}"]);
    expect(runsFor(app(`${text}\nexport const config = { runtime: "nodejs" };`))).toEqual([
      "/api/a",
      "/api/b/{id}",
    ]);
  });
  it("the matcher is sent as well", () => {
    expect(codeOf(app(on('"/api/a"'))).sent).toContain('matcher: "/api/a"');
  });
  it("is called proxy since version 16, and the old name still counts", () => {
    const proxy = on('"/api/a"').replace("middleware", "proxy");
    expect(runsFor(app(proxy, "proxy.ts", "^16.1.0"))).toEqual(["/api/a"]);
    expect(runsFor(app(proxy, "proxy.ts", "latest"))).toEqual(["/api/a"]);
    expect(runsFor(app(proxy, "proxy.ts", "15.4.0"))).toEqual([]);
    expect(runsFor({ ...app(proxy, "proxy.ts", "15.4.0"), "next.config.js": "" })).toEqual([]);
    expect(runsFor(app(on('"/api/a"'), "middleware.ts", "16.0.0"))).toEqual(["/api/a"]);
    expect(runsFor(app(on('"/api/a"'), "middleware.ts", "latest"))).toEqual(["/api/a"]);
  });
  it("only beside the folder with the routes", () => {
    expect(runsFor(app(on('"/api/a"'), "lib/middleware.ts"))).toEqual([]);
    const inSrc = { "src/app/api/a/route.ts": GET, "src/app/api/b/[id]/route.ts": GET };
    expect(runsFor({ "src/middleware.ts": on('"/api/a"'), ...inSrc })).toEqual(["/api/a"]);
    expect(runsFor({ "middleware.ts": on('"/api/a"'), ...inSrc })).toEqual([]);
  });
  it.each([
    [
      "the default of the file",
      (t: string) => t.replace("export function middleware", "export default function guard"),
    ],
    [
      "wrapped in something",
      (t: string) =>
        `const wrap = (fn) => (req) => fn(req);\n${t.replace("export function middleware(req) {", "export default wrap((req) => {").replace("}\nexport const", "});\nexport const")}`,
    ],
    [
      "under another name",
      (t: string) =>
        `${t.replace("export function middleware", "function guard")}\nexport { guard as middleware };`,
    ],
  ])("however it is exported: %s", (_name, change) => {
    expect(runsFor(app(change(on('"/api/a"'))))).toEqual(["/api/a"]);
  });
  it("from another file of the app, or from one that we do not have", () => {
    const files = {
      ...app(
        'export { guard as middleware } from "./lib/guard";\nexport const config = { matcher: "/api/a" };',
      ),
      "lib/guard.ts": 'export function guard(req) { if (!req.cookies.get("session")) return no(); }',
    };
    expect(runsFor(files)).toEqual(["/api/a"]);
    const gone = app(
      'export { auth as middleware } from "@/gone";\nexport const config = { matcher: "/api/a" };',
    );
    expect(codeOf(gone).notShown).toContain("middleware");
  });
  it("one that could not be read is said, and so is a server of the app's own", () => {
    const files = { ...app(""), "middleware.ts": undefined };
    expect(read(files).notes).toEqual(["middleware.ts:1"]);
    expect(said(files)[0]).toContain("nobody can see here what it checks");
    const server = {
      "app/api/a/route.ts": GET,
      "server.ts":
        'import next from "next";\nconst app = next({ dev });\nhttp.createServer(app.getRequestHandler()).listen(3000);',
    };
    expect(codeOf(server).notShown).toEqual(["server.ts"]);
    const others = {
      "app/api/a/route.ts": GET,
      "x.ts": 'import { next } from "./list";\nnext({ dev });',
      "y.ts": 'import { unstable_cache } from "next/cache";\nexport const all = unstable_cache(load);',
    };
    expect(codeOf(others).notShown).toEqual([]);
  });
  it("a server beside this app, in the same repository, is not its own", () => {
    const server = 'const next = require("next");\nconst app = next({ dev });';
    const of = (folder: string) => ({
      "package.json": "{}",
      "apps/web/package.json": PACKAGE,
      "apps/web/app/api/a/route.ts": GET,
      [`apps/${folder}/server.js`]: server,
    });
    expect(codeOf(of("web")).notShown).toEqual(["server.js"]);
    expect(codeOf(of("web-admin")).notShown).toEqual([]);
  });
});

describe("when not everything fits", () => {
  /** Ten lines, of about this many letters in the question. Many short ones would only make these tests slow. */
  const lines = (letters: number) => `  doTheWork("${"x".repeat(letters / 10 - 24)}");\n`.repeat(10);
  /** A function of that size, with its own name in it once. */
  const big = (name: string, letters: number, given = "") =>
    `export function ${name}(${given}) {\n${lines(letters)}  return ${name}Done;\n}\n`;
  const route = (body: string, names: string[]) => ({
    "app/api/a/route.ts": `import { ${names.join(", ")} } from "../../../lib/all";\nexport async function GET(req) {\n${body}\n}`,
  });
  const taken = (files: Files, names: string[]) => {
    const { sent, notShown } = codeOf(files);
    for (const n of names) expect(sent.includes(`${n}Done`)).toBe(!notShown.includes(n));
    return names.filter((n) => sent.includes(`${n}Done`));
  };
  const WORK = ["one", "two", "three"];
  const works = WORK.map((n) => big(n, 3000)).join("");
  it.each([
    ["it is called like a check", "checkOwner(1);", "checkOwner"],
    ["it is asked who somebody is", "await currentUser();", "currentUser"],
    ["it is asked what somebody is", "isOrderOwner();", "isOrderOwner"],
    ["it is handed the request", "prepare(req);", "prepare"],
  ])("what may be a check comes before what is as near: %s", (_why, call, name) => {
    const names = [...WORK, name];
    const files = {
      ...route(`one(); two(); three(); ${call}`, names),
      "lib/all.ts": works + big(name, 3000),
    };
    expect(taken(files, names)).toEqual(["one", "two", name]);
  });
  it.each([
    ["it is only named", "one(); two(); three(authOptions);", "authOptions"],
    ["it is about who wrote something", "one(); two(); three(); getAuthor();", "getAuthor"],
    ["it only starts like one", "one(); two(); three(); canvas();", "canvas"],
  ])("what only looks like a check waits for its turn: %s", (_why, body, name) => {
    const names = [...WORK, name];
    const files = { ...route(body, names), "lib/all.ts": works + big(name, 3000) };
    expect(taken(files, names)).toEqual(WORK);
  });
  it("one that is two calls away comes before what the route calls itself, and one further off does not", () => {
    const names = [...WORK, "start", "checkOwner"];
    const through = (n: number) =>
      Array.from(
        { length: n },
        (_, i) =>
          `export function start${i || ""}() { ${i + 1 < n ? `start${i + 1}` : "checkOwner"}(); return startDone; }\n`,
      ).join("");
    const of = (n: number) => ({
      ...route("start(); one(); two(); three();", names),
      "lib/all.ts": works + through(n) + big("checkOwner", 3000),
    });
    expect(taken(of(1), names)).toContain("checkOwner");
    expect(taken(of(4), names)).not.toContain("checkOwner");
  });
  it("one that is a part of something comes as soon", () => {
    const names = [...WORK, "start", "checkOwner"];
    const rights = `export const rights = {\n  checkOwner() {\n${lines(3000)}    return checkOwnerDone;\n  },\n  other() { return otherDone; },\n};\n`;
    const files = {
      ...route("start(); one(); two(); three();", [...WORK, "start"]),
      "lib/all.ts": `${works}export function start() { rights.checkOwner(); return startDone; }\n${rights}`,
    };
    expect(taken(files, names)).toEqual(["one", "two", "start", "checkOwner"]);
    expect(codeOf(files).sent).not.toContain("otherDone");
  });
  it("what such a check uses is as far off as it really is", () => {
    const names = ["start", "checkOwner", "one", "deep", "far"];
    const calls = (name: string, other: string) =>
      big(name, 3000).replace(`  return ${name}Done;`, `  ${other}();\n  return ${name}Done;`);
    const files = {
      ...route("start(); one();", ["one", "start"]),
      "lib/all.ts": `export function start() { checkOwner(); return startDone; }\n${calls("checkOwner", "far")}${calls("one", "deep")}${big("far", 3000)}${big("deep", 3000)}`,
    };
    expect(taken(files, names)).toEqual(["start", "checkOwner", "one", "deep"]);
  });
  it.each([
    ["in one call", "(fn)", "", "api(list)"],
    ["in two calls", "() {\n  return (fn)", "}", 'api("all")(list)'],
  ])(
    "what the route is wrapped in may take half of it, and another helper waits when it is that big: %s",
    (_name, head, end, call) => {
      const all =
        `export function api${head} {\n  return async (req) => {\n${lines(4800)}    apiDone();\n    return fn(req);\n  };\n}\n${end}`.replace(
          "return (fn) {",
          "return (fn) => {",
        );
      const files = {
        "app/api/a/route.ts": `import { api, one, two } from "../../../lib/all";\nconst list = async () => { one(); two(); };\nexport const GET = ${call};`,
        "lib/all.ts": works + all,
      };
      expect(taken(files, ["api", "one", "two"])).toEqual(["api", "one"]);
      const other = {
        ...route("huge(); one(); two();", ["huge", "one", "two"]),
        "lib/all.ts": works + big("huge", 4800),
      };
      expect(taken(other, ["huge", "one", "two"])).toEqual(["one", "two"]);
    },
  );
  it("what the only function of an object stands in is there from the start, and is not said to be missing", () => {
    const code = codeOf({
      "app/api/a/route.ts": 'import { list } from "../../../lib/all";\nexport const GET = wrap(list);',
      "lib/all.ts": `export const list = api({\n  onlyFor: "${"x".repeat(2500)}",\n  handler: async (req) => { checkOwner(req); return save(req); },\n});\n${big("checkOwner", 4500, "req")}${big("save", 2000, "req")}`,
    });
    expect(code.notShown).toEqual([]);
    expect(code.sent).toContain("list = api({");
  });
  it("a wrapper that others are made of is further off with each of them", () => {
    const names = [...WORK, "third"];
    const files = {
      "app/api/a/route.ts":
        'import { api, one, three, two } from "../../../lib/all";\nexport const GET = api(async () => { one(); two(); three(); });',
      "lib/all.ts": `${works}export const api = (fn) => checkFirst(fn);\nexport const checkFirst = (fn) => third(fn);\nexport function third(fn) {\n${lines(3000)}  thirdDone();\n  return (req) => fn(req);\n}\n`,
    };
    expect(taken(files, names)).toEqual(WORK);
  });
  it("a wrapper that is longer than all the room is named, and the route itself is refused when it is", () => {
    const wrapped = {
      "app/api/a/route.ts":
        'import { guard } from "../../../lib/all";\nexport const GET = guard(async () => Response.json(routeDone));',
      "lib/all.ts": `export function guard(fn) {\n  return async (req) => {\n${lines(12_000)}    return fn(req);\n  };\n}\n`,
    };
    expect(codeOf(wrapped).sent).toContain("Response.json(routeDone)");
    expect(codeOf(wrapped).notShown).toEqual(["guard"]);
    const behind = {
      "app/api/a/route.ts":
        'import { guard, list } from "../../../lib/all";\nexport const GET = guard(list);',
      "lib/all.ts": `export const guard = (fn) => (req) => fn(req);\n${big("list", 12_000, "req")}`,
    };
    expect(() => codeOf(behind)).toThrow("too long to send");
  });
  it("the code of another method takes no room", () => {
    const post = `if (req.method === "POST") {\n${lines(9000)}  return res.json(1);\n}\n`;
    const files = pages(
      `if (req.method === "GET") return res.json(one(), two());\n${post}res.status(405).end();`,
      'import { one, two } from "../../lib/all";\n',
    );
    expect(taken({ ...files, "lib/all.ts": works }, ["one", "two"])).toEqual(["one", "two"]);
  });
  it("code with a part in it that is left out is there once, and is not said to be missing", () => {
    const run = `const run = async () => {\n  if (req.method === "POST") { save(req.body); }\n${lines(5000)}  return one();\n};`;
    const files = pages(
      `if (req.method !== "GET" && req.method !== "POST") return res.status(405).end();\n${run}\nres.json(await run());`,
      'import { one } from "../../lib/all";\n',
    );
    const all = { ...files, "lib/all.ts": works };
    expect(taken(all, ["one"])).toEqual(["one"]);
    expect(codeOf(all).notShown).toEqual([]);
  });
  const middleware = (body: string) =>
    `import { far } from "./lib/all";\nexport function middleware(req) {\n  ${body}\n  far();\n}\nexport const config = { matcher: "/api/:path*" };\n`;
  it("middleware that asks who somebody is: itself first, and what it uses last", () => {
    const names = [...WORK, "far"];
    const files = {
      ...route("one(); two(); three();", WORK),
      "lib/all.ts": works + big("far", 3000),
      "middleware.ts": middleware("if (!req.cookies.session) return no();"),
    };
    expect(codeOf(files).sent).toContain("if (!req.cookies.session) return no()");
    expect(taken(files, names)).toEqual(WORK);
  });
  it.each(["currentUser", "prepare"])("also after what is further off in the route: %s", (name) => {
    const names = ["start", "one", "two", "deep"];
    const files = {
      ...route("start(); one(); two();", ["one", "start", "two"]),
      "lib/all.ts": `${works}export function start() { deep(); return startDone; }\n${big("deep", 3000)}${big(name, 3000)}`,
      "middleware.ts": middleware(`if (!req.cookies.session) return no();\n  ${name}();`).replaceAll(
        "far",
        name,
      ),
    };
    expect(taken(files, [...names, name])).toEqual(names);
  });
  it("middleware that asks who somebody is comes before what the route uses", () => {
    const long = middleware(`${lines(2000)}  if (!req.cookies.session) return no();`);
    const files = { ...route("one(); two(); three();", WORK), "lib/all.ts": works, "middleware.ts": long };
    expect(codeOf(files).sent).toContain("if (!req.cookies.session) return no()");
    expect(taken(files, WORK)).toEqual(["one", "two"]);
  });
  it("middleware that does not comes after everything that the route uses", () => {
    const long = middleware(`${lines(2000)}  setLanguage(req);`);
    const files = { ...route("one(); two(); three();", WORK), "lib/all.ts": works, "middleware.ts": long };
    expect(taken(files, WORK)).toEqual(WORK);
    expect(codeOf(files).sent).not.toContain("setLanguage");
    expect(codeOf(files).notShown).toContain("middleware");
  });
  it("what writes a log comes last of all", () => {
    const names = [...WORK, "logger"];
    const files = {
      ...route("logger(); one(); two(); three();", names),
      "lib/all.ts": works + big("logger", 3000),
    };
    expect(taken(files, names)).toEqual(WORK);
  });
  it("lines that take something from Next itself are not sent, and those from others are", () => {
    const files = {
      "app/api/a/route.ts": `import { NextResponse } from "next/server";\nimport { z } from "zod";\nimport Stripe from "stripe";\nexport const GET = () => NextResponse.json(new Stripe().all(z.string()));`,
    };
    const { sent } = codeOf(files);
    expect(sent).toContain('import Stripe from "stripe"');
    expect(sent).not.toMatch(/next\/server|"zod"/);
  });
});

describe("what is only said", () => {
  const api = (text: string) => ({ "pages/api/a.ts": text });
  const route = (text: string) => ({ "app/api/a/route.ts": text });
  it.each([
    [
      "tRPC",
      route(
        'import { fetchRequestHandler } from "@trpc/server/adapters/fetch";\nconst handler = (req) => fetchRequestHandler({ req, router });\nexport { handler as GET };',
      ),
    ],
    [
      "tRPC, in a function that is wrapped in something",
      route(
        'import { fetchRequestHandler } from "@trpc/server/adapters/fetch";\nconst handler = (req) => fetchRequestHandler({ req, router });\nconst open = (fn) => (req) => fn(req);\nexport const GET = open(handler);',
      ),
    ],
    [
      "tRPC, the older kind",
      api(
        'import { createNextApiHandler } from "@trpc/server/adapters/next";\nexport default createNextApiHandler({ router });',
      ),
    ],
    [
      "GraphQL",
      route(
        'import { startServerAndCreateNextHandler } from "@as-integrations/next";\nconst handler = startServerAndCreateNextHandler(server);\nexport { handler as GET };',
      ),
    ],
    [
      "GraphQL, called with the request",
      api(
        'import { createYoga } from "graphql-yoga";\nconst yoga = createYoga({ schema });\nexport default async (req, res) => { await yoga(req, res); };',
      ),
    ],
    [
      "next-connect",
      api(
        'import nc from "next-connect";\nexport default nc().use(auth).get((req, res) => res.json(1)).post((req, res) => res.json(2));',
      ),
    ],
    [
      "next-connect, by name",
      api(
        'import nc from "next-connect";\nconst handler = nc();\nhandler.get((req, res) => res.json(1));\nexport default handler;',
      ),
    ],
    [
      "next-connect, as it is now",
      api(
        'import { createRouter } from "next-connect";\nconst router = createRouter();\nrouter.get((req, res) => res.json(1));\nexport default router.handler();',
      ),
    ],
    [
      "next-connect, called with the request",
      route(
        'import { createEdgeRouter } from "next-connect";\nconst router = createEdgeRouter();\nrouter.get(list);\nexport async function GET(req, ctx) { return router.run(req, ctx); }',
      ),
    ],
    [
      "next-connect, made by a function of the app",
      {
        ...api('import make from "../../make";\nexport default make().get((req, res) => res.json(1));'),
        "make.ts":
          'import nc from "next-connect";\nexport default function make() { return nc({ onError }); }',
      },
    ],
    [
      "Hono",
      route(
        'import { Hono } from "hono";\nimport { handle } from "hono/vercel";\nconst app = new Hono();\nexport const GET = handle(app);',
      ),
    ],
  ])("a package that looks up by itself what is asked: %s", (_name, files) => {
    expect(read(files).routes).toEqual([]);
    expect(said(files)).toEqual([expect.stringContaining("such as tRPC, GraphQL or next-connect")]);
  });
  it("one that is only asked for something is no such package", () => {
    const files = route(
      'import { createCallerFactory } from "@trpc/server";\nconst create = createCallerFactory(router);\nexport async function GET(req) {\n  const caller = create({ user: 1 });\n  return Response.json(await caller.orders.list());\n}',
    );
    expect(read(files)).toEqual(only("GET /api/a"));
  });
  it("Server Actions, once, with how many files have them", () => {
    const one = { ...route(GET), "app/actions.ts": "'use server';\nexport async function add() {}" };
    expect(said(one)).toEqual([expect.stringMatching(/^This file has Server Actions/)]);
    const more = {
      ...one,
      "app/b.tsx": 'export default function B() {\n  async function save() {\n    "use server"\n  }\n}',
      "lib/c.ts": '// "use server" is what it says there\nexport const c = "use server";',
      "app/d.test.ts": '"use server";\n',
      "app/e.ts": undefined,
    };
    expect(said(more)).toEqual([expect.stringMatching(/^2 files, such as this one, have Server Actions/)]);
    expect(read(more).notes).toEqual(["app/actions.ts:1"]);
    const other = {
      "package.json": "{}",
      "web/package.json": PACKAGE,
      "web/app/api/a/route.ts": GET,
      "other/x.ts": '"use server";\n',
    };
    expect(said(other)).toEqual([]);
  });
});

describe("code that asks about an address, next to an app of Next", () => {
  const found = (code: string) => routesInSource("/a/x.ts", code, "/a").map((r) => `${r.method} ${r.path}`);
  it("asks what was asked for, and not what came back", () => {
    expect(found('if (path === "/orders" && req.method === "POST") save();')).toEqual(["POST /orders"]);
    expect(found('const isIt = path === "/orders"; if (isIt && req.method === "POST") save();')).toEqual([
      "POST /orders",
    ]);
    expect(found('if (isRoute(req, { method: "POST", path: "/orders" })) save();')).toEqual(["POST /orders"]);
    expect(found('const res = await fetch("/orders", { method: "POST" }); if (res.ok) done();')).toEqual([]);
    expect(found('if ((await fetch("/orders", { method: "POST" })).ok) done();')).toEqual([]);
    expect(found('const send = useSend("/orders", { method: "POST" }); if (send.isBusy) wait();')).toEqual(
      [],
    );
  });

  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "gatehouse-next-test-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  async function listed(files: Record<string, string>) {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
    const got = await readSource(dir, "x");
    return {
      routes: got.workList.candidates.map((c) => `${c.method} ${c.path}`),
      notes: got.notes.map((n) => `${n.file}: ${n.message}`),
    };
  }
  const ASKS = 'if (req.url === "/status" && req.method === "GET") res.end("fine");';
  it("is no route, because only a folder is one there", async () => {
    const app = { "web/package.json": PACKAGE, "web/app/api/a/route.ts": GET };
    expect((await listed({ ...app, "web/lib/track.ts": ASKS })).routes).toEqual(["GET /api/a"]);
  });
  it("but another program of the same repository has routes of its own", async () => {
    const app = { "web/package.json": PACKAGE, "web/app/api/a/route.ts": GET, "web-hooks/main.ts": ASKS };
    expect((await listed({ ...app, "api/main.ts": ASKS })).routes).toEqual(["GET /api/a", "GET /status"]);
  });
  it("and so does the app's own server", async () => {
    const app = { "package.json": PACKAGE, "app/api/a/route.ts": GET };
    const server = `import next from "next";\nconst app = next({});\ncreateServer((req, res) => { ${ASKS} });`;
    expect((await listed({ ...app, "server.ts": server })).routes).toEqual(["GET /api/a", "GET /status"]);
  });
  it("an app of Next without any route hides nothing", async () => {
    const app = { "package.json": PACKAGE, "app/page.tsx": "export default () => 1;" };
    expect((await listed({ ...app, "lib/status.ts": ASKS })).routes).toEqual(["GET /status"]);
  });
  it("a test is none, in whatever app", async () => {
    expect(
      (
        await listed({
          "src/main.ts": "start();",
          "src/main.test.ts": ASKS,
          "e2e/app.ts": ASKS,
          "src/__mocks__/app.ts": ASKS,
          "src/__e2e__/app.ts": ASKS,
        })
      ).routes,
    ).toEqual([]);
  });
  it("a file that is a route of Next is not read by the rules of others as well", async () => {
    const express = 'import express from "express";\nconst app = express();\napp.use(load());\n';
    const files = {
      "package.json": PACKAGE,
      "pages/api/a.ts": `${express}app.get(somewhere(), list);\nexport default (req, res) => res.json(app.get("x"));`,
    };
    const { routes, notes } = await listed(files);
    expect(routes).toEqual(["GET /api/a"]);
    expect(notes.filter((n) => !n.includes("took GET"))).toEqual([]);
  });
});

describe("what is said about Next.js itself", () => {
  it("it is no longer a framework that cannot be read", () => {
    const files = filesOf({ "app/page.tsx": "export default () => 1;" });
    expect(unreadFrameworks(files)).toEqual([]);
    expect(whyNoRoutes({ files, notes: [] })).toMatchObject({
      status: "no_routes",
      reason: expect.stringContaining("This code uses Next.js, but no route is in it."),
    });
  });
});

describe("the sample Next.js shop", () => {
  const SAMPLE = join(import.meta.dirname, "../../../fixtures/samples/next-shop");
  it("all seven operations, each with its check, and the address that is for many is reported", async () => {
    const got = await readSource(SAMPLE, "x");
    expect(got.workList.candidates.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/customers/{customerId}/orders",
      "GET /api/orders",
      "GET /api/orders/{orderId}",
      "GET /api/orders/{orderId}/delivery",
      "GET /api/products",
      "POST /api/orders",
      "POST /api/orders/cancel",
    ]);
    expect(got.secrets).toEqual([]);
    expect(got.notes).toMatchObject([{ file: "app/api/pictures/[...path]/route.ts", line: 1 }]);
    for (const c of got.workList.candidates) {
      const out = routeCode(c, got.files);
      const text = out.ok ? out.files.map((f) => f.text).join("\n") : "";
      expect(out).toMatchObject({ ok: true, notShown: [] });
      // Everybody may see the products. All others ask who is asking.
      expect([c.path, /\b401\b/.test(text)]).toEqual([c.path, c.path !== "/api/products"]);
      // One function answers both of these, and each is sent without the other.
      if (c.path === "/api/orders") expect(/req\.body/.test(text)).toBe(c.method === "POST");
    }
  });
});
