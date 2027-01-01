/**
 * Slice 16: the routes of a NestJS app, that are put together from modules and decorators.
 *
 * What these tests prove:
 *   - an address is put together as Nest does it: the shared start, the version, the module, the class
 *   - only what the app that is started names in its modules counts, and what cannot be followed is said
 *   - every guard, pipe, interceptor and middleware that runs for a route is sent with it, wherever it is
 *     switched on, and those of other routes are not
 *   - what Nest puts in the place of a name is followed to the class that does the work, or is named
 *   - what a route asks for is read from the types and the pipes that check them
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { unreadFrameworks, whyNoRoutes } from "../src/frameworks.js";
import { inputsRead } from "../src/inputs-read.js";
import { nestApp } from "../src/nest.js";
import { asPattern, type Listed, mayRunFor, nestAddress } from "../src/nest-address.js";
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
const filesOf = (files: Files) => asFiles(typeof files === "string" ? { "app.ts": files } : files);
/** The routes as "GET /x", and the lines that are reported instead. */
function read(files: Files) {
  const app = nestApp(filesOf(files));
  return {
    routes: app.routes.map((r) => `${r.method} ${r.path}`),
    notes: app.notes.map((n) => `${n.file}:${n.line}`),
  };
}
const said = (files: Files) => nestApp(filesOf(files)).notes.map((n) => n.message);
function codeOf(files: Files, path = "/a", method = "GET") {
  const all = filesOf(files);
  const evidence = nestApp(all).routes.find((r) => r.path === path && r.method === method);
  if (!evidence) throw new Error(`no ${method} ${path} in ${read(files).routes}`);
  const candidate = { method, path, foundIn: "code", notInOpenApi: true, evidence } as Candidate;
  const code = routeCode(candidate, all);
  if (!code.ok) throw new Error(code.reason);
  return {
    sent: code.files.map((f) => `${f.path}\n${f.text}`).join("\n"),
    notShown: code.notShown.map((n) => n.name),
    inputs: inputsRead(candidate, all),
    hash: codeHash(candidate, all),
  };
}
const only = (...routes: string[]) => ({ routes, notes: [] });

/** Line 1 of every test's own app: what it takes from Nest. */
const FROM_NEST = `import { All, Body, Controller, DefaultValuePipe, Delete, Get, Inject, Injectable, Module, Param, ParseIntPipe, Patch, Post, Put, Query, RequestMapping, RequestMethod, Sse, UseGuards, UseInterceptors, UsePipes, ValidationPipe, Version, VERSION_NEUTRAL, VersioningType, applyDecorators, forwardRef } from "@nestjs/common"; import { APP_GUARD, APP_INTERCEPTOR, APP_PIPE, NestFactory, RouterModule } from "@nestjs/core";\n`;
type Around = { module?: string; setup?: string; head?: string };
/** A whole app in one file. `code` begins on line 2, and the controller in it is called A. */
const app = (code: string, { module = "controllers: [A]", setup = "", head = "" }: Around = {}) =>
  `${FROM_NEST.trimEnd()} ${head}\n${code}\n@Module({ ${module} }) class AppModule {}\nasync function start() {\n  const app = await NestFactory.create(AppModule);\n  ${setup}\n  await app.listen(3000);\n}\nstart();\n`;
const A = `@Controller("a") class A { @Get() list() { return []; } }`;

describe("an address, as Nest puts it together", () => {
  const of = (start: string, pieces: string[], more: { version?: string; leftOut?: Listed[] } = {}) =>
    nestAddress({ start, pieces, version: more.version ?? null, leftOut: more.leftOut ?? [], method: "GET" });
  it.each([
    ["", ["", "", ""], "/"],
    ["", ["", "orders", ""], "/orders"],
    ["", ["", "/orders/", "/"], "/orders"],
    ["", ["", "orders", ":id"], "/orders/:id"],
    ["api", ["", "orders", ":id/bill"], "/api/orders/:id/bill"],
    ["/api/v1/", ["", "orders", ""], "/api/v1/orders"],
    ["api", ["", "", ""], "/api"],
    ["api", ["admin", "orders", "open"], "/api/admin/orders/open"],
  ])("%s + %s is %s", (start, pieces, is) => {
    expect(of(start, pieces).path).toBe(is);
  });
  it("has the version after the start, and before the module", () => {
    expect(of("api", ["admin", "orders", ""], { version: "v1" }).path).toBe("/api/v1/admin/orders");
    expect(of("", ["", "orders", ""], { version: "v1" }).path).toBe("/v1/orders");
  });
  it.each<[string, string[], Listed, string]>([
    ["an address", ["", "health", ""], { path: "health" }, "/health"],
    ["also with a slash, and in other letters", ["", "health", ""], { path: "/Health/" }, "/health"],
    ["not one below it", ["", "health", "full"], { path: "health" }, "/api/health/full"],
    ["a part to fill in", ["", "x", "7"], { path: "x/:id" }, "/x/7"],
    ["everything below", ["", "auth", "in/now"], { path: "auth/*rest" }, "/auth/in/now"],
    ["the same in the old writing", ["", "auth", "in/now"], { path: "auth/(.*)" }, "/auth/in/now"],
    ["a part that may be there", ["", "auth", ""], { path: "auth{/*rest}" }, "/auth"],
    ["everything, but not the address without anything", ["", "", ""], { path: "*rest" }, "/api"],
    ["really everything", ["", "", ""], { path: "{/*rest}" }, "/"],
    ["and below it", ["", "x", "y"], { path: "{/*rest}" }, "/x/y"],
    ["a part to fill in that may be there", ["", "x", "7"], { path: "x/:id?" }, "/x/7"],
    ["and that is not there", ["", "x", ""], { path: "x/:id?" }, "/x"],
    ["one method", ["", "health", ""], { path: "health", method: "GET" }, "/health"],
    ["another method", ["", "health", ""], { path: "health", method: "POST" }, "/api/health"],
    ["a dot is a dot", ["", "axb", ""], { path: "a.b" }, "/api/axb"],
  ])("leaves the start out for %s", (_what, pieces, leftOut, is) => {
    expect(of("api", pieces, { leftOut: [leftOut] }).path).toBe(is);
  });
  it("goes by the address without its version there", () => {
    expect(of("api", ["", "health", ""], { version: "v1", leftOut: [{ path: "health" }] }).path).toBe(
      "/v1/health",
    );
  });
  it("does not guess what a pattern means that says more", () => {
    for (const p of [":id(\\d+)", "a+b", "{a", "/a*/*/*/*", "a-:id?"]) expect(asPattern(p)).toBeUndefined();
  });
  it.each([
    ["a", "/a", true],
    ["a", "/a/b", true],
    ["/A/", "/a/b", true],
    ["a/b", "/a", false],
    ["b", "/a/b", false],
    [":x/b", "/a/b", true],
    ["a/7", "/a/:id", true],
    ["*", "/a", true],
    ["a/*rest", "/a/b", true],
    ["b/*rest", "/a/b", false],
    ["", "/a", true],
  ])("what runs for %s may run for %s: %s", (pattern, address, may) => {
    expect(mayRunFor(pattern, address)).toBe(may);
  });
});

describe("the app that is started", () => {
  const set = `app.setGlobalPrefix("api");`;
  it.each([
    [
      "at the top of a file",
      `const app = await NestFactory.create(AppModule); ${set} await app.listen(3000);`,
    ],
    [
      "with options and a type",
      `const app = await NestFactory.create<X>(AppModule, { cors: true }); ${set} app.listen(1);`,
    ],
    ["with then", `NestFactory.create(AppModule).then((app) => { ${set} app.listen(3000); });`],
    [
      "with then, and a function that has a name",
      `NestFactory.create(AppModule).then(start);\nfunction start(app) { ${set} }`,
    ],
    [
      "with then twice",
      `NestFactory.create(AppModule).then(async (a) => await a.init()).then((app) => { ${set} });`,
    ],
    [
      "one after the other",
      `(await NestFactory.create(AppModule)).enableShutdownHooks().setGlobalPrefix("api").listen(1);`,
    ],
    [
      "with what is given back under another name",
      `const app = await NestFactory.create(AppModule);\nlet kept;\nkept = ${set}`,
    ],
    [
      "by a function",
      `async function make() { const a = await NestFactory.create(AppModule); return a; }\nmake().then((app) => { ${set} });`,
    ],
    [
      "only made ready, and once, for a function in a cloud",
      `let kept;\nasync function run() { if (!kept) { const app = await NestFactory.create(AppModule); ${set} kept = await app.init(); } return kept; }`,
    ],
    [
      "under a name from before, and once",
      `let app;\nasync function run() { if (!app) { app = await NestFactory.create(AppModule); ${set} } return app; }`,
    ],
    [
      "made elsewhere, and once",
      `const make = () => NestFactory.create(AppModule);\nlet kept;\nasync function run() { if (!kept) { const app = await make(); app.disable("x").setGlobalPrefix("api"); kept = app; } return kept; }`,
    ],
    [
      "in a field",
      `class Server { app; async start() { this.app = await NestFactory.create(AppModule); this.${set} } }`,
    ],
  ])("%s", (_name, start) => {
    expect(read(`${FROM_NEST}${A}\n@Module({ controllers: [A] }) class AppModule {}\n${start}`)).toEqual(
      only("GET /api/a"),
    );
  });
  it("then, by a function of the app's own that is not there, may have changed the addresses", () => {
    const by = (from: string) =>
      `${FROM_NEST.trimEnd()} import { start } from "${from}";\n${A}\n@Module({ controllers: [A] }) class AppModule {}\nNestFactory.create(AppModule).then(start).then(() => {});`;
    expect(read(by("./gone"))).toEqual({ routes: ["GET /a"], notes: ["app.ts:4"] });
    expect(codeOf(by("./gone")).notShown).toEqual(["start"]);
    expect(read(by("a-package"))).toEqual(only("GET /a"));
    const other = by("./gone").replace("create(AppModule).then", "create(AppModule); load().then");
    expect(read(other)).toEqual(only("GET /a"));
  });
  it("over several files, with the names of its folders", () => {
    const got = read({
      "tsconfig.json": `{ "extends": "./tsconfig.base.json" }`,
      "tsconfig.base.json": `{ "compilerOptions": { "baseUrl": "./", "paths": { "@orders/*": ["src/orders/*"] } } }`,
      "src/main.ts": `import { NestFactory } from "@nestjs/core"; import { AppModule } from "./app.module";\nNestFactory.create(AppModule).then((a) => a.listen(1));`,
      "src/app.module.ts": `import { Module } from "@nestjs/common"; import { OrdersModule } from "src/orders/orders.module";\n@Module({ imports: [OrdersModule] }) export class AppModule {}`,
      "src/orders/orders.module.ts": `import { Module } from "@nestjs/common"; import { Orders } from "@orders/orders.controller";\n@Module({ controllers: [Orders] }) export class OrdersModule {}`,
      "src/orders/orders.controller.ts": `import { Controller, Get } from "@nestjs/common";\n@Controller("orders") export class Orders { @Get() list() {} }`,
    });
    expect(got).toEqual(only("GET /orders"));
  });
  it.each([
    ["listens", "close()", "listen(1)"],
    ["is made ready", "close()", "init()"],
    ["listens, and not one that is only made ready", "init()", "listen(1)"],
  ])("only the one that %s is the app that answers", (_name, first, second) => {
    const got = read(
      `${FROM_NEST}${A}\n@Controller("b") class B { @Get() b() {} }\n@Module({ controllers: [A] }) class One {}\n@Module({ controllers: [B] }) class Two {}
async function docs() { const app = await NestFactory.create(Two); await app.${first}; }
async function start() { const app = await NestFactory.create(One); await app.${second}; }`,
    );
    expect(got).toEqual({ routes: ["GET /a"], notes: ["app.ts:3"] });
  });
  it("without a start that can be seen, one line is reported and not each controller", () => {
    const files = `import { Controller, Get, Module } from "@nestjs/common";\n${A}\n@Controller("b") class B { @Get() b() {} }\n@Module({ controllers: [A, B] }) class AppModule {}`;
    expect(read(files)).toEqual({ routes: [], notes: ["app.ts:2"] });
    expect(said(files)).toEqual([expect.stringContaining("NestFactory.create")]);
    expect(read({ "a.ts": files, "b.ts": files }).notes).toEqual(["a.ts:2"]);
  });
  it.each([
    ["of the app's own", "Shop.create(AppModule)", ""],
    ["of a package", "Shop.create(AppModule)", `import { NestFactory as Shop } from "a-shop";`],
    ["that makes no website", "NestFactory.createApplicationContext(AppModule)", ""],
  ])("a create %s is not where the app starts", (_name, made, head) => {
    const files = `${FROM_NEST.trimEnd()} ${head}\n${A}\n@Module({ controllers: [A] }) class AppModule {}\nconst app = ${made}; app.listen(1);`;
    expect(read(files)).toEqual({ routes: [], notes: ["app.ts:2"] });
  });
});

