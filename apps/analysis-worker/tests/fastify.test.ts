/**
 * Slice 15: the routes of a Fastify app, also when they are split over plugins and files.
 *
 * What these tests prove:
 *   - an address is put together as Fastify does it, prefixes and slashes included
 *   - every hook that runs for a route is sent with it, also one from another file, and a check that
 *     is kept on the app is followed or named; hooks of other plugins and other routes' code are not
 *   - what a route's schema asks for is known to be needed
 *   - what cannot be followed is reported, and no address is ever made up for it
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { address, fastifyApp } from "../src/fastify.js";
import { unreadFrameworks, whyNoRoutes } from "../src/frameworks.js";
import { inputsRead } from "../src/inputs-read.js";
import { codeHash, MAX_CODE, routeCode } from "../src/route-code.js";
import type { Candidate } from "../src/work-list.js";

const asFiles = (files: Record<string, string>): EvidenceFile[] =>
  Object.entries(files).map(([path, text]) => ({
    path,
    text,
    bytes: text.length,
    scan: "clean",
    untrusted: true,
  }));
type Files = Record<string, string> | string;
const filesOf = (files: Files) => asFiles(typeof files === "string" ? { "app.js": files } : files);
/** The routes as "GET /x", and the lines that are reported instead. */
function read(files: Files) {
  const app = fastifyApp(filesOf(files));
  return {
    routes: app.routes.map((r) => `${r.method} ${r.path}`),
    notes: app.notes.map((n) => `${n.file}:${n.line}`),
  };
}
function codeOf(files: Files, path: string, method = "GET") {
  const all = filesOf(files);
  const evidence = fastifyApp(all).routes.find((r) => r.path === path && r.method === method);
  if (!evidence) throw new Error(`no ${method} ${path}`);
  const candidate = { method, path, foundIn: "code", notInOpenApi: true, evidence } as Candidate;
  const code = routeCode(candidate, all);
  if (!code.ok) throw new Error(code.reason);
  return {
    sent: code.files.map((f) => `${f.path}\n${f.text}`).join("\n"),
    notShown: code.notShown.map((n) => n.name),
    inputs: inputsRead(candidate, all),
  };
}
const APP = `import Fastify from "fastify";\nconst app = Fastify();\n`;
const only = (...routes: string[]) => ({ routes, notes: [] });

describe("an address", () => {
  it.each([
    ["", "/a", "/a"],
    ["", "/", "/"],
    ["", "", "/"],
    ["/v1", "/a", "/v1/a"],
    ["/v1", "/", "/v1"],
    ["/v1", "", "/v1"],
    ["/v1/", "/a", "/v1/a"],
    ["", "/a/", "/a/"], // another address than /a, unlike in Express
    ["/shops/:shopId", "/orders/:id", "/shops/{shopId}/orders/{id}"],
    ["", "/a/:id(^\\d+$)", "/a/{id}"],
    ["", "/near/:lat-:lng", "/near/{lat}-{lng}"],
    ["", "/a/*", undefined],
    ["", "/a/:id?", undefined],
    ["", "/a::b", undefined],
    ["/v1", "a", undefined],
  ])("%s + %s is %s", (prefix, url, is) => {
    expect(address(prefix, url)).toBe(is);
  });
  it("keeps the slash where the route says so", () => {
    const code = `${APP}app.register(async (a) => { a.get("/", { prefixTrailingSlash: "slash" }, h); }, { prefix: "/v1" });`;
    expect(read(code)).toEqual(only("GET /v1/"));
  });
});

describe("how an app is made", () => {
  it.each([
    ["import", `import Fastify from "fastify"; const app = Fastify({ logger: true });`],
    ["import by name", `import { fastify as f } from "fastify"; const app = f();`],
    ["the whole module", `import * as F from "fastify"; const app = F.fastify();`],
    ["require", `const Fastify = require("fastify"); const app = Fastify();`],
    ["require, at once", `const app = require("fastify")({ logger: true });`],
    ["require, a part", `const { fastify } = require("fastify"); const app = fastify();`],
    ["with a type provider", `import F from "fastify"; const app = F().withTypeProvider();`],
    [
      "by a function",
      `import F from "fastify"; function build() { const a = F(); return a; } const app = build();`,
    ],
  ])("%s", (_name, code) => {
    expect(read(`${code}\napp.get("/a", h);`)).toEqual(only("GET /a"));
  });
  it("in another file, and handed to functions there", () => {
    const got = read({
      "app.ts": `import F from "fastify"; import { orders } from "./orders.js"; export const app = F(); orders(app); setup({ app });
function setup({ app: a }) { a.get("/b", h); }`,
      "orders.ts": `export function orders(f) { f.get("/a", h); }`,
      "more.ts": `import { app } from "./app.js"; app.delete("/c", h);`,
    });
    expect(got.routes.sort()).toEqual(["DELETE /c", "GET /a", "GET /b"]);
    expect(got.notes).toEqual([]);
  });
  it("something else with a get is no route", () => {
    expect(read(`${APP}const cache = new Map(); cache.get("/a", h); app.get("/b", h);`)).toEqual(
      only("GET /b"),
    );
  });
});

