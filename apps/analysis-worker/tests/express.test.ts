/**
 * Slice 6: the routes of an Express app, also when they are split over routers and files.
 *
 * What these tests prove:
 *   - an address is put together correctly however the routers are written and connected
 *   - what cannot be followed is reported, and no address is ever made up for it
 *   - every check that runs before a route is sent with it, and other routes' code is not
 *   - when nothing is understood, the analysis stops before the AI, and says why and what to do
 */
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listAnalyses } from "../../request-handler/src/analyses.js";
import { startAnalysis } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { connect } from "../src/db.js";
import { expressApp, fromExpressPath } from "../src/express.js";
import { unreadFrameworks, whyNoRoutes } from "../src/frameworks.js";
import { inputsRead } from "../src/inputs-read.js";
import { readOpenApi } from "../src/reader.js";
import { MAX_CODE, routeCode } from "../src/route-code.js";
import { buildWorkList, type Candidate } from "../src/work-list.js";
import { workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

const SAMPLES = join(import.meta.dirname, "../../../fixtures/samples");
const asFiles = (files: Record<string, string>): EvidenceFile[] =>
  Object.entries(files).map(([path, text]) => ({
    path,
    text,
    bytes: text.length,
    scan: "clean",
    untrusted: true,
  }));
/** The routes as "GET /x", and the lines that are reported instead. */
function read(files: Record<string, string> | string) {
  const all = typeof files === "string" ? { "app.js": files } : files;
  const app = expressApp(asFiles(all));
  return {
    routes: app.routes.map((r) => `${r.method} ${r.path}`),
    notes: app.notes.map((n) => `${n.file}:${n.line}`),
    says: app.notes.map((n) => n.message).join("\n"),
  };
}
const APP = `import express, { Router } from "express";\nconst app = express();\n`;
const none = { notes: [], says: "" };

it("Express that a file of the app passes on is still Express", () => {
  const code = `import { web, Router } from "./web.js"; const app = web(); const r = Router(); r.get("/b", h); app.use("/a", r);`;
  const web = `export { default as web, Router } from "express";`;
  expect(read({ "app.js": code, "web.js": web })).toEqual({ routes: ["GET /a/b"], ...none });
});

describe("a function that is written with all the ways to call it", () => {
  const ways = (head: string) => `${head}(id: string): string;\n${head}(id: number): string;\n`;
  const H = `import { Orders, open } from "./orders";\n`;
  /** What is sent for a route that makes this call. */
  const sentFor = (call: string, orders: string) => {
    const files = asFiles({
      "app.ts": `${H}${APP}app.get("/a", (req, res) => res.json(${call}));`,
      "orders.ts": orders,
    });
    const [evidence] = expressApp(files).routes;
    const candidate = {
      method: "GET",
      path: "/a",
      foundIn: "code",
      notInOpenApi: true,
      evidence,
    } as Candidate;
    const code = routeCode(candidate, files);
    if (!code.ok) throw new Error(code.reason);
    return { text: code.files.map((f) => f.text).join("\n"), notShown: code.notShown };
  };
  it.each([
    [
      "a function",
      "open(1)",
      `${ways("export function open")}export function open(id: unknown) { return "THE CODE"; }`,
    ],
    [
      "a method",
      "new Orders().open(1)",
      `export class Orders {\n${ways("open")}open(id: unknown) { return "THE CODE"; }\n}`,
    ],
    [
      "what makes a thing",
      "new Orders(1).open()",
      `export class Orders {\nconstructor(id: string);\nconstructor(id: number);\nconstructor(private id: unknown) { start("THE CODE"); }\nopen() { return this.id; }\n}`,
    ],
  ])("is sent with what it does, and without those ways: %s", (_name, call, orders) => {
    const { text, notShown } = sentFor(call, orders);
    expect(text).toContain("THE CODE");
    expect(text).not.toMatch(/id: (string|number)/);
    expect(notShown).toEqual([]);
  });
  it.each([
    [
      "one of the class and one of each thing",
      "Orders.open(1)",
      `export class Orders {\nstatic open(id) { return "THE CODE"; }\nopen() { return 2; }\n}`,
    ],
    [
      "one that is somewhere else",
      "open(1)",
      "export declare function open(id): THE_CODE;\nexport const x = 1;",
    ],
  ])("that is none of those: %s", (_name, call, orders) => {
    const { text, notShown } = sentFor(call, orders);
    expect(text).toMatch(/THE.CODE/);
    expect(notShown).toEqual([]);
  });
  it("is followed to where the routes are", () => {
    const inMaker = `class Setup { constructor(a: Express); constructor(a: Express, b: string); constructor(a: Express, b?: string) { a.get("/x", h); } }\nnew Setup(app);`;
    const inMethod = `class Setup { constructor(a: Express); constructor(private a: Express, b?: string) {} start(): void; start(b?: string) { this.a.get("/x", h); } }\nnew Setup(app).start();`;
    const inFunction = `function setup(a: Express): void; function setup(a: Express, b?: string) { a.get("/x", h); }\nsetup(app);`;
    for (const code of [inMaker, inMethod, inFunction])
      expect(read({ "app.ts": `${APP}${code}` })).toEqual({ routes: ["GET /x"], ...none });
  });
});

describe("a loop over a list that is written out", () => {
  const TWO = `${APP}const a = Router(); a.get("/x", h); const b = Router(); b.post("/y", h);
const list = [{ path: "/a", route: a }, { path: "/b", route: b }];\n`;
  const both = { routes: ["GET /a/x", "POST /b/y"], ...none };
  it.each([
    ["forEach", `list.forEach((r) => { app.use(r.path, r.route); });`],
    ["its parts by name", `list.forEach(({ path, route: it }) => app.use(path, it));`],
    ["for of", `for (const r of list) app.use(r.path, r.route);`],
    ["for of, its parts by name", `for (const { path: p, route } of list) app.use(p, route);`],
    ["an address built from it", "list.forEach((r) => app.use(`${r.path}`, r.route));"],
  ])("%s", (_name, code) => {
    expect(read(TWO + code)).toEqual(both);
  });

  it("an item that leaves something out gets what is usual", () => {
    const list = `[{ route: a }, { path: "/b", route: b }]`;
    const code = `${TWO}${list}.forEach(({ path = "/a", route }) => app.use(path, route));`;
    expect(read(code)).toEqual(both);
  });

  it("a list of functions that add routes", () => {
    const code = `${APP}const one = (x) => x.get("/one", h); const two = (x) => x.get("/two", h);
[one, two].forEach((add) => add(app));`;
    expect(read(code)).toEqual({ routes: ["GET /one", "GET /two"], ...none });
  });

  it("such a function that is also given another router", () => {
    const code = `${APP}const one = (x) => x.get("/one", h); const two = (x) => x.get("/two", h);
const o = Router(); app.use("/o", o); two(o);\n[one, two].forEach((add) => add(app));`;
    const got = read(code);
    expect(got.routes.sort()).toEqual(["GET /o/two", "GET /one", "GET /two"]);
    expect(got.notes).toEqual([]);
  });

  it("a list with more in it: what is written out is read, and the rest is reported", () => {
    const got = read(`${TWO}[...more, { path: "/c", route: a }].forEach((r) => app.use(r.path, r.route));`);
    expect(got.routes).toEqual(["GET /c/x"]);
    expect(got.notes).toContain("app.js:5");
  });

  it("a list that gets more later, also in another file", () => {
    const more = `list.push({ path: "/c", route: a });`;
    const loop = `for (const r of list) app.use(r.path, r.route);`;
    expect(read(`${TWO}${more}\n${loop}`).routes).toEqual([...both.routes, "GET /c/x"]);
    const files = {
      "app.js": `${APP}import { list } from "./list.js";\nimport "./more.js";\n${loop}`,
      "list.js": `export const list = [];`,
      "more.js": `import { Router } from "express";\nimport { list } from "./list.js";\nconst a = Router(); a.get("/x", h);\n${more}`,
    };
    expect(read(files).routes).toEqual(["GET /c/x"]);
  });

  it("what runs in front of the list is sent with each route", () => {
    const files = asFiles({
      "app.js": `${TWO}function check() { return "CHECK"; }
app.use(check);\nlist.forEach((r) => app.use(r.path, r.route));`,
    });
    for (const [method, path] of [
      ["GET", "/a/x"],
      ["POST", "/b/y"],
    ] as const) {
      const r = expressApp(files).routes.find((x) => x.method === method && x.path === path);
      expect(r?.before.some((s) => s.call.getText() === "app.use(check)")).toBe(true);
    }
  });

  it.each([
    [
      "a router made in the loop",
      `list.forEach((r) => { const s = Router(); s.use(r.route); app.use(r.path, s); });`,
    ],
    [
      "a router a function makes in the loop",
      `function make() { return Router(); }\nfor (const r of list) { const s = make(); s.use(r.route); app.use(r.path, s); }`,
    ],
    ["a list with more in it", `[...more, ...list].forEach((r) => app.use(r.path, r.route));`],
    ["another function than forEach", `list.reduce((r) => app.use(r.path, r.route));`],
    [
      "a list that is worked out and gets more",
      `const all = load();\nall.push({ path: "/c", route: a });\nfor (const r of all) app.use(r.path, r.route);`,
    ],
    [
      "a list that is replaced by another one",
      `let all = list;\nif (process.env.X) all = [];\nall = other;\nfor (const r of all) app.use(r.path, r.route);`,
    ],
  ])("%s: no address is made up, and it is reported", (_name, code) => {
    const got = read(TWO + code);
    expect(got.routes).toEqual([]);
    expect(got.notes.length).toBeGreaterThan(0);
  });

  it("routes made in a loop are still reported, not listed", () => {
    const got = read(`${APP}[{ p: "/a" }, { p: "/b" }].forEach((r) => app.get(r.p, h));`);
    expect(got).toMatchObject({ routes: [], notes: ["app.js:3"] });
  });
});

describe("which checks belong to an address", () => {
  const checks = (code: string) =>
    expressApp(asFiles({ "app.js": APP + code })).routes[0]?.before.map((s) => s.call.getText());
  it("capitals make no difference, as in Express", () => {
    expect(checks(`app.use("/Admin", check); app.get("/admin/x", h);`)).toEqual([`app.use("/Admin", check)`]);
  });
  it("in another file it counts, wherever it is written there", () => {
    const app = expressApp(
      asFiles({
        "app.js": `import express from "express"; export const app = express();`,
        "a.js": `import { app } from "./app"; app.get("/a", h);`,
        "b.js": `import { app } from "./app"; ${"/* far down */ ".repeat(20)} app.use(check);`,
      }),
    );
    expect(app.routes[0]?.before.map((s) => s.call.getText())).toEqual(["app.use(check)"]);
  });
  it.each([
    ["a function", `function setup(a) { a.use(check); }\nsetup(app); app.get("/x", h);`],
    [
      "a function in a function",
      `const inner = (b) => b.use(check);\nconst setup = (a) => inner(a);\nsetup(app); app.get("/x", h);`,
    ],
  ])("one that %s adds to the app is not lost", (_name, code) => {
    expect(checks(code)?.join()).toContain("use(check)");
  });
  it("but not one that is added to the app after the route", () => {
    expect(checks(`function setup(a) { a.use(check); }\napp.get("/x", h); setup(app);`)).toEqual([]);
  });
  it.each([
    [
      "to what makes a router",
      `app.use("/v1", x.go({ checkOwner, other }));`,
      `export const go = ({ checkOwner }) => { const r = Router(); r.get("/a", (q) => checkOwner(q)); return r; };`,
    ],
    [
      "to a function that is given the app",
      `x.go(app, checkOwner, other);`,
      `export function go(a, check) { a.use(check); a.get("/v1/a", h); }`,
    ],
    [
      "to another function than the route's",
      `x.go(app, { check: checkOwner, other }); app.get("/v1/a", h);`,
      `export function go(a, { check }) { a.use((q, s, next) => check(q, next)); }`,
    ],
    [
      "to a class",
      `new x.Go(app, checkOwner, other);`,
      `export class Go { constructor(a, check) { this.check = check; a.get("/v1/a", this.list); }
  list = (q) => this.check(q); }`,
    ],
    ["by a loop", `for (const c of [checkOwner]) app.use(c); app.get("/v1/a", h);`, ""],
  ])("what is handed %s comes along, and nothing else does", (_name, use, code) => {
    const files = {
      "app.js": `${APP}import * as x from "./x.js"; import { checkOwner, other } from "./checks.js";\n${use}`,
      "x.js": `import { Router } from "express";\n${code}`,
      "checks.js": `export const checkOwner = () => "OWNER";\nexport const other = () => "OTHER";`,
    };
    const all = asFiles(files);
    const route = expressApp(all).routes.find((r) => r.path === "/v1/a");
    const got = routeCode({ method: "GET", path: "/v1/a", evidence: route } as unknown as Candidate, all);
    const sent = got.ok ? got.files.map((f) => f.text).join("\n") : "";
    expect(sent).toContain(`"OWNER"`);
    expect(sent).not.toContain(`"OTHER"`);
  });
  it("of a chain, only the route's own part is sent", () => {
    const all = asFiles({ "app.js": `${APP}app.get("/a", () => "ONE").get("/b", () => "TWO");` });
    const route = expressApp(all).routes.find((r) => r.path === "/a");
    const got = routeCode(
      { method: "GET", path: "/a", foundIn: "code", evidence: route } as unknown as Candidate,
      all,
    );
    const sent = got.ok ? got.files.map((f) => f.text).join("\n") : "";
    expect(sent).toContain("ONE");
    expect(sent).not.toContain("TWO");
  });
  it("one for a longer address does not", () => {
    expect(checks(`app.use("/a/:id", check); app.get("/a", h);`)).toEqual([]);
  });
});

it.each([
  ["a template", "`/a/${process.env.V}/b`"],
  ["a sum", `"/a/" + process.env.V`],
])("an address with an unknown part in %s is reported, never filled in", (_name, address) => {
  expect(read(`${APP}app.get(${address}, h);`)).toMatchObject({ routes: [], notes: ["app.js:3"] });
});

describe("a function that makes routers", () => {
  const MAKE = `${APP}function make() { const r = Router(); r.get("/all", h); return r; }\n`;
  it("used twice as it is, both have its routes", () => {
    expect(read(`${MAKE}app.use("/a", make()); app.use("/b", make());`)).toEqual({
      routes: ["GET /a/all", "GET /b/all"],
      ...none,
    });
  });
  it("used once, with more added to it", () => {
    expect(read(`${MAKE}const a = make(); a.get("/x", h); app.use("/a", a);`)).toEqual({
      routes: ["GET /a/all", "GET /a/x"],
      ...none,
    });
  });
  it("used twice with more added: no address is made up, and it is reported", () => {
    const got = read(`${MAKE}const a = make(); const b = make(); a.get("/x", h); b.get("/y", h);
app.use("/a", a); app.use("/b", b);`);
    expect(got).toMatchObject({ routes: [], notes: ["app.js:3"] });
    expect(got.says).toContain("could not tell them apart");
  });
  it("what is inside such a router is not reported a second time", () => {
    const got = read(`${MAKE}const a = make(); const b = make(); const c = Router(); c.get("/z", h);
a.use("/c", c); app.use("/a", a); app.use("/b", b);`);
    expect(got).toMatchObject({ routes: [], notes: ["app.js:3"] });
  });
});

it("a Router of another package is not one of ours", () => {
  const got = read({
    "app.js": `${APP}app.get("/a", h);`,
    "web.ts": `import type { Router } from "vue-router"; export function add(r: Router) { r.get("/x", h); }`,
  });
  expect(got).toEqual({ routes: ["GET /a"], ...none });
});

describe("import shortcuts from tsconfig.json", () => {
  const users = `import { Router } from "express"; import { check } from "@/check";
const r = Router(); r.get("/me", check, h); export default r;`;
  const files = (config: string, from: string, at = "tsconfig.json") => ({
    [at]: config,
    "src/app.ts": `${APP}import users from "${from}";\napp.use("/users", users);`,
    "src/users.ts": users,
    "src/check.ts": `export function check() { return "CHECKED"; }`,
  });
  const PATHS = `{ // a comment\n "compilerOptions": { "paths": { "@/*": ["./src/*"], }, }, }`;
  it.each([
    ["paths", PATHS, "@/users"],
    ["paths, with a base", `{"compilerOptions":{"baseUrl":"src","paths":{"~r/*":["*"]}}}`, "~r/users"],
    ["one whole name", `{"compilerOptions":{"paths":{"users-api":["./src/users.ts"]}}}`, "users-api"],
    ["a base alone", `{"compilerOptions":{"baseUrl":"./src"}}`, "users"],
    [
      "the longest one that fits",
      `{"compilerOptions":{"paths":{"@/*":["./other/*"],"@/u*":["./src/u*"]}}}`,
      "@/users",
    ],
    ["with an ending", `{"compilerOptions":{"paths":{"@/*.api":["./src/*"]}}}`, "@/users.api"],
    [
      "one with another ending does not count",
      `{"compilerOptions":{"paths":{"@/*":["./src/*"],"@/u*.x":["./no/*"]}}}`,
      "@/users",
    ],
    [
      "the second place, when it is not in the first",
      `{"compilerOptions":{"paths":{"@/*":["./no/*","./src/*"]}}}`,
      "@/users",
    ],
  ])("%s", (_name, config, from) => {
    expect(read(files(config, from))).toEqual({ routes: ["GET /users/me"], ...none });
  });

  it("jsconfig.json, and one nearer to the file, work too", () => {
    expect(read(files(PATHS, "@/users", "jsconfig.json")).routes).toEqual(["GET /users/me"]);
    const near = `{"compilerOptions":{"paths":{"@/*":["./*"]}}}`;
    const all = {
      ...files(near, "@/users", "src/tsconfig.json"),
      "tsconfig.json": `{"compilerOptions":{"paths":{"@/*":["./no/*"]}}}`,
    };
    expect(read(all).routes).toEqual(["GET /users/me"]);
  });

  it("a check behind a shortcut is sent to the AI", () => {
    const all = asFiles(files(PATHS, "@/users"));
    const [route] = expressApp(all).routes;
    const got = routeCode(
      { method: "GET", path: "/users/me", foundIn: "code", evidence: route } as unknown as Candidate,
      all,
    );
    expect(got.ok && got.files.map((f) => f.text).join("\n")).toContain("CHECKED");
    expect(got.ok && got.notShown).toEqual([]);
  });

  it("one that leads nowhere is reported, and a package is not", () => {
    const got = read(files(`{"compilerOptions":{"paths":{"@app/*":["./gone/*"]}}}`, "@app/users"));
    expect(got.routes).toEqual([]);
    expect(got.notes).toContain("src/app.ts:4");
    const pack = `${APP}import helmet from "helmet";\napp.use("/a", helmet);`;
    expect(
      read({ "tsconfig.json": `{"compilerOptions":{"paths":{"*":["./types/*"]}}}`, "app.ts": pack }).notes,
    ).toEqual([]);
  });

  it("without a base, a name is a package and not a folder", () => {
    expect(read(files(`{"compilerOptions":{}}`, "src/users")).routes).toEqual([]);
  });

  it("own code behind a base that cannot be followed is reported", () => {
    const got = read({
      "tsconfig.json": `{"compilerOptions":{"baseUrl":"./src"}}`,
      "src/app.ts": `${APP}import { hidden } from "parts";\napp.use("/a", hidden);`,
      "src/parts.ts": `export * from "somewhere";`,
    });
    expect(got).toMatchObject({ routes: [], notes: ["src/app.ts:4"] });
  });

  it("the AI is told about a check behind a shortcut that leads nowhere", () => {
    const all = asFiles({
      "tsconfig.json": `{"compilerOptions":{"paths":{"@app/*":["./gone/*"]}}}`,
      "app.ts": `${APP}import { check } from "@app/check"; app.get("/a", check, h);`,
    });
    const [route] = expressApp(all).routes;
    const got = routeCode(
      { method: "GET", path: "/a", foundIn: "code", evidence: route } as unknown as Candidate,
      all,
    );
    expect(got.ok && got.notShown.map((n) => n.name)).toContain("check");
  });

  it("a tsconfig.json that is broken changes nothing", () => {
    expect(read(files("{{{ nope", "./users.js")).routes).toEqual(["GET /users/me"]);
  });
});

describe("the app handed over inside an object", () => {
  it.each([
    ["the same name", `function add({ app }) { app.get("/a", h); }\nadd({ app });`],
    ["another name", `function add({ server: s }) { s.get("/a", h); }\nadd({ server: app });`],
  ])("%s", (_name, code) => {
    expect(read(APP + code)).toEqual({ routes: ["GET /a"], ...none });
  });
  it("from a file that is loaded while the program starts", () => {
    const got = read({
      "app.js": `${APP}async function start() { await require("./load").default({ app }); }`,
      "load.js": `export default ({ app }) => { app.get("/a", h); };`,
    });
    expect(got).toEqual({ routes: ["GET /a"], ...none });
  });
  it("is reported when it cannot be followed", () => {
    const got = read(`${APP}function add(all) { all.app.get("/a", h); }\nadd({ app });`);
    expect(got).toMatchObject({ routes: [], notes: ["app.js:4"] });
  });
});

describe("one file", () => {
  it.each([
    [
      "GET, POST and the others",
      `app.get("/a", h); app.post("/a", h); app.put("/a", h); app.patch("/a", h); app.delete("/a", h);`,
      ["GET /a", "POST /a", "PUT /a", "PATCH /a", "DELETE /a"],
    ],
    ["a part to fill in", `app.get("/a/:id/b/:other(\\\\d+)", h);`, ["GET /a/{id}/b/{other}"]],
    ["several addresses", `app.get(["/a", "/b"], h);`, ["GET /a", "GET /b"]],
    ["a pattern that is one address", String.raw`app.get(/^\/a\/(\d+)$/, h);`, ["GET /a/{id}"]],
    ["one address, many methods", `app.route("/a").get(h).all(check).post(h);`, ["GET /a", "POST /a"]],
    ["a chain", `app.get("/a", h).use(x).get("/b", h);`, ["GET /a", "GET /b"]],
    [
      "constants",
      "const V = '/v1'; const P = { items: `${V}/items` }; app.get(P.items + '/new', h);",
      ["GET /v1/items/new"],
    ],
    ["the slash at the end", `app.get("/", h); app.get("/a/", h);`, ["GET /", "GET /a"]],
    [
      "made first and filled in later",
      `let late; late = Router(); late.get("/a", h); app.use("/l", late);`,
      ["GET /l/a"],
    ],
    [
      "a router in a router",
      `const a = Router(); const b = express.Router({ mergeParams: true }); app.use("/a/:x", a); a.use("/b", b); b.get("/", h);`,
      ["GET /a/{x}/b"],
    ],
    [
      "one router in two places",
      `const a = Router(); app.use(["/a", "/b"], a); a.get("/x", h);`,
      ["GET /a/x", "GET /b/x"],
    ],
    [
      "a router with checks before it",
      `const a = Router(); app.use("/a", check, [other, a]); a.get("/x", h);`,
      ["GET /a/x"],
    ],
    ["an app in an app", `const sub = express(); app.use("/sub", sub); sub.get("/x", h);`, ["GET /sub/x"]],
  ])("%s", (_, code, routes) => {
    expect(read(APP + code)).toEqual({ routes, ...none });
  });

  it.each([
    ["a setting", `app.get("env"); app.set("x", 1);`],
    [
      "something else with a get",
      `const m = new Map(); m.get("/a", 1); axios.get("/b", {}); client.get("/c", h);`,
    ],
    ["a router that uses itself", `const a = Router(); app.use("/a", a); a.use("/b", a);`],
  ])("not a route: %s", (_, code) => {
    expect(read(APP + code)).toEqual({ routes: [], ...none });
  });

  it.each([
    ["import * as", `import * as express from "express"; const a = express(); a.get("/x", h);`],
    ["import =", `import express = require("express"); const a = express(); a.get("/x", h);`],
    ["require", `const express = require("express"); const a = express(); a.get("/x", h);`],
    ["require and call", `const a = require("express")(); a.get("/x", h);`],
    [
      "Router out of require",
      `const { Router: R } = require("express"); const a = require("express")(); const r = R(); a.use(r); r.get("/x", h);`,
    ],
    [
      "Router out of express",
      `const express = require("express"); const { Router } = express; const a = express(); const r = new Router(); a.use(r); r.get("/x", h);`,
    ],
    [
      "express-promise-router",
      `import express from "express"; import R from "express-promise-router"; const a = express(); const r = R(); a.use(r); r.get("/x", h);`,
    ],
  ])("Express by %s", (_, code) => {
    expect(read({ "app.ts": code })).toEqual({ routes: ["GET /x"], ...none });
  });
  it("another package's Router is not Express's", () => {
    expect(
      read(
        `import express from "express"; import { Router } from "other"; const r = Router(); r.get("/x", h);`,
      ).routes,
    ).toEqual([]);
  });
});

describe("split over files", () => {
  const use = (how: string, main = `app.use("/r", r);`) => `${APP}${how}\n${main}`;
  it.each([
    [
      "default export",
      {
        "app.ts": use(`import r from "./r.js";`),
        "r.ts": `import { Router } from "express"; const r = Router(); r.get("/x", h); export default r;`,
      },
    ],
    [
      "named export",
      {
        "app.ts": use(`import { things as r } from "./r";`),
        "r.ts": `import { Router } from "express"; export const other = 1, things = Router(); things.get("/x", h);`,
      },
    ],
    [
      "module.exports",
      {
        "app.js": use(`const r = require("./r");`),
        "r.js": `const r = require("express").Router(); r.get("/x", h); module.exports = r;`,
      },
    ],
    [
      "module.exports = { r }",
      {
        "app.js": use(`const { r } = require("./r");`),
        "r.js": `const r = require("express").Router(); r.get("/x", h); module.exports = { r };`,
      },
    ],
    [
      "exports.r",
      {
        "app.js": use(`const all = require("./r");`, `app.use("/r", all.r);`),
        "r.js": `const r = require("express").Router(); r.get("/x", h); exports.r = r;`,
      },
    ],
    [
      "straight from require",
      {
        "app.js": use("", `app.use("/r", require("./r"));`),
        "r.js": `const r = require("express").Router(); r.get("/x", h); module.exports = r;`,
      },
    ],
    [
      "import * as",
      {
        "app.ts": use(`import * as all from "./r.js";`, `app.use("/r", all.r);`),
        "r.ts": `import { Router } from "express"; export const r = Router(); r.get("/x", h);`,
      },
    ],
    [
      "an index that passes it on",
      {
        "app.ts": use(`import { r } from "./routes";`),
        "routes/index.ts": `export * from "./r.js";`,
        "routes/r.ts": `import { Router } from "express"; export const r = Router(); r.get("/x", h);`,
      },
    ],
    [
      "a function that makes it",
      {
        "app.ts": use(`import { make } from "./r.js";`, `app.use("/r", make(db));`),
        "r.ts": `import { Router } from "express"; export function make(db) { const r = Router(); r.get("/x", h); return r; }`,
      },
    ],
    [
      "a function that is given the app",
      {
        "app.ts": use(`import { add } from "./r.js";`, `add(app, db);`),
        "r.ts": `import type { Express } from "express"; export function add(app: Express) { app.get("/r/x", h); }`,
      },
    ],
    [
      "the same, in the old style and twice removed",
      {
        "app.js": use("", `require("./r")(app);`),
        "r.js": `module.exports = (a) => { more(a); }; function more(b) { b.get("/r/x", h); }`,
      },
    ],
    [
      "a class with its own router",
      {
        "app.ts": use(`import { Things } from "./r.js";`, `app.use("/r", new Things().router);`),
        "r.ts": `import { Router } from "express"; export class Things { router = Router(); constructor() { this.router.get("/x", h); } }`,
      },
    ],
    [
      "a class that is given the app",
      {
        "app.ts": use(`import { Things } from "./r.js";`, `new Things(app).add();`),
        "r.ts": `import type { Express } from "express"; export class Things { constructor(private app: Express) {} add() { this.app.get("/r/x", h); } }`,
      },
    ],
    [
      "an app class",
      {
        "app.ts": `import express, { Router } from "express"; import { r } from "./r.js"; class App { app; constructor() { this.app = express(); this.routes(); } routes() { this.app.use("/r", r); } }`,
        "r.ts": `import { Router } from "express"; export const r = Router(); r.get("/x", h);`,
      },
    ],
    [
      "a list of routers by name",
      {
        "app.ts": use(`import { routes } from "./r.js";`, `app.use("/r", routes.things);`),
        "r.ts": `import { Router } from "express"; const things = Router(); things.get("/x", h); export const routes = { things };`,
      },
    ],
  ] as [string, Record<string, string>][])("%s", (_, files) => {
    expect(read(files)).toEqual({ routes: ["GET /r/x"], ...none });
  });

  it("apps that are made in tests are not the app", () => {
    const text = `${APP}app.get("/only-in-a-test", h);`;
    expect(
      read({
        "app.ts": `${APP}app.get("/x", h);`,
        "app.test.ts": text,
        "tests/helper.ts": text,
        "src/__tests__/a.ts": text,
      }).routes,
    ).toEqual(["GET /x"]);
  });
});

describe("what cannot be followed is reported, not guessed", () => {
  it.each([
    [
      "an address from a setting",
      `const r = Router(); r.get("/x", h); app.use(process.env.BASE || "/api", r);`,
      [3],
    ],
    ["a pattern", `app.get("/files/*path", h);`, [3]],
    ["a part that may be left out", `app.get("/a/:id?", h);`, [3]],
    ["a pattern in the middle", `const r = Router(); r.get("/x", h); app.use("/a*", r);`, [3]],
    ["a router nobody uses", `const r = Router(); r.get("/x", h);`, [3]],
    ["a loop", `for (const r of routers) app.use(r.path, r.router);`, [3]],
    ["a loop with a function", `routers.forEach((r) => app.use("/a", r));`, [3]],
    ["a list that is spread out", `app.use("/a", ...routers);`, [3]],
    ["a method from a name", `for (const m of methods) app[m]("/x", h);`, [3]],
    ["a path alias", `import users from "@/routes/users";\napp.use("/users", users);`, [4]],
    ["a file that is not there", `import users from "./gone.js";\napp.use("/users", users);`, [4]],
    ["the app given to something hidden", `import add from "@/routes";\nadd(app);`, [4]],
    ["every method", `app.all("/hook", h);`, [3]],
  ])("%s", (_, code, lines) => {
    const { routes, notes } = read(APP + code);
    expect(routes).toEqual([]);
    expect(notes).toEqual(lines.map((l) => `app.js:${l}`));
  });
  it("an app where everything calls everything comes to an end, and that is said", () => {
    const names = Array.from({ length: 14 }, (_, i) => `f${i}`);
    const calls = names.map((f) => `${f}(r);`).join(" ");
    const code = names.map((f) => `function ${f}(r) { ${calls} }`).join("\n");
    const { routes, notes, says } = read(`${APP}${code}\nf0(app);\napp.get("/a", h);`);
    expect(routes).toEqual(["GET /a"]);
    expect(notes).toHaveLength(1);
    expect(says).toContain("routes and checks may be missing");
  });
  it("and the routes beside it are still found", () => {
    const { routes, notes } = read(`${APP}app.get("/a*", h);\napp.get("/b", h);`);
    expect([routes, notes]).toEqual([["GET /b"], ["app.js:3"]]);
  });
  it("things that are no routes are not reported", () => {
    const { notes } = read(
      `${APP}import http from "node:http"; import helmet from "helmet"; import { auth } from "@/auth";
app.use(helmet()); app.use("/docs", helmet()); app.use(auth); app.use((req, res, next) => next());
const server = http.createServer(app); server.on("x", app); app.all("*", check); app.all("/b", check); app.get("/b", h); Sentry.setup(app);`,
    );
    expect(notes).toEqual([]);
  });

  it.each([
    ["/a/:id", "/a/{id}"],
    ["/:from-:to", "/{from}-{to}"],
    ["/a/:file.json", "/a/{file}.json"],
    ["/", ""],
    ["a", undefined],
    ["/a/*", undefined],
    ["/a/:id?", undefined],
    ["/a{/:b}", undefined],
    ["/(a|b)", undefined],
  ])("%s is read as %s", (typed, path) => {
    expect(fromExpressPath(typed)).toBe(path);
  });
});

/** What the AI is shown for one route. */
function pick(files: Record<string, string>, method: string, path: string) {
  const all = asFiles(files);
  const r = expressApp(all).routes.find((x) => x.method === method && x.path === path);
  if (!r) throw new Error(`the test's own route was not found: ${method} ${path}`);
  const candidate: Candidate = {
    method,
    path,
    foundIn: "code",
    notInOpenApi: true,
    evidence: { file: r.file, line: r.line, rawPath: r.rawPath },
  };
  const out = routeCode(candidate, all);
  if (!out.ok) throw new Error(out.reason);
  return {
    text: out.files.map((f) => f.text).join("\n"),
    missing: out.notShown.map((n) => n.name),
    inputs: inputsRead(candidate, all).inputs.map((i) => `${i.name} ${i.need}`),
  };
}

describe("what is sent with a route", () => {
  const CHECKS = `function one() { ONE; } function two() { TWO; } function h() { HANDLER; } function o() { OTHER; }\n`;
  it.each([
    ["for the whole app", `app.use(one); app.get("/a/x", h);`],
    ["for a part of the addresses", `app.use("/a", one); app.get("/a/x", h);`],
    ["where the address has a part to fill in", `app.use("/:team", one); app.get("/a/x", h);`],
    ["for an address we cannot read", `app.use(/a.*/, one); app.get("/a/x", h);`],
    ["in the route itself", `app.get("/a/x", one, h);`],
    ["in a list in the route itself", `app.get("/a/x", [one], h);`],
    ["with .all", `app.all("/a/*rest", one); app.get("/a/x", h);`],
    ["with .all in the chain", `app.route("/a/x").all(one).get(h);`],
    ["with the router", `const r = Router(); app.use("/a", one, r); r.get("/x", h);`],
    ["in the router", `const r = Router(); app.use("/a", r); r.use(one); r.get("/x", h);`],
    ["in a function that may run first", `setup(); app.get("/a/x", h); function setup() { app.use(one); }`],
    ["in the same address, before it", `app.get("/a/x", one); app.get("/a/x", h);`],
    [
      "before a function that is given the app",
      `app.use(one); add(app); function add(a) { a.get("/a/x", h); }`,
    ],
  ])("a check %s", (_, code) => {
    const { text } = pick({ "app.js": APP + CHECKS + code }, "GET", "/a/x");
    expect(text).toMatch(/ONE;/);
    expect(text).toMatch(/HANDLER;/);
    expect(text).not.toMatch(/TWO;|OTHER;/);
  });

  it.each([
    ["for another address", `app.use("/b", two); app.get("/a/x", h);`],
    ["that comes after it", `app.get("/a/x", h); app.use(two);`],
    [
      "in another router",
      `const r = Router(), s = Router(); app.use("/a", r); app.use("/a", s); s.use(two); r.get("/x", h);`,
    ],
    ["for another method in the chain", `app.route("/a/x").post(two).get(h).put(o);`],
    ["for another part to fill in", `app.param("id", two); app.get("/a/x", h);`],
    ["in another route", `app.get("/a/x", h); app.get("/a/y", two, o);`],
  ])("not a check %s", (_, code) => {
    const { text } = pick({ "app.js": APP + CHECKS + code }, "GET", "/a/x");
    expect(text).toMatch(/HANDLER;/);
    expect(text).not.toMatch(/TWO;|OTHER;/);
  });

  it("the check for a part of the address, when the route has that part", () => {
    const code = `${APP}${CHECKS}app.param("id", one); app.get("/a/:id", h);`;
    expect(pick({ "app.js": code }, "GET", "/a/{id}").text).toMatch(/ONE;/);
  });

  it("the handler in a controller, and not the others in it", () => {
    const files = {
      "app.ts": `${APP}import { C } from "./c.js"; const c = new C(); app.post("/a", wrap(c.make)); function wrap(f) { WRAPPED; }`,
      "c.ts": `export class C { make(req, res) { const { title, note = "" } = req.body; if (!title) return res.end(); this.save(title, note); } save() { SAVED; } remove() { REMOVED; } }`,
    };
    const { text, inputs } = pick(files, "POST", "/a");
    expect(text).toMatch(/WRAPPED;/);
    expect(text).toMatch(/SAVED;/);
    expect(text).not.toMatch(/REMOVED;/);
    expect(inputs).toEqual(["title needed", "note optional"]);
  });

  it("a handler in the class the route is written in", () => {
    const code = `${APP}class R { router = Router(); constructor() { this.router.get("/x", this.list); this.router.get("/y", this.other); } list = () => { LISTED; }; other = () => { ANOTHER; }; }\napp.use(new R().router);`;
    const { text } = pick({ "app.ts": code }, "GET", "/x");
    expect(text).toMatch(/LISTED;/);
    expect(text).not.toMatch(/ANOTHER;/);
  });

  it("the lines that make up its address, without the other routers", () => {
    const { text } = pick(
      {
        "app.ts": `${APP}const r = Router();\napp.use("/a", r);\napp.use("/other", Router());\nr.get("/x", h);`,
      },
      "GET",
      "/a/x",
    );
    expect(text).toContain('app.use("/a", r)');
    expect(text).not.toContain("/other");
  });

  it("a check that does not fit is named, and one that cannot be followed too", () => {
    const long = `app.use((req, res, next) => { ${"check(); ".repeat(MAX_CODE / 9)} });`;
    const code = `${APP}import { auth } from "@/auth";\n${long}\napp.use(auth);\napp.get("/x", h);`;
    const { missing, text } = pick({ "app.ts": code }, "GET", "/x");
    expect(missing).toHaveLength(2);
    expect(missing).toContain("auth");
    expect(text).not.toContain("check()");
  });

  it("inputs taken out of the address are choices", () => {
    const code = `${APP}app.get("/x", (req, res) => { const { status, page = 1 } = req.query; res.json(find(status, page)); });`;
    expect(pick({ "app.ts": code }, "GET", "/x").inputs).toEqual(["status optional", "page optional"]);
  });
});

describe("together with an API description", () => {
  const describe_ = (paths: object, more: object = {}) =>
    readOpenApi("openapi.json", JSON.stringify({ paths, ...more })).operations;
  const route = (path: string) => ({ method: "GET", path, rawPath: path, file: "a.ts", line: 1 });
  const list = (...args: Parameters<typeof buildWorkList>) =>
    buildWorkList(...args).candidates.map((c) => `${c.path} ${c.foundIn}`);

  it("a part to fill in may have another name there", () => {
    expect(list(describe_({ "/a/{id}": { get: {} } }), [route("/a/{orderId}")])).toEqual(["/a/{id} both"]);
  });
  it("the start that `servers` adds is part of the address", () => {
    const servers = [{ url: "https://example.com/api/" }];
    expect(list(describe_({ "/a": { get: {} } }, { servers }), [])).toEqual(["/api/a openapi"]);
    expect(list(describe_({ "/a": { get: {} } }, { servers }), [route("/api/a")])).toEqual(["/api/a both"]);
    expect(list(describe_({ "/a": { get: {} } }, { basePath: "/v2" }), [])).toEqual(["/v2/a openapi"]);
    expect(list(describe_({ "/a": { get: {} } }, { servers: [{ url: "https://{x}/y" }] }), [])).toEqual([
      "/a openapi",
    ]);
  });
  it("but the code knows better when it has the address without it", () => {
    const servers = [{ url: "/api" }];
    expect(list(describe_({ "/a": { get: {} } }, { servers }), [route("/a")])).toEqual(["/a both"]);
  });
  it("with both addresses in the code, they stay two operations", () => {
    const servers = [{ url: "/api" }];
    const got = list(describe_({ "/a": { get: {} } }, { servers }), [route("/api/a"), route("/a")]);
    expect(got.sort()).toEqual(["/a code", "/api/a both"]);
  });
  it("its part of the description is still found then", () => {
    const text = JSON.stringify({
      servers: [{ url: "/api" }],
      paths: { "/a": { get: { summary: "LIST", parameters: [{ in: "query", name: "q", required: true }] } } },
    });
    const files = asFiles({ "openapi.json": text });
    const [c] = buildWorkList(readOpenApi("openapi.json", text).operations, []).candidates;
    const out = routeCode(c as Candidate, files);
    expect(out.ok && out.files[0]?.text).toContain("LIST");
    expect(inputsRead(c as Candidate, files).inputs).toMatchObject([{ name: "q", need: "needed" }]);
  });
});

describe("when nothing is understood", () => {
  const why = (files: Record<string, string>, openapiProblem?: string) => said(files, openapiProblem).reason;
  const said = (files: Record<string, string>, openapiProblem?: string) =>
    whyNoRoutes({ files: asFiles(files), notes: expressApp(asFiles(files)).notes, openapiProblem });
  const pkg = (...names: string[]) =>
    JSON.stringify({ dependencies: Object.fromEntries(names.map((n) => [n, "1"])) }, null, 1);
  it.each([
    ["the framework", { "package.json": pkg("hono") }, "Not supported yet – this looks like a Hono app."],
    [
      "Koa, also when Express is in it",
      { "package.json": pkg("express", "koa") },
      "this looks like a Koa app.",
    ],
    [
      "GraphQL, also in an app that is read",
      { "package.json": pkg("@nestjs/core", "@nestjs/graphql") },
      "this looks like a GraphQL app.",
    ],
    [
      "two of them",
      { "a/package.json": pkg("hono"), "b/package.json": pkg("koa") },
      "looks like a Koa and Hono app.",
    ],
    [
      "the language",
      { "main.py": "", "b.py": "", "x.js": "" },
      "Not supported yet – this looks like a Python app. Gatehouse reads TypeScript and JavaScript.",
    ],
    [
      "Express, and the first thing in the way",
      { "package.json": pkg("express"), "app.js": `${APP}app.get("/a*", h);` },
      "app.js line 3: This address is a pattern",
    ],
    [
      "Express without a route",
      { "package.json": pkg("express") },
      "No routes found. This code uses Express, but no route is in it.",
    ],
    [
      "that it knows nothing",
      { "package.json": "not json" },
      "No routes found. No web framework that Gatehouse knows",
    ],
    ["an, where it belongs", { "package.json": pkg("elysia") }, "looks like an Elysia app."],
  ])("says %s", (_, files, text) => {
    expect(why(files)).toContain(text);
    expect(why(files)).toContain("Nothing was sent to the AI");
    const unsupported = why(files).startsWith("Not supported yet");
    expect(said(files).status).toBe(unsupported ? "not_supported" : "no_routes");
    expect(why(files)).toContain("add a file named openapi.json");
  });
  it("does not ask for an openapi.json that is there", () => {
    const files = { "openapi.json": "{" };
    expect(why(files, "it could not be read")).toContain(
      "Your openapi.json did not help: it could not be read.",
    );
    expect(why({ "openapi.json": "{}" })).toContain("has no operations in it");
  });
  it("a package that is only used for development does not count", () => {
    const text = JSON.stringify({ dependencies: { express: "1" }, devDependencies: { next: "1" } });
    expect(unreadFrameworks(asFiles({ "package.json": text }))).toEqual([]);
  });
  it("names a framework that is not read beside the routes that are", () => {
    const files = asFiles({ "package.json": pkg("express", "hono") });
    expect(unreadFrameworks(files)).toMatchObject([
      { file: "package.json", line: 4, message: expect.stringContaining("Hono") },
    ]);
  });
});

describe("the sample apps, from the button to the answer", () => {
  let sql: ReturnType<typeof connect>;
  let apiSql: ReturnType<typeof makeSql>;
  beforeAll(async () => {
    await push();
    sql = connect();
    apiSql = makeSql();
  });
  beforeEach(async () => {
    await sql`delete from job where status = 'submitted'`;
    await seed();
    await agree(sql);
  });
  afterAll(async () => {
    await seed();
    await apiSql.end();
    await sql.end();
  });
  /** The samples must be committed: an analysis reads a commit. */
  async function analyse(folder: string) {
    await sql`update project set source_subpath = ${`fixtures/samples/${folder}`} where slug = 'helpdesk'`;
    const { model, prompts } = recordedModel([{ object: RECORDED["GET /tickets"] as object }]);
    const started = await startAnalysis(apiSql, "helpdesk", "sara");
    if (!started.ok) throw new Error(started.reason);
    await workOnce(sql, "w", {
      repoPath: join(import.meta.dirname, "../../.."),
      model,
      provider: "ollama",
      limits: { maxSeconds: 60, maxCostUsd: 2 },
    });
    const [analysis] = (await listAnalyses(apiSql, "helpdesk")) ?? [];
    return { analysis, sent: prompts.map((p) => p.text) };
  }

  it("Express: all seven operations, and the loop is reported", async () => {
    const got = await readSource(join(SAMPLES, "express-shop"), "x");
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
    expect(got.notes).toMatchObject([{ file: "src/app.ts", line: 11 }]);
    for (const c of got.workList.candidates) {
      const out = routeCode(c, got.files);
      const text = out.ok ? out.files.map((f) => f.text).join("\n") : "";
      expect(text.includes("Refuses a request without a valid customer pass")).toBe(
        c.path !== "/api/products",
      );
      expect(out.ok && out.notShown).toEqual([]);
    }
  });

  it("Express: each operation is asked about, and the note reaches the website", async () => {
    const { analysis, sent } = await analyse("express-shop");
    expect(analysis?.proposals).toHaveLength(7);
    expect(sent.some((t) => t.includes("POST /api/orders/cancel") && t.includes("order.customer !=="))).toBe(
      true,
    );
    expect(analysis?.notRead).toMatchObject([{ file: "src/app.ts", line: 11 }]);
    expect(analysis?.found).toHaveLength(7);
    expect(analysis?.found?.[1]).toEqual({
      method: "GET",
      path: "/api/orders",
      file: "src/routes/orders.ts",
      line: 6,
      describedIn: null,
    });
  });

  it("NestJS: each operation is asked about, with the check that is in another file", async () => {
    const { analysis, sent } = await analyse("nest-shop");
    expect(analysis?.found?.map((f) => `${f.method} ${f.path}`)).toEqual([
      "GET /api/customers/{customerId}/orders",
      "GET /api/orders",
      "GET /api/orders/{orderId}",
      "GET /api/orders/{orderId}/delivery",
      "GET /api/products",
      "POST /api/orders",
      "POST /api/orders/cancel",
    ]);
    expect(analysis?.proposals).toHaveLength(7);
    const about = (route: string) => sent.find((t) => t.includes(route)) ?? "";
    expect(about("GET /api/orders/{orderId}/delivery")).toContain("order.customer !== customer");
    for (const text of sent) {
      expect(text.includes("class CustomerGuard")).toBe(!text.includes("GET /api/products"));
      expect(text).not.toContain("not-shown");
    }
    expect(analysis?.notRead).toMatchObject([{ file: "src/products/products.controller.ts", line: 11 }]);
  });

  it("Next.js: each operation is asked about, each method without the code of the others", async () => {
    const { analysis, sent } = await analyse("next-shop");
    expect(analysis?.found?.map((f) => `${f.method} ${f.path}`)).toEqual([
      "GET /api/customers/{customerId}/orders",
      "GET /api/orders",
      "GET /api/orders/{orderId}",
      "GET /api/orders/{orderId}/delivery",
      "GET /api/products",
      "POST /api/orders",
      "POST /api/orders/cancel",
    ]);
    expect(analysis?.proposals).toHaveLength(7);
    const about = (route: string) => sent.find((t) => t.includes(route)) ?? "";
    // What the AI is told to ask for, and the check that stands in front of every address but one.
    expect(about("POST /api/orders/cancel")).toContain(
      "orderId (app/api/orders/cancel/route.ts line 4), required",
    );
    expect(about("POST /api/orders/cancel")).toContain("o.customer === customer");
    for (const text of sent) expect(text.includes("status: 401")).toBe(!text.includes("GET /api/products"));
    expect(about("GET /api/orders\n")).not.toContain("req.body");
    expect(analysis?.notRead).toMatchObject([{ file: "app/api/pictures/[...path]/route.ts", line: 1 }]);
  });

  it("Koa: nothing is sent, and the reason is on the analysis", async () => {
    const { analysis, sent } = await analyse("koa-shop");
    expect(sent).toEqual([]);
    expect(analysis).toMatchObject({ status: "not_supported", proposals: [], modelId: null, found: [] });
    expect(analysis?.failureReason).toContain("Not supported yet – this looks like a Koa app.");
    // Kept with it too, so that it is also said when an openapi.json gives some of the routes.
    expect(analysis?.notRead).toMatchObject([{ message: expect.stringContaining("Koa") }]);
  });
});