describe("what is set on the app", () => {
  const with_ = (setup: string, code = A, more: Around = {}) => read(app(code, { setup, ...more }));
  it("the start that all addresses share", () => {
    expect(with_(`app.setGlobalPrefix("api");`)).toEqual(only("GET /api/a"));
    expect(with_(`app.setGlobalPrefix(PREFIX);`, `const PREFIX = "/shop";\n${A}`)).toEqual(
      only("GET /shop/a"),
    );
  });
  it("without the addresses that are left out of it", () => {
    const two = `@Controller() class A { @Get("health") h() {} @Get("a") a() {} @Post("a") b() {} }`;
    expect(with_(`app.setGlobalPrefix("api", { exclude: ["health"] });`, two).routes).toEqual([
      "GET /health",
      "GET /api/a",
      "POST /api/a",
    ]);
    const one = `app.setGlobalPrefix("api", { exclude: [{ path: "a", method: RequestMethod.POST }] });`;
    expect(with_(one, two).routes).toEqual(["GET /api/health", "GET /api/a", "POST /a"]);
    const all = `app.setGlobalPrefix("api", { exclude: [{ path: "a", method: RequestMethod.ALL }] });`;
    expect(with_(all, two).routes).toEqual(["GET /api/health", "GET /a", "POST /a"]);
  });
  it.each([
    ["the start", `app.setGlobalPrefix(process.env.PREFIX);`],
    ["the start, that changes later", `let p = "api"; if (process.env.V2) p = "v2"; app.setGlobalPrefix(p);`],
    ["the start, that gets longer", `let p = "api"; p += "/v2"; app.setGlobalPrefix(p);`],
    [
      "the start, that is only set when something goes wrong",
      `try { load(); } catch { app.setGlobalPrefix("api"); }`,
    ],
    [
      "the start, when a condition decides inside of a try",
      `try { if (process.env.LIVE) app.setGlobalPrefix("api"); } catch (e) { stop(e); }`,
    ],
    ["the start, when a condition decides", `if (process.env.LIVE) app.setGlobalPrefix("api");`],
    ["the start, when a condition decides against it", `if (x) {} else app.setGlobalPrefix("api");`],
    ["the start, when a short condition decides", `process.env.LIVE && app.setGlobalPrefix("api");`],
    ["the start, when one of two is set", `x ? app.setGlobalPrefix("api") : app.setGlobalPrefix("b");`],
    ["the start, when it is one of many", `switch (x) { case 1: app.setGlobalPrefix("api"); }`],
    [
      "the start, in a function that only a condition runs",
      `if (process.env.LIVE) later(() => app.setGlobalPrefix("api"));`,
    ],
    [
      "the start, when a condition decides about the one that asks for it",
      `const P = "api"; if (process.env.LIVE) { if (P) app.setGlobalPrefix(P); }`,
    ],
    ["whether versions count", `if (process.env.LIVE) app.enableVersioning(); app.setGlobalPrefix("api");`],
    [
      "what is left out, in an object",
      `app.setGlobalPrefix("api", { exclude: [{ path: process.env.OPEN, method: RequestMethod.GET }] });`,
    ],
    [
      "the method that is left out",
      `app.setGlobalPrefix("api", { exclude: [{ path: "a", method: process.env.OPEN }] });`,
    ],
    ["what is left out", `app.setGlobalPrefix("api", { exclude: [process.env.OPEN] });`],
    [
      "what is left out, that changes later",
      `const open = ["b"]; if (process.env.X) open.push("a"); app.setGlobalPrefix("api", { exclude: open });`,
    ],
    ["what is left out, in a pattern", `app.setGlobalPrefix("api", { exclude: ["a/:id(\\\\d+)"] });`],
    ["what is left out, from a function", `app.setGlobalPrefix("api", { exclude: open() });`],
    ["a part of what is left out", `app.setGlobalPrefix("api", { exclude: ["b", ...open()] });`],
    [
      "a part of it, that is worked out",
      `app.setGlobalPrefix("api", { exclude: ["b", ...open()].map((x) => x) });`,
    ],
  ])("no address is made up when %s cannot be read", (_name, setup) => {
    expect(with_(setup)).toEqual({ routes: [], notes: ["app.ts:6"] });
  });
  it.each([
    ["a list in another", `[...some, "b"]`],
    ["a list of objects in another", `[...objects]`],
    ["a list that is worked out", "[...some, ...some].map((x) => `/${x}`)"],
  ])("what is left out may be %s", (_name, list) => {
    const code = `const some = ["a"], objects = [{ path: "a", method: RequestMethod.GET }];\n${A}`;
    expect(with_(`app.setGlobalPrefix("api", { exclude: ${list} });`, code)).toEqual(only("GET /a"));
  });
  it("a condition about the start itself does not matter", () => {
    expect(with_(`if (PREFIX) app.setGlobalPrefix(PREFIX);`, `const PREFIX = "api";\n${A}`)).toEqual(
      only("GET /api/a"),
    );
  });
  it("nor does it that something may go wrong when it is set, for then there is no app", () => {
    const setup = `try { await load(); app.setGlobalPrefix("api"); app.enableVersioning(); } catch (e) { stop(e); }`;
    const code = `@Controller({ path: "a", version: "1" }) class A { @Get() list() {} }`;
    expect(with_(setup, code)).toEqual(only("GET /api/v1/a"));
  });
  it("a start that is only filled in later is read", () => {
    expect(with_(`let p; p = "api"; app.setGlobalPrefix(p);`)).toEqual(only("GET /api/a"));
  });
  it("in a function that is given the app, also from another file", () => {
    const got = read({
      "app.ts": app(A, { setup: "setup(app); more({ app });", head: `import { setup } from "./setup";` }),
      "setup.ts": `export function setup(nest) { nest.setGlobalPrefix("api"); }`,
      "b.ts": "",
    });
    expect(got.routes).toEqual(["GET /api/a"]);
    expect(got.notes).toEqual([]);
  });
  it("in a function that is given it by another one, wherever that is written", () => {
    const code = `function second(b) { b.setGlobalPrefix("api"); }\nfunction first(a) { second(a); }\n${A}`;
    expect(with_("first(app);", code)).toEqual(only("GET /api/a"));
  });
  it("in a function that is given two apps, one of them by a longer way", () => {
    const got = read(
      `${FROM_NEST}${A}\n@Controller("b") class B { @Get() b() {} }\n@Module({ controllers: [A] }) class One {}\n@Module({ controllers: [B] }) class Two {}
function third(app) { app.setGlobalPrefix("api"); }
function second(app) { third(app); }
function first(app) { second(app); }
function before(app) { first(app); }
function longBefore(app) { before(app); }
async function one() { const app = await NestFactory.create(One); first(app); await app.listen(1); }
async function two() { const app = await NestFactory.create(Two); longBefore(app); await app.listen(2); }`,
    );
    expect(got).toEqual(only("GET /api/a", "GET /api/b"));
  });
  it.each([
    `set("x", 1)`,
    "enableShutdownHooks()",
    `disable("x")`,
    "useGlobalPipes(new ValidationPipe())",
    "register(x)",
    `addHook("x", (a) => a)`,
    "init()",
    "then((a) => a)",
    "catch(() => {})",
    "finally(() => {})",
    "getHttpAdapter()",
    "getInstance()",
  ])("app.%s is still the app", (what) => {
    expect(with_(`app.${what}.setGlobalPrefix("api");`)).toEqual(only("GET /api/a"));
  });
  it("in a function that is only given the app when a condition says so: not made up", () => {
    const code = `function second(b) { b.setGlobalPrefix("api"); }\nfunction first(a) { second(a); }\n${A}`;
    expect(with_("if (process.env.LIVE) first(app);", code)).toEqual({ routes: [], notes: ["app.ts:2"] });
  });
  it("what something else is told is not told to the app", () => {
    expect(with_(`app.get(Settings).setGlobalPrefix("api");`)).toEqual(only("GET /a"));
  });
  it("a class of the app's own that is given it by one that extends it is reported", () => {
    const code = `class Base { constructor(b) { b.setGlobalPrefix("api"); } }\nclass Own extends Base { constructor(a) { super(a); } }\n${A}`;
    expect(with_("new Own(app);", code)).toEqual({ routes: ["GET /a"], notes: ["app.ts:3"] });
  });
  it("a function of the app's own that is not there may have changed the addresses", () => {
    const files = app(A, { setup: "setup(app);", head: `import { setup } from "./gone";` });
    expect(read(files)).toEqual({ routes: ["GET /a"], notes: ["app.ts:6"] });
    expect(codeOf(files).notShown).toEqual(["setup"]);
  });
  it("what a package does with the app is left alone", () => {
    const setup =
      "SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app)); useContainer(app.select(X));";
    const head = `import { SwaggerModule } from "@nestjs/swagger"; import { useContainer } from "class-validator";`;
    expect(read(app(A, { setup, head }))).toEqual(only("GET /a"));
    const adapter = `app.useWebSocketAdapter(new Sockets(app));`;
    const own = `import { IoAdapter } from "@nestjs/platform-socket.io";`;
    expect(
      read(
        app(`class Sockets extends IoAdapter { constructor(a) { super(a); } }\n${A}`, {
          setup: adapter,
          head: own,
        }),
      ),
    ).toEqual(only("GET /a"));
  });

  const V = (options: string) => `app.enableVersioning(${options});`;
  const one = (more: string, on = "") => `@Controller({ path: "a"${more} }) class A { ${on} @Get() a() {} }`;
  it.each<[string, string, string, string[]]>([
    ["its class", V(""), one(`, version: "1"`), ["GET /v1/a"]],
    ["its method, over the class", V(""), one(`, version: "1"`, `@Version("2")`), ["GET /v2/a"]],
    ["several", V(""), one(`, version: ["1", "2"]`), ["GET /v1/a", "GET /v2/a"]],
    ["one or none", V(""), one(`, version: ["1", VERSION_NEUTRAL]`), ["GET /v1/a", "GET /a"]],
    ["none at all", V(""), one(""), ["GET /a"]],
    [
      "none on purpose",
      V(`{ type: VersioningType.URI, defaultVersion: "1" }`),
      one(", version: VERSION_NEUTRAL"),
      ["GET /a"],
    ],
    ["the usual one", V(`{ type: VersioningType.URI, defaultVersion: "1" }`), one(""), ["GET /v1/a"]],
    [
      "another sign",
      V(`{ type: VersioningType.URI, prefix: "ver-" }`),
      one(`, version: "1"`),
      ["GET /ver-1/a"],
    ],
    ["no sign", V(`{ type: VersioningType.URI, prefix: false }`), one(`, version: "1"`), ["GET /1/a"]],
    ["versions that are not switched on", "", one(`, version: "1"`), ["GET /a"]],
  ])("the version from %s", (_name, setup, code, routes) => {
    expect(with_(setup, code)).toEqual(only(...routes));
  });
  it("a list of versions or of addresses that gets more later is reported", () => {
    const list = `const all = ["1"];\nif (process.env.X) all.push("2");\n`;
    expect(with_(V(""), list + one(", version: all"))).toEqual({ routes: [], notes: ["app.ts:4"] });
    const at = `${list}@Controller(all) class A { @Get() a() {} }`;
    expect(read(app(at))).toEqual({ routes: [], notes: ["app.ts:4"] });
  });
  it("a version that is not in the address is reported", () => {
    const setup = V(`{ type: VersioningType.HEADER, header: "v" }`);
    expect(with_(setup, one(`, version: "1"`))).toEqual({ routes: [], notes: ["app.ts:6"] });
    expect(with_(setup, one(""))).toEqual(only("GET /a"));
    expect(with_(V(""), one(", version: process.env.V")).routes).toEqual([]);
    const sign = V("{ type: VersioningType.URI, prefix: process.env.V }");
    expect(with_(sign, one(`, version: "1"`))).toEqual({ routes: [], notes: ["app.ts:2"] });
  });
});