describe("a route", () => {
  it("each method, and one after the other", () => {
    expect(
      read(
        `${APP}app.get("/a", h).post("/a", {}, h); app.put("/a", h); app.patch("/a", h); app.delete("/a", h); app.head("/a", h);`,
      ),
    ).toEqual(only("GET /a", "POST /a", "PUT /a", "PATCH /a", "DELETE /a"));
  });
  it.each([
    ["url", `app.route({ method: "GET", url: "/a", handler: h });`],
    ["path", `app.route({ method: "get", path: "/a", handler: h });`],
    ["written elsewhere", `const r = { method: "GET", url: "/a", handler: h }; app.route(r);`],
    ["its parts by name", `const method = "GET", url = "/a"; app.route({ method, url, handler: h });`],
    ["more in it", `app.route({ ...common, method: "GET", url: "/a" });`],
  ])("as an object: %s", (_name, code) => {
    expect(read(APP + code)).toEqual(only("GET /a"));
  });
  it("as an object with several methods", () => {
    expect(read(`${APP}app.route({ method: ["GET", "POST", "HEAD"], url: "/a", handler: h });`)).toEqual(
      only("GET /a", "POST /a"),
    );
  });
  it("from a list that is written out, each with its own code", () => {
    const files = {
      "app.js": `${APP}import { routes } from "./routes.js";\nroutes.forEach((r) => app.route(r));`,
      "routes.js": `export const routes = [
  { method: "GET", url: "/a", handler: () => "ONE" },
  { method: "POST", url: "/b", handler: () => "TWO" },
];`,
    };
    expect(read(files)).toEqual(only("GET /a", "POST /b"));
    const { sent } = codeOf(files, "/a");
    expect(sent).toContain("ONE");
    expect(sent).not.toContain("TWO");
    expect(fastifyApp(filesOf(files)).routes[1]).toMatchObject({ file: "routes.js", line: 3 });
  });
  it.each([
    ["a pattern", `app.get("/a/*", h);`],
    ["an address that is worked out", `app.get(process.env.P, h);`],
    ["a method that is worked out", `app[m]("/a", h);`],
    ["every method", `app.all("/a", h);`],
    ["an object that is worked out", `app.route(make());`],
    ["a list that is not written out", `for (const r of load()) app.route(r);`],
    ["a method in an object that is worked out", `app.route({ method: m(), url: "/a", handler: h });`],
    ["an address that may be in the rest of it", `app.route({ ...rest, method: "GET" });`],
    ["one for a version of the app", `app.get("/a", { constraints: { version: "2.0.0" } }, h);`],
  ])("%s: reported, and no address is made up", (_name, code) => {
    expect(read(APP + code)).toEqual({ routes: [], notes: ["app.js:3"] });
  });
});

describe("a plugin", () => {
  const PLUGIN = `async function orders(f, o) { f.get("/a", h); }\n`;
  it.each([
    ["with a prefix", `app.register(orders, { prefix: "/v1" });`, "GET /v1/a"],
    ["with a prefix without its slash", `app.register(orders, { prefix: "v1" });`, "GET /v1/a"],
    ["without options", "app.register(orders);", "GET /a"],
    ["with other options", "app.register(orders, { db });", "GET /a"],
    ["with options from elsewhere", `const o = { prefix: "/v1" }; app.register(orders, o);`, "GET /v1/a"],
    ["with a prefix after the rest", `app.register(orders, { ...o, prefix: "/v1" });`, "GET /v1/a"],
    [
      "in a plugin",
      `app.register(async (x) => { x.register(orders, { prefix: "/b" }); }, { prefix: "/v1" });`,
      "GET /v1/b/a",
    ],
    [
      "from a function",
      `const make = (db) => orders; app.register(make(db), { prefix: "/v1" });`,
      "GET /v1/a",
    ],
    [
      "in a loop",
      `[{ p: orders, at: "/v1" }].forEach((x) => app.register(x.p, { prefix: x.at }));`,
      "GET /v1/a",
    ],
    [
      "in a plugin, each with its slash",
      `app.register(async (x) => { x.register(orders, { prefix: "/b/" }); }, { prefix: "/v1/" });`,
      "GET /v1/b/a",
    ],
    ["awaited", `await app.register(orders, { prefix: "/v1" });`, "GET /v1/a"],
  ])("%s", (_name, code, route) => {
    expect(read(APP + PLUGIN + code)).toEqual(only(route));
  });
  it("registered twice is two addresses, each with its own checks", () => {
    const code = `${APP}${PLUGIN}app.register(orders, { prefix: "/open" });
app.register(async (x) => { x.addHook("onRequest", check); x.register(orders, { prefix: "/closed" }); });`;
    expect(read(code)).toEqual(only("GET /open/a", "GET /closed/a"));
    expect(codeOf(code, "/open/a").sent).not.toContain("check");
    expect(codeOf(code, "/closed/a").sent).toContain(`x.addHook("onRequest", check)`);
  });
  it.each([
    ["import", `import orders from "./o.js"; app.register(orders, { prefix: "/v1" });`],
    ["import()", `app.register(import("./o.js"), { prefix: "/v1" });`],
    ["require", `app.register(require("./o"), { prefix: "/v1" });`],
    ["import *", `import * as orders from "./o.js"; app.register(orders, { prefix: "/v1" });`],
  ])("from another file: %s", (_name, code) => {
    for (const o of [
      `export default async function (f) { f.get("/a", h); }`,
      `const o = async (f) => { f.get("/a", h); };\nexport default o;`,
      `module.exports = async (f) => { f.get("/a", h); };`,
    ]) {
      expect(read({ "app.js": APP + code, "o.js": o })).toEqual(only("GET /v1/a"));
    }
  });
  it.each([
    ["fastify-plugin", `import fp from "fastify-plugin";\nconst p = fp(orders, { name: "x" });`],
    ["what fastify-plugin does", `orders[Symbol.for("skip-override")] = true;\nconst p = orders;`],
  ])("with %s there is no wall, and Fastify ignores the prefix", (_name, code) => {
    const all = `${APP}${PLUGIN}${code}\napp.register(p, { prefix: "/v1" });`;
    expect(read(all)).toEqual(only("GET /a"));
  });
  it.each([
    ["a prefix that is worked out", "app.register(orders, { prefix: process.env.P });"],
    ["options that may have a prefix", "app.register(orders, options());"],
    ["a rest that may have a prefix", `app.register(orders, { prefix: "/v1", ...rest() });`],
    ["a prefix that is a pattern", `app.register(orders, { prefix: "/*" });`],
    [
      "one known by its type only",
      `const x = (q: FastifyInstance) => q.route({ method: "GET", url: "/x", handler: h });`,
    ],
    ["a plugin that is never registered", `const x = (q) => q.get("/x", () => 1);`],
    ["one from the program's own list", "for (const p of load()) app.register(p);"],
    ["one that is not there", `import p from "./gone.js"; app.register(p);`],
    ["a folder", `import auto from "@fastify/autoload"; app.register(auto, { dir: "routes" });`],
  ])("%s: reported, and no address is made up", (_name, code) => {
    const got = read(APP + PLUGIN + code);
    expect(got.routes).toEqual([]);
    expect(got.notes.length).toBeGreaterThan(0);
  });
  it("a file that only a folder loader would find is reported at its route", () => {
    const got = read({
      "app.js": `${APP}app.get("/b", h);`,
      "routes/a.js": `module.exports = async function (fastify) {\n  fastify.get("/a", h);\n};`,
    });
    expect(got).toEqual({ routes: ["GET /b"], notes: ["routes/a.js:2"] });
  });
  it("a question to another program is not a route", () => {
    const code = `const load = (client) => client.get("/x", { retry: 1 }); app.get("/a", h);`;
    expect(read(APP + code)).toEqual(only("GET /a"));
  });
  it("from a package is no cause for a note", () => {
    const code = `import cors from "@fastify/cors"; app.register(cors, { origin: true }); app.register(require("@fastify/helmet")); app.get("/a", h);`;
    expect(read(APP + code)).toEqual(only("GET /a"));
  });
  it("that registers itself does not hang us", () => {
    expect(
      read(`${APP}async function p(f) { f.get("/a", h); f.register(p); } app.register(p);`).routes,
    ).toEqual(["GET /a"]);
  });
});