describe("modules", () => {
  const B = `@Controller("b") class B { @Get() b() {} }\n`;
  const inB = `${B}@Module({ controllers: [B] }) class BModule {}\n`;
  it.each([
    ["one module in another", `${inB}@Module({ imports: [BModule] }) class C {}`, "imports: [C]"],
    ["one that comes later", inB, "imports: [forwardRef(() => BModule)]"],
    ["a list in a name", `${inB}const all = [BModule];`, "imports: all"],
    ["lists in lists", `${inB}const some = [BModule];`, "imports: [...some, ...[]]"],
    ["a condition", inB, `imports: [process.env.B ? BModule : undefined].filter(Boolean)`],
    ["a condition in a list", inB, `imports: [...(process.env.B ? [BModule] : [])]`],
    ["filled in later", `${inB}const all = [];\nif (process.env.B) all.push(BModule);`, "imports: all"],
    ["given another value later", `${inB}let all = [];\nif (process.env.B) all = [BModule];`, "imports: all"],
    ["put together with a list", inB, "imports: [].concat([BModule])"],
    ["put together with one", inB, "imports: [].concat(BModule)"],
    ["from a function", `${inB}function all() { return [BModule]; }`, "imports: all()"],
    ["a condition and nothing else", inB, "imports: [process.env.B && BModule]"],
    ["one of two", inB, "imports: [globalThis.B ?? BModule]"],
    ["one or nothing", inB, "imports: [process.env.B ? BModule : null]"],
    ["a list or nothing", inB, "imports: process.env.B ? [BModule] : null"],
    ["only for a setting", inB, `imports: [ConditionalModule.registerWhen(BModule, "B")]`],
    [
      "with settings",
      `${B}@Module({}) class BModule { static forRoot() { return { module: BModule, controllers: [B] }; } }`,
      "imports: [BModule.forRoot({ x: 1 })]",
    ],
    [
      "with settings, that names itself in another way",
      `${B}@Module({}) class BModule { static forRoot() { return { module: this, controllers: [B] }; } }`,
      "imports: [BModule.forRoot()]",
    ],
    [
      "with settings that it is given",
      `${B}@Module({}) class BModule { static forRoot(controllers) { return { module: BModule, controllers }; } }`,
      "imports: [BModule.forRoot([B])]",
    ],
    [
      "with settings, by the class above",
      `${B}class Base { static forRoot() { return { module: BModule, controllers: [B] }; } }\n@Module({}) class BModule extends Base {}`,
      "imports: [BModule.forRoot()]",
    ],
    [
      "with settings that Nest makes",
      `${B}const { Made } = new ConfigurableModuleBuilder().build();\n@Module({ controllers: [B] }) class BModule extends Made {}`,
      "imports: [BModule.register({ x: 1 })]",
    ],
    ["written as an object", `${B}class BModule {}`, "imports: [{ module: BModule, controllers: [B] }]"],
    ["written as an object, with what it has itself", inB, "imports: [{ module: BModule }]"],
    ["one of two, in a name", `${inB}const Shop = process.env.B ? BModule : Other;`, "imports: [Shop]"],
    [
      "two that import each other",
      `${B}@Module({ imports: [forwardRef(() => C)], controllers: [B] }) class BModule {}\n@Module({ imports: [BModule] }) class C {}`,
      "imports: [C]",
    ],
    [
      "one for all others",
      `${B}@Global() @Module({ controllers: [B] }) class BModule {}`,
      "imports: [BModule]",
    ],
    [
      "that is over another",
      `${B}const common = { controllers: [B] };\n@Module({ controllers: [], ...common }) class BModule {}`,
      "imports: [BModule]",
    ],
    [
      "after something of a package",
      `${B}@Module({ ...theirs, controllers: [B] }) class BModule {}`,
      "imports: [BModule]",
    ],
    [
      "what the class above has, when it does not say it itself",
      `${B}@Module({ controllers: [B] }) class Base {}\n@Module({ providers: [] }) class BModule extends Base {}`,
      "imports: [BModule]",
    ],
    ["by a function", `${inB}function pick() { return BModule; }`, "imports: [pick()]"],
    [
      "on a class it extends",
      `${inB}@Module({ imports: [BModule] }) class Base {}\nclass C extends Base {}`,
      "imports: [C]",
    ],
  ])("%s", (_name, code, module) => {
    const head = `import { ConditionalModule } from "@nestjs/config"; import { ConfigurableModuleBuilder, Global } from "@nestjs/common"; import { theirs } from "a-package";`;
    expect(read(app(code, { module, head }))).toEqual(only("GET /b"));
  });
  it("not what another decorator says, or what something else is over", () => {
    const code = `${A}\n${B}const common = { controllers: [B] };\n@Mark({ controllers: [B] }) @Module({ ...common, controllers: [] }) class C {}`;
    expect(read(app(code, { module: "controllers: [A], imports: [C]" }))).toEqual({
      routes: ["GET /a"],
      notes: ["app.ts:3"],
    });
  });
  it("not what the class above has, when it says it itself", () => {
    const code = `${A}\n${B}@Module({ controllers: [B] }) class Base {}\n@Module({ controllers: [A] }) class C extends Base {}`;
    expect(read(app(code, { module: "imports: [C]" }))).toEqual({ routes: ["GET /a"], notes: ["app.ts:3"] });
  });
  it("not what is put into another list there", () => {
    const code = `${A}\n${B}const all = [], other = [];\nlet more;\nall.push(A); other.push(B); more = [B];`;
    expect(read(app(code, { module: "controllers: all" }))).toEqual({
      routes: ["GET /a"],
      notes: ["app.ts:3"],
    });
  });
  it("what a module has itself comes before what it imports", () => {
    expect(read(app(`${A}\n${inB}`, { module: "imports: [BModule], controllers: [A]" })).routes).toEqual([
      "GET /a",
      "GET /b",
    ]);
  });
  it("a controller that no module names has no routes, and is reported", () => {
    expect(read(app(`${A}\n${B}`))).toEqual({ routes: ["GET /a"], notes: ["app.ts:3"] });
  });
  it("one without a route is not, whether a module names it or not", () => {
    const code = `${A}\nclass Empty {}\n@Controller("none") class None {}`;
    expect(read(app(code, { module: "controllers: [A, Empty]" }))).toEqual(only("GET /a"));
  });
  it("a module of the app's own that is not there is reported, and may hold a check", () => {
    const files = app(A, {
      module: "controllers: [A], imports: [Gone, Known.forRoot()]",
      head: `import { Gone } from "./gone"; import { Known } from "known";`,
    });
    expect(read(files)).toEqual({ routes: ["GET /a"], notes: ["app.ts:3"] });
    expect(codeOf(files).notShown).toEqual(["Gone"]);
  });
  it.each<[string, string, Around, string[], string[]]>([
    ["a list of modules", A, { module: "controllers: [A], imports: gone" }, ["GET /a"], ["gone"]],
    [
      "a module from a function",
      A,
      { module: "controllers: [A], imports: [gone()]" },
      ["GET /a"],
      ["gone()"],
    ],
    [
      "an object that is a module",
      A,
      { module: "imports: [{ module: gone, controllers: [A] }]" },
      ["GET /a"],
      ["gone"],
    ],
    [
      "a function that gives nothing",
      `${A} function none() { throw 1; }`,
      { module: "controllers: [A], imports: [none()]" },
      ["GET /a"],
      ["none()"],
    ],
    ["what may be over it", A, { module: "controllers: [A], ...gone" }, [], []],
    ["what a function puts over it", A, { module: "controllers: [A], ...gone()" }, [], []],
    [
      "all of a module",
      `${A} @Module(gone) class C {}`,
      { module: "controllers: [A], imports: [C]" },
      ["GET /a"],
      ["gone"],
    ],
    [
      "one with a long name",
      A,
      { module: `controllers: [A], imports: [gone("${"x".repeat(99)}")]` },
      ["GET /a"],
      [`gone("${"x".repeat(54)}`],
    ],
  ])("%s of the app's own that cannot be read is reported", (_name, code, around, routes, notShown) => {
    const files = app(code, { ...around, head: `import { gone } from "./gone";` });
    const got = read(files);
    expect(got.routes).toEqual(routes);
    expect(got.notes.length).toBeGreaterThan(0);
    if (routes.length > 0) expect(codeOf(files).notShown).toEqual(notShown);
  });
  it("a list of controllers that cannot be read is reported", () => {
    expect(read(app(A, { module: "controllers: [A, ...found()]" }))).toEqual({
      routes: ["GET /a"],
      notes: [],
    });
    const own = `import { found } from "./found";`;
    for (const list of ["[A, ...found()]", "[A, ...found]", "[A].concat(found)"]) {
      expect(read(app(A, { module: `controllers: ${list}`, head: own }))).toEqual({
        routes: ["GET /a"],
        notes: ["app.ts:3"],
      });
    }
  });
  it.each([
    ["a module", `{ path: "x", module: BModule }`, "GET /x/b"],
    ["a module in another", `{ path: "x", children: [{ path: "/y/", module: BModule }] }`, "GET /x/y/b"],
    ["only its name", `{ path: "x", children: [BModule] }`, "GET /x/b"],
    [
      "one without an address of its own",
      `{ path: "x", module: C, children: [{ module: BModule }] }`,
      "GET /x/b",
    ],
  ])("the RouterModule moves %s", (_name, route, is) => {
    const module = `imports: [BModule, RouterModule.register([${route}])]`;
    expect(read(app(`class C {}\n${inB}`, { module }))).toEqual(only(is));
  });
  it("a RouterModule of another package moves nothing", () => {
    const module = `imports: [BModule, Theirs.register([{ path: "x", module: BModule }])]`;
    const head = `import { RouterModule as Theirs } from "a-package";`;
    expect(read(app(inB, { module, head }))).toEqual(only("GET /b"));
  });
  it.each(["module: BModule", `children: [{ path: "y", module: BModule }]`])(
    "and an address there that cannot be read is reported, for %s",
    (what) => {
      const module = `imports: [BModule, RouterModule.register([{ path: process.env.X, ${what} }])]`;
      expect(read(app(inB, { module }))).toEqual({ routes: [], notes: ["app.ts:2"] });
    },
  );
});