describe("a folder of plugins", () => {
  const get = (url = "/", more = "") =>
    `export default async function p(f, opts) { f.get("${url}", h); }\n${more}`;
  const load = (options: string, files: Record<string, string>, dir = `join(__dirname, "routes")`) =>
    read({
      "src/app.js": `import auto from "@fastify/autoload";\n${APP}app.register(auto, { dir: ${dir}, ${options} });`,
      ...files,
    });
  const TREE = {
    "src/routes/home.js": get(),
    "src/routes/types.d.ts": get("/no"),
    "src/routes/orders/list.js": get("/list"),
    "src/routes/orders/_id/index.js": get("/x"),
    "src/routes/orders/_id/helper.js": get("/no"),
    "src/other/a.js": "export const x = 1;",
  };
  it("the folders are the address, and an index file stands for its folder", () => {
    const got = load("", TREE);
    expect(got.routes.sort()).toEqual(["GET /", "GET /orders/_id/x", "GET /orders/list"]);
    expect(got.notes).toEqual([]);
  });
  it.each([
    ["a prefix for all", `options: { prefix: "/api/" }`, ["/api", "/api/orders/_id/x", "/api/orders/list"]],
    ["a part to fill in", "routeParams: true", ["/", "/orders/{id}/x", "/orders/list"]],
    ["without the names", "dirNameRoutePrefix: false", ["/", "/list", "/x"]],
    ["not deeper than", "maxDepth: 1", ["/", "/orders/list"]],
    ["without its tests", "ignorePattern: /.*(test|spec)\\.(js|ts)/", ["/", "/orders/_id/x", "/orders/list"]],
  ])("%s", (_name, options, paths) => {
    const got = load(options, TREE);
    expect(got.routes.sort()).toEqual(paths.map((p) => `GET ${p}`).sort());
    expect(got.notes).toEqual([]);
  });
  it.each([
    `path.resolve(__dirname, "routes")`,
    `join(import.meta.dirname, "./routes/")`,
    `join(dirname(fileURLToPath(import.meta.url)), "routes")`,
    `fileURLToPath(new URL("routes", import.meta.url))`,
    `new URL("./routes", import.meta.url).pathname`,
    `join(import.meta.url, "routes")`,
    "`${__dirname}/routes`",
    `__dirname + "/routes"`,
    `join(here, "routes"), forceESM: true`,
  ])("found as %s", (dir) => {
    const files = { "src/routes/a.js": get("/a"), "src/app.js": "" };
    files["src/app.js"] = `import auto from "@fastify/autoload"; import { dirname } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));\n${APP}app.register(auto, { dir: ${dir} });`;
    expect(read(files)).toEqual(only("GET /a"));
  });
  it.each([
    ["its own prefix", get("/x", `export const autoPrefix = "/own";`), "", "/own/x"],
    ["on the plugin", get("/x", `p.autoPrefix = "/own";`), "", "/own/x"],
    [
      "with the folder's",
      get("/x", `export const autoPrefix = "own";`),
      "appendAutoPrefix: true",
      "/a/own/x",
    ],
    [
      "instead of all",
      get("/x", `export const prefixOverride = "/own";`),
      `options: { prefix: "/api" }`,
      "/own/x",
    ],
    ["in its options", get("/x", `export const autoConfig = { prefix: "/own" };`), "", "/own/a/x"],
    ["switched off", get("/x", "export const autoload = false;"), "", undefined],
    ["a route as an object", `export default { method: "GET", url: "/x", handler: h };`, "", "/a/x"],
  ])("a file with %s", (_name, text, options, path) => {
    expect(load(options, { "src/routes/a/b.js": text })).toEqual(path ? only(`GET ${path}`) : only());
  });
  it("the same options handed on bring the same prefix", () => {
    const inner = `import auto from "@fastify/autoload";
export default async function (f, opts) { f.register(auto, { dir: join(__dirname, "routes"), options: { ...opts } }); }`;
    const outer = (o: string) => `${APP}import p from "./p.js"; app.register(p${o});`;
    const all = (o: string) => read({ "a.js": outer(o), "p.js": inner, "routes/r.js": get("/x") });
    expect(all("")).toEqual(only("GET /x"));
    expect(all(`, { prefix: "/v1" }`)).toEqual(only("GET /v1/v1/x")); // as Fastify does it
    expect(all(`); app.register(p, { prefix: "/v2" }`).routes).toEqual([]);
  });
  it("the hooks of a folder run for that folder, and below it when they are said to", () => {
    const hook = (text: string) =>
      `export default async function (f) { f.addHook("onRequest", async () => "${text}"); }`;
    const files = (o: string) => ({
      "app.js": `import auto from "@fastify/autoload";\n${APP}app.register(auto, { dir: join(__dirname, "r"), ${o} });`,
      "r/home.js": get(),
      "r/in/autohooks.js": hook("CHECK"),
      "r/in/a.js": get("/a"),
      "r/in/deep/b.js": get("/b"),
      "r/in/own/autohooks.js": hook("OTHER"),
      "r/in/own/c.js": get("/c"),
    });
    const checks = (o: string) =>
      ["/", "/in/a", "/in/deep/b", "/in/own/c"].map((p) =>
        codeOf(files(o), p)
          .sent.match(/CHECK|OTHER/g)
          ?.join(),
      );
    expect(checks("autoHooks: true, cascadeHooks: true")).toEqual([
      undefined,
      "CHECK",
      "CHECK",
      "CHECK,OTHER",
    ]);
    expect(checks("autoHooks: true")).toEqual([undefined, "CHECK", undefined, "OTHER"]);
    expect(checks("autoHooks: true, cascadeHooks: true, overwriteHooks: true")[3]).toBe("OTHER");
    expect(checks("")).toEqual([undefined, undefined, undefined, undefined]);
  });
  it.each([
    ["a filter", "ignoreFilter: skip"],
    ["a pattern", "ignorePattern: /secret/"],
    ["names that are worked out", "dirNameRoutePrefix: (a, b) => b"],
    ["everything given at once", "...options"],
  ])("%s: reported, and no address is made up", (_name, options) => {
    const got = load(options, { "src/routes/a.js": get("/a") });
    expect(got.routes).toEqual([]);
    expect(got.notes).toContain("src/app.js:4");
  });
  it("a folder that is not in the code, and one that is worked out", () => {
    expect(load("", {}).notes).toEqual(["src/app.js:4"]);
    expect(load("", { "src/routes/a.js": get("/a") }, "process.env.DIR").notes).toContain("src/app.js:4");
  });
  it("a file that we cannot follow is reported, and one that gives a package is not", () => {
    const got = load("", {
      "src/routes/a.js": "export default make();",
      "src/routes/b.js": `import cors from "@fastify/cors"; import fp from "fastify-plugin"; export default fp(cors);`,
      "src/routes/c.js": "export const notAPlugin = 1;",
    });
    expect(got).toEqual({ routes: [], notes: ["src/routes/a.js:1"] });
  });
});

describe("an app that is started with `fastify start`", () => {
  const plugin = `module.exports = async function (x, opts) { x.get("/a", h); };`;
  const start = (command: string) =>
    JSON.stringify({ dependencies: { fastify: "5" }, scripts: { dev: command } });
  it.each([
    ["app.js", "fastify start -w -l info -P app.js", "app.js", "/a"],
    ["what is built", "tsc && fastify start -l info dist/app.js", "src/app.ts", "/a"],
    ["with a prefix", "fastify start --prefix /v1 app.js", "app.js", "/v1/a"],
  ])("%s", (_name, command, file, path) => {
    const more = `import x from "fastify-plugin";\n${plugin}`;
    expect(read({ "package.json": start(command), [file]: more })).toEqual(only(`GET ${path}`));
  });
  it("another command starts nothing", () => {
    const got = read({
      "package.json": start("node app.js"),
      "app.js": `import x from "fastify-plugin";\n${plugin.replaceAll("x.", "fastify.").replace("(x", "(fastify")}`,
    });
    expect(got).toEqual({ routes: [], notes: ["app.js:2"] });
  });
});

describe("what runs before a route", () => {
  const has = (files: Files, path = "/a") => codeOf(files, path).sent;
  it("a hook of the app, wherever it is written", () => {
    const code = `${APP}app.register(async (f) => { f.get("/a", h); });\napp.addHook("onRequest", check);\nfunction check() { return "CHECK"; }`;
    expect(has(code)).toContain("CHECK");
  });
  it("not a hook of a plugin beside it", () => {
    const code = `${APP}app.register(async (f) => { f.addHook("onRequest", check); });\napp.get("/a", h);\nfunction check() { return "CHECK"; }`;
    expect(has(code)).not.toContain("CHECK");
  });
  it("but it is when fastify-plugin took the wall away", () => {
    const files = {
      "app.js": `${APP}import p from "./p.js"; app.register(p); app.register(async (f) => { f.get("/a", h); });`,
      "p.js": `import fp from "fastify-plugin";\nexport default fp(async (f) => { f.addHook("preHandler", async () => "CHECK"); });`,
    };
    expect(has(files)).toContain("CHECK");
  });
  it("also from a function that is given the app", () => {
    expect(
      has(
        `${APP}function setup(f) { f.addHook("onRequest", async () => "CHECK"); }\nsetup(app); app.get("/a", h);`,
      ),
    ).toContain("CHECK");
  });
  it("a hook that runs after the answer is not one", () => {
    expect(has(`${APP}app.addHook("onSend", async () => "LATE"); app.get("/a", h);`)).not.toContain("LATE");
  });
  it("a hook whose name is worked out counts", () => {
    expect(has(`${APP}app.addHook(name(), async () => "MAYBE"); app.get("/a", h);`)).toContain("MAYBE");
  });
  it("a check that is kept on the app, and what that uses", () => {
    const code = `${APP}app.decorate("signedIn", async (r) => { await app.verify(r); });
app.decorate("verify", async (r) => helper(r));
app.decorate("other", () => "OTHER");
function helper() { return "HELPER"; }
app.get("/a", { onRequest: [app.signedIn] }, h);`;
    const { sent, notShown } = codeOf(code, "/a");
    expect(sent).toContain("HELPER");
    expect(sent).not.toContain("OTHER");
    expect(notShown).toEqual([]);
  });
  it.each([
    ["on the route", `app.get("/a", { preHandler: [app.signedIn] }, h);`],
    ["in a hook", `app.addHook("onRequest", app.signedIn); app.get("/a", h);`],
    [
      "called in a hook",
      `app.addHook("onRequest", async (r) => { await app.signedIn(r); }); app.get("/a", h);`,
    ],
    [
      "taken from the app first",
      `const { signedIn } = app; app.addHook("onRequest", signedIn); app.get("/a", h);`,
    ],
    ["given to @fastify/auth", `app.get("/a", { preHandler: app.auth([app.signedIn]) }, h);`],
    [
      "on a route that is an object",
      `app.route({ method: "GET", url: "/a", onRequest: app.signedIn, handler: h });`,
    ],
  ])("such a check that we cannot find is named: %s", (_name, code) => {
    expect(codeOf(APP + code, "/a").notShown).toEqual(["app.signedIn"]);
  });
  it("the other routes of an inline plugin are left out", () => {
    const code = `${APP}app.register(async (f) => {\n  f.get("/a", () => "ONE");\n  f.get("/b", () => "TWO");\n}, { prefix: "/v1" });`;
    const { sent } = codeOf(code, "/v1/a");
    expect(sent).toContain("ONE");
    expect(sent).toContain(`{ prefix: "/v1" }`);
    expect(sent).not.toContain("TWO");
  });
});