describe("a controller", () => {
  it("each method", () => {
    const code = `@Controller("a") class A { @Get() a() {} @Post() b() {} @Put() c() {} @Patch() d() {} @Delete() e() {} other() {} }`;
    expect(read(app(code))).toEqual(only("GET /a", "POST /a", "PUT /a", "PATCH /a", "DELETE /a"));
  });
  it.each<[string, string, string[]]>([
    ["no address", `@Controller() class A { @Get() a() {} }`, ["GET /"]],
    [
      "several addresses",
      `@Controller(["a", "b"]) class A { @Get(["c", "d"]) a() {} }`,
      ["GET /a/c", "GET /a/d", "GET /b/c", "GET /b/d"],
    ],
    [
      "several addresses in a name",
      `const MORE = ["b", "c"];\n@Controller(["a", ...MORE]) class A { @Get() a() {} }`,
      ["GET /a", "GET /b", "GET /c"],
    ],
    ["a part to fill in", `@Controller("a/:shop") class A { @Get(":id") a() {} }`, ["GET /a/{shop}/{id}"]],
    ["an object", `@Controller({ path: "a" }) class A { @Get() a() {} }`, ["GET /a"]],
    [
      "an object without an address",
      `@Controller({ durable: true }) class A { @Get("x") a() {} }`,
      ["GET /x"],
    ],
    [
      "names",
      `const P = { one: "a/one" } as const;\nenum E { One = "one", Two = "two" }\n@Controller(P.one) class A { @Get(E.Two) a() {} }`,
      ["GET /a/one/two"],
    ],
    [
      "text put together",
      "const V = 'v1';\n@Controller(`${V}/a`) class A { @Get('/x'.slice(1)) a() {} @Get('/y'.substring(1)) b() {} }",
      ["GET /v1/a/x", "GET /v1/a/y"],
    ],
    [
      "another way to say it",
      `@Controller("a") class A { @RequestMapping({ path: "x", method: RequestMethod.POST }) a() {} }`,
      ["POST /a/x"],
    ],
    [
      "the same, for a GET",
      `@Controller("a") class A { @RequestMapping({ path: "x" }) a() {} }`,
      ["GET /a/x"],
    ],
    [
      "the same, without an address",
      `@Controller("a") class A { @RequestMapping({ method: RequestMethod.POST }) a() {} }`,
      ["POST /a"],
    ],
    [
      "two on one method: the first",
      `@Controller("a") class A { @Get("x") @Post("y") a() {} }`,
      ["GET /a/x"],
    ],
    [
      "its own address, and not the one above",
      `@Controller("x") class Base { @Get() a() {} }\n@Controller("a") class A extends Base {}`,
      ["GET /a"],
    ],
    [
      "from a class that it extends",
      `class Base { @Get("list") list() {} @Get("one") one() {} }\n@Controller("a") class A extends Base { @Get("own") one() {} }`,
      ["GET /a/own", "GET /a/list"],
    ],
    [
      "a method that is written again without a route has none",
      `class Base { @Get("one") one() {} }\n@Controller("a") class A extends Base { @Get() a() {} one() {} }`,
      ["GET /a"],
    ],
    [
      "the address of a class that it extends",
      `@Controller("a") class Base {}\nclass A extends Base { @Get() a() {} }`,
      ["GET /a"],
    ],
    [
      "a class that a function makes",
      `function crud(name) { @Controller(name) class C { @Get(\`all-\${name}\`) list() {} } return C; }\nclass A extends crud("a") {}`,
      ["GET /a/all-a"],
    ],
    [
      "a class that a function makes of another",
      `class Shared { @Get("shared") s() {} }\nfunction crud(Base) { class C extends Base { @Get("own") o() {} } return C; }\n@Controller("a") class A extends crud(Shared) {}`,
      ["GET /a/own", "GET /a/shared"],
    ],
    [
      "a class that only promises to be like another",
      `class Base { @Get("x") x() {} }\n@Controller("a") class A implements Base { @Get() a() {} }`,
      ["GET /a"],
    ],
    [
      "a decorator of the app's own",
      `function Read(path) { return applyDecorators(Get(path), UseGuards(G)); }\nclass G { canActivate() {} }\n@Controller("a") class A { @Read("x") a() {} }`,
      ["GET /a/x"],
    ],
    [
      "one of those that sounds like a route",
      `const OrderHandler = (path) => applyDecorators(Get(path), Mark("route"));\n@Controller("a") class A { @OrderHandler("x") a() {} }`,
      ["GET /a/x"],
    ],
    [
      "a decorator with a usual address",
      `const Read = (path = "x") => Get(path);\n@Controller("a") class A { @Read() a() {} @Read("y") b() {} }`,
      ["GET /a/x", "GET /a/y"],
    ],
  ])("with %s", (_name, code, routes) => {
    expect(read(app(code))).toEqual(only(...routes));
  });
  it("a decorator in another file is given names from this one", () => {
    const code = `const HERE = "x";\n@Controller("a") class A { @Read(HERE) a() {} @Read(THERE) b() {} }`;
    const got = read({
      "app.ts": app(code, { head: `import { Read } from "./lib/read"; import { THERE } from "./names";` }),
      "lib/read.ts": `import { Get } from "@nestjs/common";\nexport const Read = (path) => Get(path);`,
      "names.ts": `export const THERE = "y";`,
    });
    expect(got).toEqual(only("GET /a/x", "GET /a/y"));
  });
  it.each([
    ["it is given more than we can tell apart", "(...path) => Get(path)", `@Read("x", "y")`],
    ["it is given nothing", "(path) => Get(path)", "@Read()"],
  ])("a decorator of the app's own is reported when %s", (_name, made, on) => {
    const code = `const Read = ${made};\n@Controller("a") class A { ${on} a() {}\n@Post() b() {} }`;
    expect(read(app(code))).toEqual({ routes: ["POST /a"], notes: ["app.ts:3"] });
  });
  it("what one decorator is given is not what the next one is given", () => {
    const code = `const Read = (path) => Get(path);\n@Controller("a") class A { @Read("x") a() {}\n@Read() b() {} }`;
    expect(read(app(code))).toEqual({ routes: ["GET /a/x"], notes: ["app.ts:4"] });
    expect(said(app(code))).toEqual([expect.stringContaining("worked out while the program runs")]);
  });
  it("that two modules have keeps its one address, and has another under each place", () => {
    const code = `${A}\n@Module({ controllers: [A] }) class One {}\n@Module({ controllers: [A] }) class Two {}`;
    expect(read(app(code, { module: "imports: [One, Two]" }))).toEqual(only("GET /a"));
    const module = `imports: [One, Two, RouterModule.register([{ path: "x", module: One }, { path: "y", module: Two }])]`;
    expect(read(app(code, { module })).routes).toEqual(["GET /x/a", "GET /y/a"]);
  });
  it("two routes with one address: the second is reported", () => {
    const code = `@Controller("a") class A { @Get("x") a() {}\n@Get("x") b() {} }`;
    expect(read(app(code))).toEqual({ routes: ["GET /a/x"], notes: ["app.ts:3"] });
  });
  it.each([
    ["every method", `@All() a() {}`, "every method"],
    ["a connection that stays open", `@Sse() a() {}`, "keeps the connection open"],
    [
      "a method that cannot be called",
      `@RequestMapping({ path: "x", method: RequestMethod.SEARCH }) a() {}`,
      "a method that Gatehouse cannot call",
    ],
    [
      "a method from a setting",
      `@RequestMapping({ path: "x", method: process.env.M }) a() {}`,
      "a method that Gatehouse cannot call",
    ],
    ["a pattern", `@Get("files/*path") a() {}`, "a pattern"],
    ["an address from a setting", `@Get(process.env.X) a() {}`, "worked out while the program runs"],
    ["a piece out of a text", `@Get("xyz".slice(1, 2)) a() {}`, "worked out while the program runs"],
    ["a piece from where we cannot tell", `@Get("xyz".slice(n)) a() {}`, "worked out while the program runs"],
    ["a text that is changed", `@Get("ab".repeat(1)) a() {}`, "worked out while the program runs"],
    ["a decorator of a package that may make a route", `@TsRestHandler(contract) a() {}`, "may make a route"],
    ["one of the app's own that is not there", `@OrderRoute("x") a() {}`, "may make a route"],
  ])("%s is reported, and no address is made up", (_name, method, text) => {
    const files = app(`@Controller("a") class A {\n${method}\n@Get("ok") ok() {} }`, {
      head: `import { TsRestHandler } from "@ts-rest/nest"; import { OrderRoute } from "./gone";`,
    });
    expect(read(files)).toEqual({ routes: ["GET /a/ok"], notes: ["app.ts:3"] });
    expect(said(files)).toEqual([expect.stringContaining(text)]);
  });
  it("for one host name is reported", () => {
    const code = `@Controller({ path: "a", host: "admin.example.com" }) class A { @Get() a() {} }`;
    expect(read(app(code))).toEqual({ routes: [], notes: ["app.ts:2"] });
  });
  it("one whose own decorator is not there is reported", () => {
    const head = `import { ApiController } from "./gone";`;
    const code = `@ApiController("a") class A { @Get() a() {} }`;
    expect(read(app(code, { head }))).toEqual({ routes: [], notes: ["app.ts:2"] });
    expect(said(app(code, { head }))).toEqual([expect.stringContaining("address of this controller")]);
  });
  it("Swagger's decorators are no routes, nor are those of a package that says nothing about routes", () => {
    const code = `@Controller("a") class A { @Get() @ApiHeader({ name: "x" }) @EventPattern("x") @ApiExcludeEndpoint() @Audited() a() {} }`;
    const head = `import { ApiExcludeEndpoint, ApiHeader } from "@nestjs/swagger"; import { EventPattern } from "@nestjs/microservices"; import { Audited } from "audits";`;
    expect(read(app(code, { head }))).toEqual(only("GET /a"));
  });
  it("nor is what one of the app's own decorators calls to work something out", () => {
    const own = `import { routeName } from "./gone";\nconst Named = () => applyDecorators(ApiHeader({ name: routeName() }));`;
    const head = `import { ApiHeader } from "@nestjs/swagger"; ${own}`;
    const code = `@Controller("a") class A { @Get() @Named() a() {} }`;
    expect(read(app(code, { head }))).toEqual(only("GET /a"));
  });
});