describe("the inputs in a schema", () => {
  const inputs = (schema: string, handler = "async (request) => save(request.body)") => {
    const { inputs, unclear } = codeOf(
      `${APP}app.post("/a", { schema: ${schema} }, ${handler});`,
      "/a",
      "POST",
    ).inputs;
    return {
      inputs: Object.fromEntries(inputs.map((i) => [i.name, i.need])),
      unclear: unclear !== undefined,
    };
  };
  const both = { inputs: { orderId: "needed", why: "optional" }, unclear: false };
  it.each([
    ["JSON", `{ body: { type: "object", required: ["orderId"], properties: { orderId: {}, why: {} } } }`],
    ["Zod", `{ body: z.object({ orderId: z.number(), why: z.string().optional() }) }`],
    ["TypeBox", `{ body: Type.Object({ orderId: Type.Number(), why: Type.Optional(Type.String()) }) }`],
    [
      "a query",
      `{ body: { properties: {} }, querystring: { required: ["orderId"], properties: { orderId: {}, why: {} } } }`,
    ],
  ])("%s", (_name, schema) => {
    expect(inputs(schema)).toEqual(both);
  });
  it.each([
    ["a schema kept elsewhere", `{ body: { $ref: "order#" } }`],
    ["one that is worked out", "make()"],
    ["one put together", `{ body: { properties: { a: {} }, allOf: [{ required: ["b"] }] } }`],
  ])("%s is unclear, and said", (_name, schema) => {
    expect(inputs(schema, "async () => 1").unclear).toBe(true);
  });
  it("what the code itself does with an input still counts", () => {
    const code = "async (request) => { if (!request.body.why) return bad(); }";
    const schema = `{ body: { properties: { why: {} } } }`;
    expect(inputs(schema, code)).toEqual({ inputs: { why: "needed" }, unclear: false });
  });
  it("without a schema for the body, data that is handed on whole is still unclear", () => {
    expect(inputs(`{ querystring: { properties: {} } }`).unclear).toBe(true);
  });
});

describe("the sample Fastify shop", () => {
  const SAMPLE = join(import.meta.dirname, "../../../fixtures/samples/fastify-shop");
  it("all seven operations, each with its check, and the folder is reported", async () => {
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
    expect(got.notes).toMatchObject([{ file: "src/app.ts", line: 21 }]);
    for (const c of got.workList.candidates) {
      const out = routeCode(c, got.files);
      const text = out.ok ? out.files.map((f) => f.text).join("\n") : "";
      expect(text.includes("Refuses a request without a valid customer pass")).toBe(
        c.path !== "/api/products",
      );
      expect(out.ok && out.notShown).toEqual([]);
    }
    const cancel = got.workList.candidates.find((c) => c.path.endsWith("cancel")) as Candidate;
    expect(inputsRead(cancel, got.files)).toMatchObject({ inputs: [{ name: "orderId", need: "needed" }] });
  });
});

describe("what is said about Fastify itself", () => {
  const files = (code: string) =>
    asFiles({ "package.json": JSON.stringify({ dependencies: { fastify: "5" } }), "app.js": APP + code });
  it("it is no longer a framework that cannot be read", () => {
    expect(unreadFrameworks(files(""))).toEqual([]);
  });
  it("without a route that could be read, the first thing in the way is named", () => {
    const f = files(`app.get("/a*", h);`);
    expect(whyNoRoutes({ files: f, notes: fastifyApp(f).notes })).toMatchObject({
      status: "no_routes",
      reason: expect.stringContaining(
        "This code uses Fastify, but its routes could not be followed. app.js line 3",
      ),
    });
  });
});

describe("whether a route's code is the same as before", () => {
  const ROUTE = `app.get("/a", (request) => find(request.query.q));\n`;
  const HELPER = `function find(q) { return rows.filter((r) => r.q === q); }\nconst rows = [];\n`;
  const hash = (code: string, more: Record<string, string> = {}) => {
    const all = asFiles({ "app.js": code, ...more });
    const evidence = fastifyApp(all).routes.find((r) => r.path === "/a");
    return codeHash({ method: "GET", path: "/a", foundIn: "code", evidence } as unknown as Candidate, all);
  };
  const was = hash(APP + ROUTE + HELPER);
  it("it is when only other code changed, also above it", () => {
    expect(was).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(`${APP}\napp.get("/b", h);\n${ROUTE}\n\n${HELPER}`)).toBe(was);
  });
  it("it is not when the route, a helper or a check in front of it changed", () => {
    expect(hash(APP + ROUTE.replace("query.q", "query.p") + HELPER)).not.toBe(was);
    expect(hash(APP + ROUTE + HELPER.replace("===", "=="))).not.toBe(was);
    expect(hash(`${APP}app.addHook("onRequest", check);\n${ROUTE}${HELPER}`)).not.toBe(was);
  });
  it("a helper that is too long to be sent counts too", () => {
    const long = (end: string) => `function find(q) { return [${"1, ".repeat(MAX_CODE / 3)} ${end}]; }\n`;
    const [a, b] = [hash(APP + ROUTE + long("1")), hash(APP + ROUTE + long("2"))];
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
  it("nobody can say it when a part could not be followed", () => {
    expect(hash(`import { find } from "@/find";\n${APP}${ROUTE}`)).toBeNull();
    expect(hash(`import { find } from "@/find";\n${APP}app.get("/a", () => 1);`)).not.toBeNull();
  });
});