describe("what runs before a route", () => {
  /** A check of the app's own, with a word in it to look for. */
  const guard = (name: string) =>
    `@Injectable() class ${name} { canActivate(context) { return "RUNS_${name}" && helperOf${name}(context); } }\nfunction helperOf${name}(c) { return "HELPS_${name}"; }\n`;
  const G = guard("Signed");
  const runs = (files: Files, path?: string, method?: string) => {
    const { sent, notShown } = codeOf(files, path, method);
    expect(notShown).toEqual([]);
    return [...new Set([...sent.matchAll(/(?:RUNS|HELPS)_(\w+)/g)].map((m) => m[0]))].sort();
  };
  const both = ["HELPS_Signed", "RUNS_Signed"];
  it.each<[string, string, Around?]>([
    ["the method", `${G}@Controller("a") class A { @UseGuards(Signed) @Get() a() {} }`],
    ["the method, as an object", `${G}@Controller("a") class A { @UseGuards(new Signed()) @Get() a() {} }`],
    ["the class", `${G}@UseGuards(Signed) @Controller("a") class A { @Get() a() {} }`],
    [
      "a class it extends",
      `${G}@UseGuards(Signed) class Base {}\n@Controller("a") class A extends Base { @Get() a() {} }`,
    ],
    [
      "a decorator of the app's own",
      `${G}const Auth = () => applyDecorators(UseGuards(Signed));\n@Controller("a") class A { @Auth() @Get() a() {} }`,
    ],
    [
      "a check that is made for the route",
      `${G}const only = (role) => { @Injectable() class Mixed extends Signed {} return Mixed; };\n@Controller("a") class A { @UseGuards(only("x")) @Get() a() {} }`,
    ],
    ["the app", `${G}${A}`, { setup: "app.useGlobalGuards(new Signed());" }],
    ["the app, as something it has", `${G}${A}`, { setup: "app.useGlobalGuards(app.get(Signed));" }],
    [
      "a module",
      `${G}${A}`,
      { module: "controllers: [A], providers: [{ provide: APP_GUARD, useClass: Signed }]" },
    ],
    [
      "a module, made elsewhere",
      `${G}${A}`,
      { module: "controllers: [A], providers: [Signed, { provide: APP_GUARD, useExisting: Signed }]" },
    ],
    [
      "a module, by a function",
      `${G}${A}`,
      { module: "controllers: [A], providers: [{ provide: APP_GUARD, useFactory: () => new Signed() }]" },
    ],
    [
      "another module",
      `${G}${A}\n@Module({ providers: [{ provide: APP_GUARD, useClass: Signed }] }) class Auth {}`,
      { module: "controllers: [A], imports: [Auth]" },
    ],
    [
      "a list of providers in a name",
      `${G}${A}\nconst guards = [{ provide: APP_GUARD, useClass: Signed }];`,
      { module: "controllers: [A], providers: [...guards]" },
    ],
    [
      "a function that gives a provider",
      `${G}${A}\nconst guard = (of) => ({ provide: APP_GUARD, useClass: of });`,
      { module: "controllers: [A], providers: [guard(Signed)]" },
    ],
  ])("a guard on %s", (_name, code, around) => {
    expect(runs(app(code, around))).toEqual(both);
  });

  it("what a guard changes about the check of its package", () => {
    const own = ["canActivate", "getAuthenticateOptions", "getRequest", "handleRequest"];
    const members = [...own, "other"].map((m) => `${m}() { return "RUNS_${m}"; }`).join(" ");
    const code = `class Own extends AuthGuard("jwt") { ${members} }\n@Controller("a") class A { @UseGuards(Own) @Get() a() {} }`;
    const { sent } = codeOf(app(code, { head: `import { AuthGuard } from "@nestjs/passport";` }));
    expect([...sent.matchAll(/RUNS_(\w+)/g)].map((m) => m[1]).sort()).toEqual(own);
  });
  it("of two apps that have one controller the checks of both, and only there", () => {
    const start = (name: string, of: string, setup = "") =>
      `async function ${name}() { const app = await NestFactory.create(${of}); ${setup} await app.listen(1); }`;
    const files = `${FROM_NEST.trimEnd()} import { Gone } from "./gone";\n${G}${guard("Other")}${A}\n@Controller("b") class B { @Get() b() {} }
@Module({ controllers: [A, B] }) class One {}\n@Module({ controllers: [A], imports: [Gone] }) class Two {}
${start("one", "One", "app.useGlobalGuards(new Signed());")}\n${start("two", "Two", "app.useGlobalGuards(new Other());")}`;
    const a = codeOf(files);
    expect(a.sent).toMatch(/RUNS_Signed[\s\S]*RUNS_Other/);
    expect(a.notShown).toEqual(["Gone"]);
    const b = codeOf(files, "/b");
    expect(b.sent).toContain("RUNS_Signed");
    expect(b.sent).not.toContain("RUNS_Other");
    expect(b.notShown).toEqual([]);
  });
  it("not the guard of another method, another class or another app", () => {
    const code = `${G}${guard("Other")}@Controller("a") class A { @Get() a() {} @UseGuards(Signed) @Post() b() {} }\n@UseGuards(Other) @Controller("b") class B { @Get() b() {} }`;
    const files = app(code, { module: "controllers: [A, B]" });
    expect(runs(files)).toEqual([]);
    expect(runs(files, "/a", "POST")).toEqual(both);
    expect(runs(files, "/b")).toEqual(["HELPS_Other", "RUNS_Other"]);
  });

  const M = guard("Signed").replace("canActivate(context)", "use(context, res, next)");
  const inModule = (consumer: string, code = A) =>
    app(`${M}${code}`, {}).replace(
      "class AppModule {}",
      `class AppModule { configure(consumer) { ${consumer} } }`,
    );
  const three = `@Controller("a") class A { @Get() a() {} @Post() b() {} @Get("open") c() {} }`;
  it.each<[string, string, string[]]>([
    ["an address", `consumer.apply(Signed).forRoutes("a");`, ["GET /a", "POST /a", "GET /a/open"]],
    ["another address", `consumer.apply(Signed).forRoutes("b");`, []],
    ["a controller", `consumer.apply(Signed).forRoutes(A);`, ["GET /a", "POST /a", "GET /a/open"]],
    ["another controller", `consumer.apply(Signed).forRoutes(B);`, []],
    ["every address", `consumer.apply(Signed).forRoutes("*");`, ["GET /a", "POST /a", "GET /a/open"]],
    [
      "one method",
      `consumer.apply(Signed).forRoutes({ path: "a", method: RequestMethod.POST });`,
      ["POST /a"],
    ],
    [
      "every method",
      `consumer.apply(Signed).forRoutes({ path: "a/open", method: RequestMethod.ALL });`,
      ["GET /a/open"],
    ],
    ["all but one", `consumer.apply(Signed).exclude("a/open").forRoutes("a");`, ["GET /a", "POST /a"]],
    [
      "all but one, with its method",
      `consumer.apply(Signed).exclude({ path: "a", method: RequestMethod.GET }).forRoutes("a");`,
      ["POST /a", "GET /a/open"],
    ],
    ["a list", `consumer.apply(Signed).forRoutes(...["b", "a/open"]);`, ["GET /a/open"]],
    [
      "one that cannot be read",
      `consumer.apply(Signed).forRoutes(process.env.X);`,
      ["GET /a", "POST /a", "GET /a/open"],
    ],
  ])("middleware of a module for %s", (_name, consumer, routes) => {
    const files = inModule(consumer, `${three}\nclass B {}`);
    const got = ["GET /a", "POST /a", "GET /a/open"].filter((r) => {
      const [method, path] = r.split(" ") as [string, string];
      const has = runs(files, path, method);
      expect(has.length === 0 || has.length === 2).toBe(true);
      return has.length > 0;
    });
    expect(got).toEqual(routes);
  });
  it("middleware for a class is not for one that extends it", () => {
    const code = `class Base { @Get() a() {} }\n@Controller("a") class A extends Base {}\n@Controller("b") class B extends Base {}`;
    const files = inModule("consumer.apply(Signed).forRoutes(Base, B);", code).replace("[A]", "[A, B]");
    expect(runs(files)).toEqual([]);
    expect(runs(files, "/b")).toEqual(both);
  });
  it("middleware goes by the address without the start that all share", () => {
    const files = inModule(`consumer.apply(Signed).forRoutes("a");`).replace(
      "await app.listen",
      `app.setGlobalPrefix("api"); await app.listen`,
    );
    expect(runs(files, "/api/a")).toEqual(both);
  });
  it("middleware that is set in one line with other middleware", () => {
    const code = `${guard("Other").replace("canActivate(context)", "use(context)")}@Controller("a") class A { @Get() a() {} @Get("b") b() {} }`;
    const files = inModule(
      `consumer.apply(Signed).exclude("a/b").forRoutes("a").apply(Other).forRoutes("a/b");`,
      code,
    );
    expect(runs(files, "/a")).toEqual(both);
    expect(runs(files, "/a/b")).toContain("RUNS_Other");
  });
  it("middleware that is chosen in one line, and gets its addresses in another", () => {
    const { sent } = codeOf(inModule(`const set = consumer.apply(Signed); set.forRoutes("*");`));
    expect(sent).toContain(`set.forRoutes("*")`);
  });
  it("middleware of the app, everywhere or below one address", () => {
    const fn = `function signed(req, res, next) { return "RUNS_Signed" && user(req); }\nfunction user() { return "HELPS_Signed"; }\n`;
    expect(runs(app(fn + A, { setup: "app.use(signed);" }))).toEqual(both);
    expect(runs(app(fn + A, { setup: `app.use("/a", signed);` }))).toEqual(both);
    expect(runs(app(fn + A, { setup: `app.use("/b", signed);` }))).toEqual([]);
    expect(
      runs(app(fn + A, { setup: `app.setGlobalPrefix("api"); app.use("/api", signed);` }), "/api/a"),
    ).toEqual(both);
  });
  it.each<[string, string, string, string[]]>([
    ["the server under the app", "", "app.getHttpAdapter().getInstance().use(signed);", both],
    [
      "that server, as Fastify calls it",
      "",
      `app.getHttpAdapter().getInstance().addHook("x", signed);`,
      both,
    ],
    ["the app itself, as Fastify calls it", "", "await app.register(signed);", both],
    ["something else that the app has", "", "app.get(Other).use(signed);", []],
    ["a server of its own", "const server = express(); server.use(signed);", "", both],
    ["another server", "const server = express(), other = express(); other.use(signed);", "", []],
  ])("what is put on %s", (_name, before, setup, are) => {
    const code = `import express from "express"; import { ExpressAdapter } from "@nestjs/platform-express";\nfunction signed(req) { return "RUNS_Signed" && user(req); }\nfunction user() { return "HELPS_Signed"; }\n${before}\n${A}`;
    const files = app(code, { setup });
    const on = before
      ? files.replace("create(AppModule)", "create(AppModule, new ExpressAdapter(server))")
      : files;
    expect(on).toContain(before ? "ExpressAdapter(server)" : "create(AppModule);");
    expect(runs(on)).toEqual(are);
  });
  it("middleware of a class that the module extends, unless it has its own", () => {
    const of = (own: string) =>
      runs(
        app(
          `${M}class Base { configure(consumer) { consumer.apply(Signed).forRoutes("*"); } }\n@Module({ controllers: [A] }) class C extends Base { ${own} }\n${A}`,
          { module: "imports: [C]" },
        ),
      );
    expect(of("")).toEqual(both);
    expect(of("configure(consumer) {}")).toEqual([]);
    expect(of("configure(consumer) { super.configure(consumer); }")).toEqual(both);
  });
  it("middleware that is set in a way that cannot be followed is shown as it is", () => {
    const { sent } = codeOf(inModule(`for (const m of all) build(consumer, m);`));
    expect(sent).toContain("build(consumer, m)");
  });
  it("interceptors and pipes of the app's own", () => {
    const own = guard("Fill").replace("canActivate(context)", "intercept(context, next)");
    expect(runs(app(`${own}@UseInterceptors(Fill) ${A}`))).toEqual(["HELPS_Fill", "RUNS_Fill"]);
    expect(runs(app(own + A, { setup: "app.useGlobalInterceptors(new Fill());" }))).toHaveLength(2);
    const module = "controllers: [A], providers: [{ provide: APP_INTERCEPTOR, useClass: Fill }]";
    expect(runs(app(own + A, { module }))).toHaveLength(2);
    for (const by of ["useExisting: Fill", "useValue: new Fill()", "useFactory: () => new Fill()"]) {
      const other = module.replace("useClass: Fill", by);
      expect(other).toContain(by);
      expect(runs(app(own + A, { module: other }))).toHaveLength(2);
    }
    const pipe = guard("Check").replace("canActivate(context)", "transform(context)");
    expect(
      runs(app(`${pipe}@Controller("a") class A { @Get(":id") a(@Param("id", Check) id) {} }`), "/a/{id}"),
    ).toHaveLength(2);
    expect(
      runs(app(pipe + A, { module: module.replace("APP_INTERCEPTOR", "APP_PIPE").replace("Fill", "Check") })),
    ).toHaveLength(2);
  });

  it("of packages only what may be a check is shown, and nothing is said to be missing", () => {
    const head = `import helmet from "helmet"; import passport from "passport"; import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler"; import { Realms } from "@acme/auth"; import { SessionModule } from "@acme/kit"; import { Loggers } from "nest-loggers";`;
    const { sent, notShown } = codeOf(
      app(`${A}\nclass OwnReflector {}`, {
        head,
        setup: "app.use(helmet()); app.use(passport.initialize()); app.useGlobalPipes(new ValidationPipe());",
        module:
          "controllers: [A], imports: [ThrottlerModule.forRoot({ limit: 10 }), Realms.forRoot({ realm: 'x' }), SessionModule, Loggers], providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor }, { provide: Reflector, useClass: OwnReflector }]",
      })
        .replace("Version, ", "Version, ClassSerializerInterceptor, ")
        .replace("NestFactory, ", "NestFactory, Reflector, ")
        .replace(
          "class AppModule {}",
          `class AppModule { configure(c) { c.apply(helmet()).forRoutes("*"); } }`,
        ),
    );
    expect(sent).toMatch(/passport\.initialize\(\)/);
    expect(sent).toMatch(/Realms\.forRoot\(\{ realm[^\n]*SessionModule/);
    expect(sent).toMatch(/provide: APP_GUARD, useClass: ThrottlerGuard/);
    expect(sent).not.toMatch(/helmet\(|useGlobalPipes|limit: 10|Loggers\]|Serializer|Reflector/);
    expect(notShown).toEqual([]);
  });
  it("a provider of the app's own that cannot be read may be a guard, so it is named", () => {
    const head = `import { more } from "./more";\nimport { theirs } from "a-package";`;
    const named = (providers: string, code = A) =>
      codeOf(app(code, { head, module: `controllers: [A], providers: ${providers}` })).notShown;
    expect(named("more()")).toEqual(["more()"]);
    expect(named("[more()]")).toEqual(["more()"]);
    expect(named("[more]")).toEqual(["more"]);
    expect(named("[...more]")).toEqual(["more"]);
    expect(named("[theirs, theirs()]")).toEqual([]);
    // Also when another guard is known, for every route needs all of them.
    const guard = `{ provide: APP_GUARD, useClass: G }`;
    expect(named(`[${guard}, more]`, `class G { canActivate() {} }\n${A}`)).toEqual(["more"]);
    // It is where we have to look, so a guard that is found elsewhere is not named as well.
    const files = {
      "app.ts": app(A, { head, module: "controllers: [A], providers: [more]" }),
      "b.ts": `import { APP_GUARD } from "@nestjs/core"; export const x = ${guard};`,
    };
    expect(codeOf(files).notShown).toEqual(["more"]);
  });
  it("a guard for all routes that no app was seen to use is named, and one of another app is not", () => {
    const guard = "{ provide: APP_GUARD, useClass: G }";
    const lost = `import { APP_GUARD } from "@nestjs/core"; export const own = ${guard}; class G {}`;
    const files = { "app.ts": app(A), "guard.ts": lost };
    expect(codeOf(files).notShown).toEqual([guard]);
    const other = `import { Module } from "@nestjs/common"; import { NestFactory } from "@nestjs/core"; import { own } from "./guard"; @Module({ providers: [own] }) class Other {}\nNestFactory.create(Other).then((x) => x.listen(1));`;
    expect(codeOf({ ...files, "other.ts": other }).notShown).toEqual([]);
  });
  it("code that is made of itself does not stop the reading, and what it has is found", () => {
    const G = `class G { canActivate() { return "OWN"; } }`;
    const g = "{ provide: APP_GUARD, useClass: G }";
    const M = `@Module({}) class M {}`;
    const cases: [string, string][] = [
      [`function all(n) { return n ? all(n - 1) : [${g}]; }`, "providers: all(2)"],
      [`let all = [];\nall = [...all, ${g}];\nall = all.concat(all);\nall.push(...all);`, "providers: all"],
      [`const x = [], y = [];\nx.push(...y, ${g});\ny.push(...x);`, "providers: [...x, ...y]"],
      [
        `${M}\nfunction make(n) { return n ? make(n - 1) : { module: M, providers: [${g}] }; }`,
        "imports: [make(1)]",
      ],
      [`${M}\nconst o = { module: M, imports: [], providers: [${g}] };\no.imports.push(o);`, "imports: [o]"],
      [`function one(n) { return n ? one(n - 1) : ${g}; }`, "providers: [one(1)]"],
      [`const o = { ...o, providers: [${g}] };\n@Module(o) class N {}`, "imports: [N]"],
      [`@Module({ imports: [forwardRef(() => N)], providers: [${g}] }) class N {}`, "imports: [N]"],
    ];
    for (const [code, module] of cases) {
      const files = app(`${G}\n${code}\n${A}`, { module: `controllers: [A], ${module}` });
      expect([code, codeOf(files).sent.includes("OWN")]).toEqual([code, true]);
    }
    // Nothing can be found in these.
    const places = `const all = [{ path: "x", module: AppModule, children: all }];`;
    const router = {
      head: `import { RouterModule } from "@nestjs/core";`,
      module: "controllers: [A], imports: [RouterModule.register(all)]",
    };
    expect(read(app(`${places}\n${A}`, router)).routes).toEqual(["GET /x/a"]);
    const twice = `function a() { return b(); }\nfunction b() { return a(); }`;
    expect(
      read(app(`${twice}\n${A}`, { module: "controllers: [A], providers: a(), imports: [a()]" })).routes,
    ).toEqual(["GET /a"]);
    const paths = `const paths = ["a", ...paths];\n@Controller(paths) class A { @Get() a() {} }`;
    expect(read(app(paths)).routes).toEqual(["GET /a"]);
    const open = `const open = ["a", ...open]; app.setGlobalPrefix("api", { exclude: open });`;
    expect(read(app(A, { setup: open }))).toEqual({ routes: [], notes: ["app.ts:6"] });
  });
  it("of a class that is too long to be sent it is still shown how it starts", () => {
    const other = `other() { return "${"x".repeat(MAX_CODE)}"; }`;
    const code = `@UseGuards(Own) @Controller("a") class A { @Get() a() {} ${other} }\nclass Own { canActivate() { return "OWN"; } }`;
    const { sent, notShown } = codeOf(app(code));
    expect(sent).toContain(`@UseGuards(Own) @Controller("a") class A {`);
    expect(sent).toContain(`"OWN"`);
    expect(notShown).toEqual([]);
  });
  it("one that is in the way of every route comes after what the route itself calls", () => {
    // Together they are too long for one question. What is left out is the check that is furthest away.
    const long = (name: string, end = "") =>
      `function ${name}(x) {\n${"  step(x, 'a line of this helper');\n".repeat(140)}  ${end}\n}\n`;
    const code = `${long("find", "return 'OWN';")}${long("deep", "return 'DEEP';")}class G { canActivate(user) { return deep(user); } }\n@Controller("a") class A { @UseGuards(G) @Get() a() { return find(1); } }`;
    const { sent, notShown } = codeOf(app(code));
    expect(sent).toContain("OWN");
    expect(sent).toContain("canActivate(user)");
    expect(sent).not.toContain("DEEP");
    expect(notShown).toEqual(["deep"]);
  });
  it("what does not ask who somebody is comes last", () => {
    const body = (word: string) => `(req, res, next) {\n${`  step(req, '${word}');\n`.repeat(200)}\n}`;
    const signed = `function signed${body("session")}\n`;
    const setup = "app.use(redirect); app.use(signed);";
    const { sent, notShown } = codeOf(app(`function redirect${body("language")}\n${signed}${A}`, { setup }));
    expect(sent).toContain("'session'");
    expect(sent).not.toContain("'language'");
    expect(notShown).toEqual(["redirect"]);
    // A class that only names somebody in another place does not ask either.
    const Page = `class Page { constructor(users: Users) {} use${body("language")} }\n`;
    const page = codeOf(
      app(`${Page}${signed}${A}`, { setup })
        .replace(
          "class AppModule {}",
          `class AppModule { configure(consumer) { consumer.apply(Page).forRoutes("*"); } }`,
        )
        .replace("app.use(redirect);", ""),
    );
    expect(page.sent).toContain("'session'");
    expect(page.sent).not.toContain("'language'");
  });
  it("a guard of the app does not, whatever is in it, nor does a line about a package's check", () => {
    // Many small pieces, so that nothing is left for what comes last.
    const many = Array.from({ length: 500 }, (_, i) => `const s${i} = () => ${i};`).join("\n");
    const calls = Array.from({ length: 500 }, (_, i) => `s${i}()`).join();
    const code = `${many}\nfunction all() { return [${calls}]; }\nclass Hours { canActivate() { return "OPEN"; } }\nclass Days { canActivate() { return "DAYS"; } }\nclass Times { intercept() { return "TIMES"; } }\n@Controller("a") class A { @Get() a() { return all(); } }`;
    const setup =
      "app.useGlobalGuards(new Hours()); app.use(passport.initialize()); app.use(other); app.useGlobalInterceptors(new Times());";
    const head = `import passport from "passport"; const other = () => "OTHER";`;
    const module =
      "controllers: [A], providers: [{ provide: APP_GUARD, useClass: Days }, { provide: APP_INTERCEPTOR, useClass: Times }]";
    const files = app(code, { setup, head, module }).replace(
      "class AppModule {}",
      `class AppModule { configure(consumer) { const set = consumer.apply(other); set.forRoutes("*"); } }`,
    );
    const { sent, notShown } = codeOf(files);
    expect(sent).toMatch(/"OPEN"[\s\S]*"DAYS"/);
    expect(sent).toContain("passport.initialize()");
    expect(sent).toContain(`set.forRoutes("*")`);
    expect(sent).not.toMatch(/"OTHER"|"TIMES"/);
    const last = ["other", "{ provide: APP_INTERCEPTOR, useClass: Times }", "new Times()"];
    expect(notShown.filter((n) => !/^s\d+$/.test(n))).toEqual(last);
  });
});

describe("what Nest puts in the place of a name", () => {
  const route = `@Controller("a") class A { constructor(private readonly orders: Orders) {} @Get(":id") a(@Param("id") id) { return this.orders.find(id); } }`;
  const at = "/a/{id}";
  it("a class: only the method that is called, and not one with that name of another class", () => {
    const code = `@Injectable() class Orders { constructor(private db: Db, private mail: Mail) {} find(id) { return this.db.one("FOUND", id); } close() { return "NOT_ASKED"; } }\n@Injectable() class Db { one() { return "ONE"; } find() { return "NOT_THIS"; } }\n@Injectable() class Users { find() { return "NOT_THIS"; } }\n${route}`;
    const { sent, notShown } = codeOf(app(code), at);
    expect(sent).toMatch(/constructor\(private db: Db, \) \{\}[\s\S]*FOUND[\s\S]*ONE/);
    expect(sent).not.toMatch(/NOT_ASKED|NOT_THIS|Mail/);
    expect(notShown).toEqual([]);
  });
  it.each<[string, string, string[]]>([
    ["its own", "this.orders.find()", ["OWN_FIND"]],
    ["the one it extends, when it has none", "this.orders.check()", ["BASE_CHECK"]],
    ["the one above", "this.orders.up()", ["OWN_UP", "BASE_UP"]],
    ["not a static one", "this.orders.make()", ["BASE_MAKE"]],
    ["only a static one, for the class itself", "Orders.make()", ["OWN_MAKE"]],
    ["a static one that is further up", "Later.make()", ["OWN_MAKE"]],
    ["not one of a class that extends it", "[Orders.make(), Last.x]", ["OWN_MAKE"]],
  ])("of what several classes have, the nearest: %s", (_name, call, are) => {
    const code = `class Base { static find() { return "BASE_STATIC"; } find() { return "BASE_FIND"; } check() { return "BASE_CHECK"; } up() { return "BASE_UP"; } make() { return "BASE_MAKE"; } }\n@Injectable() class Orders extends Base { find() { return "OWN_FIND"; } up() { return ["OWN_UP", super.up()]; } static make() { return "OWN_MAKE"; } }\nclass Later extends Orders { find() { return "BELOW_FIND"; } }\nclass Last extends Orders { static make() { return "BELOW_MAKE"; } static x = 1; }\n@Controller("a") class A { constructor(private orders: Orders) {} @Get() a() { return ${call}; } }`;
    const { sent } = codeOf(app(code));
    expect([...sent.matchAll(/"([A-Z]+_[A-Z]+)"/g)].map((m) => m[1]).sort()).toEqual(are.sort());
  });
  it.each<[string, string, string]>([
    ["a word", `@Inject("ORDERS") private orders: Shop`, `{ provide: "ORDERS", useClass: SqlOrders }`],
    ["a name for a word", `@Inject(ORDERS) private orders: Shop`, `{ provide: ORDERS, useClass: SqlOrders }`],
    ["a class that is only half written", `private orders: Half`, `{ provide: Half, useClass: SqlOrders }`],
    [
      "a function that makes it",
      `@Inject(ORDERS) private orders: Shop`,
      `{ provide: ORDERS, useFactory: () => new SqlOrders() }`,
    ],
    ["another class for this one", `private orders: Plain`, `{ provide: Plain, useClass: SqlOrders }`],
  ])("%s that a module gives a meaning", (_name, param, provider) => {
    const code = `const ORDERS = Symbol("x");\ninterface Shop { find(id); }\nabstract class Half { abstract find(id); }\n@Injectable() class Plain { find(id) { return 1; } }\n@Injectable() class SqlOrders implements Shop { find(id) { return "IN_SQL"; } }\n@Injectable() class Users { find() { return "NOT_THIS"; } }\n@Controller("a") class A { constructor(${param}) {} @Get(":id") a(@Param("id") id) { return this.orders.find(id); } }`;
    const { sent, notShown } = codeOf(
      app(code, { module: `controllers: [A], providers: [${provider}]` }),
      at,
    );
    expect(sent).toContain("IN_SQL");
    expect(notShown).toEqual([]);
  });
  it("of a class that is written with all the ways to make one", () => {
    const code = `@Injectable() class Orders { find() { return "FOUND"; } }\n@Injectable() class Users { find() { return "NOT_THIS"; } }\n@Controller("a") class A { constructor(orders: Orders); constructor(private orders: Orders, most?: number) {} @Get() a() { return this.orders.find(); } }`;
    const { sent, notShown } = codeOf(app(code));
    expect(sent).toContain("FOUND");
    expect(sent).not.toContain("NOT_THIS");
    expect(notShown).toEqual([]);
  });
  it("on a field instead of in the constructor", () => {
    const code = `@Injectable() class Orders { find() { return "FOUND"; } }\n@Controller("a") class A { @Inject() private orders: Orders; @Inject("X") private x: Shop; @Get() a() { return this.orders.find(); } }`;
    const { sent, notShown } = codeOf(app(code));
    expect(sent).toContain("FOUND");
    expect(sent).not.toContain('@Inject("X")'); // nobody asks for it
    expect(notShown).toEqual([]);
  });
  it.each<[string, string, string]>([
    ["with a type of the app's own", "Shop", "useClass: SqlOrders"],
    ["with a type of a package", "Theirs", "useClass: SqlOrders"],
    ["with what we cannot tell, so all with that name come along", "Theirs", "useFactory: () => pick()"],
  ])("a word on a field, %s", (_name, type, by) => {
    const code = `interface Shop { find(); }\n@Injectable() class SqlOrders { find() { return "IN_SQL"; } }\nfunction pick() { return x ? new SqlOrders() : y; }\n@Controller("a") class A { @Inject("ORDERS") private orders: ${type}; @Get() a() { return this.orders.find(); } find() { return "BY_NAME"; } }`;
    const module = `controllers: [A], providers: [{ provide: "ORDERS", ${by} }]`;
    const { sent } = codeOf(app(code, { module, head: `import { Theirs } from "a-package";` }));
    expect(sent).toContain("IN_SQL");
    expect(sent.includes("BY_NAME")).toBe(by.endsWith("pick()"));
  });
  it("what a module is given and passes on to its guard, such as where that does not count", () => {
    const code = `@Injectable() class G { constructor(@Inject("OPEN") private open) {} canActivate(c) { return this.open.includes(c.path); } }\n@Module({}) class AuthModule { static with(open) { return { module: AuthModule, providers: [{ provide: "OPEN", useValue: open }, { provide: APP_GUARD, useClass: G }] }; } }\n${A}`;
    const module = `controllers: [A], imports: [AuthModule.with(["/a"])]`;
    const { sent, notShown } = codeOf(app(code, { module }));
    expect(sent).toContain(`AuthModule.with(["/a"])`);
    expect(notShown).toEqual([]);
  });
  it("a word that no module gives a meaning, by its type", () => {
    const code = `@Injectable() class Orders { find() { return "FOUND"; } }\n@Controller("a") class A { constructor(@Inject("GONE") private orders: Orders) {} @Get() a() { return this.orders.find(); } }`;
    expect(codeOf(app(code)).sent).toContain("FOUND");
  });
  it.each<[string, string, boolean]>([
    ["another class", "useClass: SqlOrders", false],
    ["one that is made", "useValue: new SqlOrders()", false],
    ["a function that makes one", "useFactory: () => new SqlOrders()", false],
    ["what we cannot tell, so all with that name come along", "useFactory: () => pick()", true],
  ])("in the place of a class: %s", (_name, by, isByName) => {
    const code = `@Injectable() class Plain { find() { return "PLAIN"; } }\n@Injectable() class SqlOrders { find() { return "IN_SQL"; } }\nfunction pick() { return x ? new SqlOrders() : y; }\n@Controller("a") class A { constructor(private orders: Plain) {} @Get() a() { return this.orders.find(); } find() { return "BY_NAME"; } }`;
    const { sent } = codeOf(
      app(code, { module: `controllers: [A], providers: [{ provide: Plain, ${by} }]` }),
    );
    expect(sent).toContain("IN_SQL");
    expect(sent.includes("BY_NAME")).toBe(isByName);
  });
  it("what a class leaves to those that extend it", () => {
    const code = `class Half { run() { return this.find(); } }\n@Injectable() class Orders extends Half { find() { return "FOUND"; } }\n@Controller("a") class A { constructor(private orders: Orders) {} @Get() a() { return this.orders.run(); } }`;
    expect(codeOf(app(code)).sent).toContain("FOUND");
  });
  const get = (body: string, members = "", of = "", args = `@Param("id") id`) =>
    `@Injectable() class Orders { find(id) { return "FOUND"; } }\n@Controller("a") class A ${of} { ${members} @Get(":id") a(${args}) { ${body} } find() { return "BY_NAME"; } }`;
  it.each<[string, string]>([
    ["a field", get("return this.orders.find(id);", "@Inject() private orders: Orders;")],
    [
      "what the class above keeps",
      `class Base { constructor(protected orders: Orders) {} }\n${get("return this.orders.find(id);", "constructor(orders) { super(orders); }", "extends Base")}`,
    ],
    ["a variable with a type", get("const o: Orders = make(); return o.find(id);")],
    ["a variable that is made here", get("const o = new Orders(); return o.find(id);")],
    ["a parameter", get("return o.find(id);", "", "", `@Param("id") id, o: Orders`)],
  ])("only its own member, for %s", (_name, code) => {
    const { sent } = codeOf(app(code), at);
    expect(sent).toContain("FOUND");
    expect(sent).not.toContain("BY_NAME");
  });
  it.each<[string, string, boolean]>([
    ["a text", "string", false],
    ["a class of a package", "Repository<Order>", false],
    ["a type in a package", "Prisma.OrderDelegate", false],
    ["a type of the app's own that is not there", "Gone", true],
  ])("a member of %s", (_name, type, isByName) => {
    const head = `import { Repository } from "typeorm"; import { Prisma } from "@prisma/client"; import { Gone } from "./gone";`;
    const { sent } = codeOf(app(get("return id.find();", "", "", `@Param("id") id: ${type}`), { head }), at);
    expect(sent.includes("BY_NAME")).toBe(isByName);
  });
  it("what no module gives is named, unless a package has it", () => {
    const code = `abstract class Half { abstract find(); }\ninterface Shop {}\n@Controller("a") class A { constructor(@Inject("GONE") private gone: Shop, private half: Half, @Inject("QUEUE") private queue: ClientProxy, @Inject(config.KEY) private conf: Shop, private repo: Repository<Shop>) {} @Get() a() { return this.gone.x(this.half.find(), this.queue.send(), this.conf.y, this.repo.z()); } }`;
    const head = `import { ClientProxy } from "@nestjs/microservices"; import { Repository } from "typeorm"; import config from "./config";`;
    const { notShown } = codeOf({
      "app.ts": app(code, { head }),
      "config.ts": "export default registerAs('x', () => ({}));",
    });
    expect(notShown.sort()).toEqual(["gone", "half"]);
  });
  it("a class that the app makes itself is not asked for anything", () => {
    const code = `class Refused extends Error { constructor(private readonly half: Half) { super(); } }\nabstract class Half {}\n@Controller("a") class A { @Get() a() { throw new Refused(1); } }`;
    expect(codeOf(app(code)).notShown).toEqual([]);
  });

  it("a command goes to the class that says that it handles it", () => {
    const handler = (of: string, mark: string) =>
      `class ${of} { constructor(readonly id) {} }\n@CommandHandler(${of}) class Do${of} { execute(command) { return "${mark}"; } other() { return "NOT_ASKED"; } }\n`;
    const code = `${handler("Close", "CLOSED")}${handler("Open", "OPENED")}@Controller("a") class A { constructor(private bus: CommandBus) {} @Post() a() { return this.bus.execute(new Close(1)); } }`;
    const head = `import { CommandBus, CommandHandler } from "@nestjs/cqrs";`;
    const { sent, notShown } = codeOf(app(code, { head }), "/a", "POST");
    expect(sent).toContain("CLOSED");
    expect(sent).not.toMatch(/OPENED|NOT_ASKED/);
    expect(notShown).toEqual([]);
    const without = code.replace("@CommandHandler(Close)", "@About(Close)");
    expect(codeOf(app(without, { head }), "/a", "POST").notShown).toEqual(["Close"]);
  });

  const strategy = (name: string, base: string) =>
    `@Injectable() class ${name} extends PassportStrategy(${base}) { validate(pass) { return "BY_${name}"; } }\n`;
  const passport = `import { AuthGuard, PassportStrategy } from "@nestjs/passport"; import { Strategy } from "passport-jwt"; import { Strategy as Local } from "passport-local"; import { Strategy as Http } from "passport-http-bearer";`;
  it.each<[string, string, string]>([
    ["its name", `AuthGuard("jwt")`, "Jwt"],
    ["another name than its package has", `AuthGuard("again")`, "Again"],
    ["the name its package has", `AuthGuard("local")`, "Local2"],
    ["a part of the name of its package", `AuthGuard("bearer")`, "Bearer"],
    ["a list", `AuthGuard(["jwt"])`, "Jwt"],
    ["a class of the app's own", `Own`, "Jwt"],
  ])("a sign-in check goes to its strategy, by %s", (_name, on, is) => {
    const code = `${strategy("Jwt", `Strategy, "jwt"`)}${strategy("Again", `Strategy, "again"`)}${strategy("Local2", "Local")}${strategy("Bearer", "Http")}class Own extends AuthGuard("jwt") {}\n@Controller("a") class A { @UseGuards(${on}) @Get() a() {} }`;
    const { sent, notShown } = codeOf(app(code, { head: passport }));
    expect([...sent.matchAll(/BY_(\w+)/g)].map((m) => m[1])).toEqual([is]);
    expect(notShown).toEqual([]);
  });
  it.each<[string, string, string[], boolean]>([
    ["of those that are there, none", `AuthGuard("saml")`, [], true],
    ["one of the two it asks for", `AuthGuard(["saml", "jwt"])`, ["Jwt"], true],
    ["the usual one, so any", `AuthGuard()`, ["Jwt", "Other"], false],
    ["one that we cannot read, so any", `AuthGuard(process.env.HOW)`, ["Jwt", "Other"], false],
  ])("a sign-in check that finds %s", (_name, on, are, isMissing) => {
    const code = `${strategy("Jwt", `Strategy, "jwt"`)}${strategy("Other", `Strategy, "other"`)}@Injectable() class No extends Made(Strategy, "saml") { validate() { return "BY_No"; } }\n@Controller("a") class A { @UseGuards(${on}) @Get() a() {} }`;
    const { sent, notShown } = codeOf(app(code, { head: passport }));
    expect([...sent.matchAll(/BY_(\w+)/g)].map((m) => m[1])).toEqual(are);
    expect(notShown).toEqual(isMissing ? [on] : []);
  });
  it("and one that is only put in its list later counts as well", () => {
    // As a public app from GitHub has it: with `public` nobody has to sign in.
    const Way = `const Way = (options) => {\n  const ways = ["jwt"];\n  if (options?.public) ways.push("public");\n  return AuthGuard(ways);\n};\n`;
    const code = `${strategy("Jwt", `Strategy, "jwt"`)}${strategy("Public", `Strategy, "public"`)}${Way}@Controller("a") class A { @UseGuards(Way()) @Get() a() {} }`;
    const { sent, notShown } = codeOf(app(code, { head: passport }));
    expect(sent).toContain("BY_Jwt");
    expect(sent).toContain("BY_Public");
    expect(notShown).toEqual([]);
  });
  it.each<[string, string]>([
    ["its own name", `Strategy, process.env.NAME`],
    ["the one its package gives it", `Local`],
  ])("and one where we cannot tell %s, only when no other is it", (_name, base) => {
    const code = (on: string) =>
      `${strategy("Jwt", `Strategy, "jwt"`)}${strategy("Unsure", base)}@Controller("a") class A { @UseGuards(AuthGuard("${on}")) @Get() a() {} }`;
    const by = (on: string) => codeOf(app(code(on), { head: passport })).sent.match(/BY_(\w+)/g);
    expect(by("basic")).toEqual(["BY_Unsure"]);
    expect(by("jwt")).toEqual(["BY_Jwt"]);
  });
});

describe("only the code of this route", () => {
  it("not the other methods of its class, unless it calls them", () => {
    const code = `@Controller("a") class A { @Get() a() { return this.own() + this.b(); } @Post() b() { return "CALLED"; } @Put() c() { return "NOT_THIS"; } own() { return "OWN"; } unused() { return "NOT_THIS"; } }`;
    const { sent } = codeOf(app(code));
    expect(sent).toMatch(/CALLED[\s\S]*OWN/);
    expect(sent).not.toContain("NOT_THIS");
  });
  it("not the modules, nor how the app is made", () => {
    const { sent } = codeOf(
      app(`${A}\nfunction x() { return app; }`, {
        setup: "app.useGlobalGuards(new G(app));",
        head: "class G { canActivate() {} }",
      }),
    );
    expect(sent).not.toMatch(/@Module|NestFactory\.create/);
  });
  it("of a list of values only the one that is used", () => {
    const code = `enum Right { See = "see", Other = "NOT_THIS" }\nconst limits = { most: 5, other: "NOT_THIS", deep: { a: 1 } };\n@Controller("a") class A { @Get() a() { return [Right.See, limits.most, limits.deep.a]; } }`;
    const { sent } = codeOf(app(code));
    expect(sent).toMatch(/See = "see"[\s\S]*most: 5[\s\S]*deep: \{ a: 1 \}/);
    expect(sent).not.toContain("NOT_THIS");
  });
  it("and all of it when the list is used as a whole", () => {
    const code = `const limits = { most: 5, other: "ALL" };\n@Controller("a") class A { @Get() a() { return [limits.most, Object.keys(limits)]; } }`;
    expect(codeOf(app(code)).sent).toContain("ALL");
  });
  it("what only describes an answer goes without a word when it does not fit, and Swagger's page is not followed", () => {
    const long = `class Answer { ${"a_long_field_of_the_answer: string;\n".repeat(400)} }\nclass Documented { x = "NOT_THIS"; }\n`;
    const code = `${long}@Controller("a") class A { @Get() @ApiResponse({ type: Documented }) a(): Answer { return "OWN"; } }`;
    const { sent, notShown } = codeOf(app(code, { head: `import { ApiResponse } from "@nestjs/swagger";` }));
    expect(sent).toContain("OWN");
    expect(sent).not.toMatch(/a_long_field|NOT_THIS/);
    expect(notShown).toEqual([]);
  });
  it.each<[string, string, boolean]>([
    ["only of Swagger's", "applyDecorators(ApiResponse({ type: Documented }), ApiTags(words.join()))", false],
    ["also of a guard", "applyDecorators(ApiTags(), UseGuards(G))", true],
    ["also of what is not there", "applyDecorators(ApiTags(), gone())", true],
    ["also of a mark that it leaves by hand", "[ApiTags(), Reflect.defineMetadata(1, 2, G)][0]", true],
  ])("one of the app's own decorators that is made %s", (_name, made, isShown) => {
    const code = `const words = ["DOCS"];\nclass Documented {}\nclass G { canActivate() { return 1; } }\nfunction Own() { return ${made}; }\n@Controller("a") class A { @Own() @Get() a() {} }`;
    const { sent } = codeOf(app(code, { head: `import { ApiResponse, ApiTags } from "@nestjs/swagger";` }));
    expect(sent).toContain("@Own()");
    expect(sent.includes("function Own")).toBe(isShown);
    expect(sent).not.toMatch(/DOCS|class Documented/);
  });
  it("what a class does when the app starts comes after the check that is as near", () => {
    const long = `/* ${"x".repeat(3400)} */`;
    const code = (made: string) =>
      `class Base { constructor(private repo: Repo) { ${made} } owns() { ${long} return "OWNS"; } }\n@Injectable() class Orders extends Base { find() { ${long} return this.owns(); } }\n@Controller("a") class A { constructor(private orders: Orders) {} @Get() a() { return this.orders.find(); } }`;
    const { sent, notShown } = codeOf(app(code(`setup(${long});`)));
    expect(sent).toContain("OWNS");
    expect(notShown).toEqual(["constructor of Base"]);
    // One that does nothing is not worth a word.
    expect(codeOf(app(code(""))).sent).not.toContain("Repo");
  });
  it("of a table not what it is related to", () => {
    const code = `@Entity() class Order { @Column() total; @ManyToOne(() => User) user: User; }\n@Entity() class User { @Column() secret; }\n@Controller("a") class A { constructor(@InjectRepository(Order) private repo: Repository<Order>) {} @Get() a() { return this.repo.find(); } }`;
    const head = `import { Column, Entity, ManyToOne, Repository } from "typeorm"; import { InjectRepository } from "@nestjs/typeorm";`;
    const { sent } = codeOf(app(code, { head }));
    expect(sent).not.toContain("secret");
  });
  it("a line that imports only what is shown below is left out, and one that says more is not", () => {
    const got = codeOf({
      "app.ts": app(`${A.replace("return [];", "return [same(), renamed(), out(), all.x()];")}`, {
        head: `\nimport { same } from "./b";\nimport { first as renamed } from "./b";\nimport { out } from "a-package";\nimport * as all from "./b";\nimport { of } from "rxjs";`,
      }),
      "b.ts": `export const same = () => "SAME";\nexport const first = () => "FIRST";\nexport const x = () => "X";`,
    });
    expect(got.sent).toMatch(
      /first as renamed[\s\S]*from "a-package"[\s\S]*\* as all[\s\S]*SAME[\s\S]*FIRST[\s\S]*X/,
    );
    expect(got.sent).not.toMatch(/import \{ same \}|rxjs|@nestjs/);
  });
  it("only a change in the code of the route changes its mark", () => {
    const code = (guard = "1", other = "1") =>
      app(
        `class G { canActivate() { return ${guard}; } }\n@Controller("a") class A { @UseGuards(G) @Get() a() {} @Post() b() { return ${other}; } }`,
      );
    const { hash } = codeOf(code());
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(codeOf(code("1", "2")).hash).toBe(hash);
    expect(codeOf(code("2")).hash).not.toBe(hash);
    expect(
      codeOf(
        app(`class A2 {}\n${A}`, {
          module: "controllers: [A], imports: [Gone]",
          head: `import { Gone } from "./gone";`,
        }),
      ).hash,
    ).toBeNull();
  });
});

describe("what a route asks for", () => {
  const CHECKED = "app.useGlobalPipes(new ValidationPipe());";
  const LIBS = `import { IsInt, IsOptional, IsString, ValidateIf } from "class-validator"; import { IntersectionType, OmitType, PartialType, PickType } from "@nestjs/mapped-types"; import { createZodDto, ZodValidationPipe } from "nestjs-zod"; import { z } from "zod";`;
  const NEW = `class New { @IsInt() product: number; @IsString() @IsOptional() note?: string; @IsInt() count = 1; bare: string; static x = 1; }\n`;
  const inputs = (
    args: string,
    { code = NEW, body = "", setup = CHECKED, method = "Post", on = "", more = "", module = "" } = {},
  ) => {
    const got = codeOf(
      app(`${code}@Controller("a") class A ${more} { ${on} @${method}() a(${args}) { ${body} } }`, {
        setup,
        head: LIBS,
        module: `controllers: [A], providers: [${module}]`,
      }),
      "/a",
      method.toUpperCase(),
    ).inputs;
    return `${got.inputs.map((i) => `${i.name} ${i.need}`).join(", ")}${got.unclear ? " unclear" : ""}`;
  };
  const FULL = "product needed, note optional, count optional, bare expected";
  it.each<[string, string, Parameters<typeof inputs>[1]?, string?]>([
    ["a class", "@Body() x: New"],
    ["a class it extends", "@Body() x: More", { code: `${NEW}class More extends New {}\n` }],
    ["a pipe on the class", "@Body() x: New", { setup: "", code: `${NEW}@UsePipes(new ValidationPipe())\n` }],
    ["a pipe on the parameter", "@Body(new ValidationPipe()) x: New", { setup: "" }],
    [
      "a pipe on the class above",
      "@Body() x: New",
      { setup: "", code: `${NEW}@UsePipes(ValidationPipe) class Base {}\n`, more: "extends Base" },
    ],
    ["a pipe on the method", "@Body() x: New", { setup: "", on: "@UsePipes(new ValidationPipe())" }],
    [
      "a pipe of the module",
      "@Body() x: New",
      { setup: "", module: "{ provide: APP_PIPE, useClass: ValidationPipe }" },
    ],
    [
      "what is no pipe, though it is given one",
      "@Body() x: New",
      {
        setup: "",
        on: "@Mark(new ValidationPipe())",
        module: "{ provide: APP_INTERCEPTOR, useClass: ValidationPipe }",
      },
      "product expected, note optional, count optional, bare expected",
    ],
    [
      "a pipe of the app's own",
      "@Body(Check) x: New",
      { setup: "", code: `${NEW}class Check extends ValidationPipe {}\n` },
    ],
    [
      "one of those that is made here",
      "@Body(new Check()) x: New",
      { setup: "", code: `${NEW}class Check extends ValidationPipe {}\n` },
    ],
    ["a class, also when the code hands it on whole", "@Body() x: New", { body: "save({ data: x });" }],
    [
      "no pipe: nothing refuses a call without it",
      "@Body() x: New",
      { setup: "" },
      "product expected, note optional, count optional, bare expected",
    ],
    [
      "another pipe",
      "@Body(new Trim()) x: New",
      { setup: "", code: `${NEW}class Trim {}\n` },
      "product expected, note optional, count optional, bare expected",
    ],
    [
      "all of it may be missing",
      "@Body() x: P",
      { code: `${NEW}class P extends PartialType(New) {}\n` },
      "product optional, note optional, count optional, bare optional",
    ],
    [
      "some of it",
      "@Body() x: P",
      { code: `${NEW}class P extends PickType(New, ["product", "note"] as const) {}\n` },
      "product needed, note optional",
    ],
    [
      "some of it, by its type",
      '@Body() x: Pick<New, "product" | "note">',
      {},
      "product needed, note optional",
    ],
    [
      "all but some that we cannot name",
      "@Body() x: P",
      { code: `${NEW}class P extends OmitType(New, namesOf(Old)) {}\n` },
      " unclear",
    ],
    [
      "all but some",
      "@Body() x: P",
      { code: `${NEW}class P extends OmitType(New, ["note", "count", "bare"]) {}\n` },
      "product needed",
    ],
    [
      "two together",
      "@Body() x: P",
      {
        code: `${NEW}class Two { @IsInt() two }\nclass P extends IntersectionType(PickType(New, ["product"]), Two) { @IsInt() own }\n`,
      },
      "product needed, two needed, own needed",
    ],
    [
      "what a condition decides",
      "@Body() x: C",
      { code: "class C { @ValidateIf((o) => o.y) @IsInt() x: number; }\n" },
      "x optional",
    ],
    [
      "a question mark that the check does not know",
      "@Body() x: C",
      { code: "class C { @IsInt() x?: number; }\n" },
      "x needed",
    ],
    [
      "a check of the app's own that may be told so",
      "@Body() x: C",
      {
        code: "const Text = (o) => applyDecorators(IsString(), o ? IsOptional() : undefined);\nclass C { @Text({ optional: true }) x: string; }\n",
      },
      "x expected",
    ],
    [
      "what is only for a page with documentation",
      "@Body() x: C",
      { code: "class C { @ApiProperty() @Type(() => Number) x: number; }\n" },
      "x expected",
    ],
    ["a type", "@Body() x: T", { code: "type T = { a: string; b?: number };\n" }, "a expected, b optional"],
    ["a type with any name", "@Body() x: { [name: string]: string }", {}, " unclear"],
    [
      "an interface on one that is not there",
      "@Body() x: T",
      { code: "interface T extends Gone { a: string }\n" },
      " unclear",
    ],
    [
      "an interface on another",
      "@Body() x: T",
      { code: "interface S { a: string }\ninterface T extends S { b?: number }\n" },
      "a expected, b optional",
    ],
    [
      "a type that is put together",
      "@Body() x: Partial<S> & Omit<T, 'c'>",
      { code: "type S = { a: string };\ntype T = { b: string; c: string };\n" },
      "a optional, b expected",
    ],
    [
      "a Zod class",
      "@Body() x: Z",
      { code: "class Z extends createZodDto(z.object({ a: z.string(), b: z.string().optional() })) {}\n" },
      "a needed, b optional",
    ],
    [
      "a Zod class without a pipe",
      "@Body() x: Z",
      { setup: "", code: "class Z extends createZodDto(z.object({ a: z.string() })) {}\n" },
      "a expected",
    ],
    [
      "a pipe with a Zod object",
      "@Body(new ZodValidationPipe(S)) x: any",
      { setup: "", code: "const S = z.object({ a: z.string() });\n" },
      "a needed",
    ],
    [
      "a schema in the decorator",
      "@Body({ schema: S }) x: any",
      { setup: "", code: "const S = z.object({ a: z.string() });\n" },
      "a needed",
    ],
    [
      "a decorator of another package says nothing",
      "@Theirs() x: New",
      { code: `import { Body as Theirs } from "another";\n${NEW}` },
      "",
    ],
    [
      "the type of a Zod object",
      "@Body() x: T",
      { setup: "", code: "const S = z.object({ a: z.string() });\ntype T = z.infer<typeof S>;\n" },
      "a expected",
    ],
    [
      "one by its name",
      `@Body("reason") x: string, @Body("count", ParseIntPipe) n: number`,
      {},
      "reason expected, count needed",
    ],
    [
      "one by its name, that the code refuses without",
      `@Body("reason") x?: string`,
      { body: "if (!x) throw new Error();" },
      "reason needed",
    ],
    ["one that may be missing", `@Body("reason") x?: string`, {}, "reason optional"],
    ["one with a usual value", `@Body("reason") x = "none"`, {}, "reason optional"],
    ["a type that a package makes", "@Body() x: Prisma.OrderCreateInput", {}, " unclear"],
    ["part of a type that cannot be read", "@Body() x: New & Gone", {}, " unclear"],
    [
      "no type: what the code reads",
      "@Body() x: any",
      { body: "if (!x.a) throw 1; use(x.b);" },
      "a needed, b expected",
    ],
    ["no type, handed on whole", "@Body() x: any", { body: "save({ data: x });" }, " unclear"],
    ["no type, handed on under its own name", "@Body() body", { body: "save({ body });" }, " unclear"],
    ["no type, put into an object of a class", "@Body() x", { body: "return new Order(x);" }, " unclear"],
    ["taken apart at once", "@Body() { a, b = 1 }: any", { body: "use(a);" }, "a expected, b optional"],
  ])("in the body: %s", (_name, args, more, is = FULL) => {
    expect(inputs(args, more)).toBe(is);
  });
  it.each<[string, string, Parameters<typeof inputs>[1], string]>([
    ["one", `@Query("page") page?: string`, {}, "page optional"],
    ["one that must be a number", `@Query("page", ParseIntPipe) page: number`, {}, "page needed"],
    [
      "one with a usual value",
      `@Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number`,
      {},
      "page optional",
    ],
    [
      "one that may be missing for its pipe",
      `@Query("page", new ParseIntPipe({ optional: true })) page?: number`,
      {},
      "page optional",
    ],
    ["one that the code refuses without", `@Query("q") q: string`, { body: "if (!q) throw 1;" }, "q needed"],
    [
      "a class",
      "@Query() x: F",
      { code: "class F { @IsString() q: string; @IsOptional() page?: number; plain: string }\n" },
      "q needed, page optional, plain optional",
    ],
    [
      "no type: what the code reads",
      "@Query() x: any",
      { body: "return [x.a, x.b.c];" },
      "a optional, b optional",
    ],
    [
      "taken apart later",
      "@Query() x: any",
      { body: "const { a, b } = x; if (!a) throw 1;" },
      "a needed, b optional",
    ],
  ])("in the address: %s", (_name, args, more, is) => {
    expect(inputs(args, { ...more, method: "Get" })).toBe(is);
  });
  it("one that is looked for where Gatehouse does not send it is said", () => {
    const told = (verb: string, args: string) => {
      const code = `class C { @IsInt() id: number; @IsOptional() more: string; }\n@UsePipes(new ValidationPipe()) @Controller("a") class A { @${verb}() a(${args}) { return 1; } }`;
      return codeOf(app(code), "/a", verb.toUpperCase()).inputs.told?.map((t) => t.message);
    };
    expect(told("Post", "@Query() x: C")).toEqual([
      'Your app takes "id" from the address. With POST, Gatehouse sends every input in the request\'s body, so this tool cannot work yet.',
    ]);
    expect(told("Post", '@Query("no", ParseIntPipe) no: number')).toEqual([
      expect.stringContaining('takes "no" from'),
    ]);
    expect(told("Delete", "@Body() x: C")).toEqual([expect.stringContaining("With DELETE, Gatehouse sends")]);
    expect(told("Post", "@Body() x: C")).toBeUndefined();
    expect(told("Get", "@Query() x: C")).toBeUndefined();
  });
  it("who the customer is never is one, and other parameters are none", () => {
    expect(inputs(`@Param("id") id, @Headers("x") h, @Body("userId") u: string, @Body("a") a: string`)).toBe(
      "a expected",
    );
  });
  it("follows the body into the service, and does not mix up two methods with one name", () => {
    const code = `@Injectable() class Log { create(who, entry) { return entry.level; } }\n@Injectable() class Orders { create(who, order) { if (!order.items) throw 1; return this.repo.create(order.note); } repo; }\n@Controller("a") class A { constructor(private orders: Orders, private log: Log) {} @Post() create(@Body() body: any, @Query() q: any, @Who() user) { this.log.create(1, { level: 2 }); this.orders.list(q); return this.orders.create(user.name, body); } }`;
    const listed = code.replace("repo; }", "repo; list(filter) { return filter.status; } }");
    const { inputs: got, unclear } = codeOf(app(listed), "/a", "POST").inputs;
    expect(got.map((i) => `${i.name} ${i.need}`)).toEqual([
      "items needed",
      "note expected",
      "status optional",
    ]);
    expect(unclear).toBeUndefined();
  });
  it("does not read what a method takes that has the same name in the class it extends", () => {
    const code = `class Base { static create(made, from) { return new made(from.repo); } }\n@Injectable() class Orders extends Base { create(who, order) { return order.note; } }\n@Controller("a") class A { constructor(private orders: Orders) {} @Post() a(@Body() body: any) { return this.orders.create(1, body); } }`;
    expect(codeOf(app(code), "/a", "POST").inputs.inputs.map((i) => i.name)).toEqual(["note"]);
  });
});

describe("the sample NestJS shop", () => {
  const SAMPLE = join(import.meta.dirname, "../../../fixtures/samples/nest-shop");
  it("all seven operations, with the pass check at each that needs it, and one line that is reported", async () => {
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
    expect(got.notes).toMatchObject([{ file: "src/products/products.controller.ts", line: 11 }]);
    for (const c of got.workList.candidates) {
      const code = routeCode(c, got.files);
      const sent = code.ok ? code.files.map((f) => f.text).join("\n") : "";
      expect(sent.includes("Refuses a request without a valid customer pass")).toBe(
        c.path !== "/api/products",
      );
      expect(code.ok && code.notShown).toEqual([]);
      expect(codeHash(c, got.files)).toMatch(/^[0-9a-f]{64}$/);
    }
    const needs = Object.fromEntries(
      got.workList.candidates.map((c) => [
        `${c.method} ${c.path}`,
        inputsRead(c, got.files).inputs.map((i) => `${i.name} ${i.need}`),
      ]),
    );
    expect(needs["POST /api/orders"]).toEqual(["productId needed", "quantity needed"]);
    expect(needs["POST /api/orders/cancel"]).toEqual(["orderId needed"]);
    expect(needs["GET /api/products"]).toEqual(["category optional"]);
  });
});

describe("what is said about NestJS itself", () => {
  const pkg = (...names: string[]) =>
    JSON.stringify({ dependencies: Object.fromEntries(names.map((n) => [n, "1"])) });
  it("it can be read, so it is not among those that cannot", () => {
    expect(unreadFrameworks(asFiles({ "package.json": pkg("@nestjs/core", "express") }))).toEqual([]);
    expect(
      unreadFrameworks(asFiles({ "package.json": pkg("@nestjs/core", "@nestjs/graphql") })),
    ).toMatchObject([{ message: expect.stringContaining("GraphQL") }]);
  });
  it("without a route it says what was in the way", () => {
    const files = asFiles({
      "package.json": pkg("@nestjs/core"),
      "app.ts": app(A, { setup: "app.setGlobalPrefix(process.env.P);" }),
    });
    const { status, reason } = whyNoRoutes({ files, notes: nestApp(files).notes });
    expect(status).toBe("no_routes");
    expect(reason).toMatch(
      /This code uses NestJS, but its routes could not be followed\. app\.ts line 6: The start that all/,
    );
  });
});
