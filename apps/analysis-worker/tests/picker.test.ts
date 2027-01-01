/**
 * Which pieces of code go into one question, in what order, and what happens when it gets too long.
 *
 * What these tests prove:
 *   - what is near the route goes before what is further away, and before what only describes data
 *   - what does not fit is named, unless it only describes data
 *   - what nobody asks for stays behind, and what is asked for in an unusual way is found
 *   - it never gets longer than it may be, and it is written down with its line numbers and its gaps
 */
import { describe, expect, it } from "vitest";
import type { EvidenceFile } from "../src/analyse.js";
import { expressApp } from "../src/express.js";
import { fastifyApp } from "../src/fastify.js";
import { nestApp } from "../src/nest.js";
import { MAX_CODE, routeCode } from "../src/route-code.js";
import type { Candidate } from "../src/work-list.js";

type Files = Record<string, string>;
/** What is sent with `GET /a`, and what is named because it is missing. */
function sentOf(files: Files) {
  const all = Object.entries(files).map(
    ([path, text]): EvidenceFile => ({ path, text, bytes: text.length, scan: "clean", untrusted: true }),
  );
  const routes = [...expressApp(all).routes, ...fastifyApp(all).routes, ...nestApp(all).routes];
  const evidence = routes.find((r) => r.path === "/a" && r.method === "GET");
  if (!evidence) throw new Error(`no GET /a in ${routes.map((r) => r.path)}`);
  const code = routeCode({ method: "GET", path: "/a", evidence } as unknown as Candidate, all);
  if (!code.ok) throw new Error(code.reason);
  const sent = code.files.map((f) => f.text).join("\n");
  return { sent, notShown: code.notShown.map((n) => n.name), why: code.notShown.map((n) => n.why) };
}

const FROM_NEST = `import { Body, Controller, Get, Inject, Injectable, Module, Post, UseGuards, applyDecorators } from "@nestjs/common"; import { NestFactory } from "@nestjs/core";`;
/** A whole NestJS app. `route` is the only method of its controller that answers a call. */
const nest = (
  code: string,
  route: string,
  { takes = "", on = "", more = "", head = "", above = "", imports = "", providers = "" } = {},
) => ({
  "app.ts": `${FROM_NEST} ${head}
${code}
${above} @Controller("a") class A { constructor(${takes}) {} ${on} @Get() ${route} ${more} }
@Module({ controllers: [A], imports: [${imports}], providers: [${providers}] }) class AppModule {}
async function start() {
  const app = await NestFactory.create(AppModule);
  await app.listen(3000);
}
start();
`,
});
const express = (code: string, route: string) => ({
  "app.js": `import express from "express";\nconst app = express();\n${code}\napp.get("/a", (req, res) => { ${route} });\n`,
});

/** A text with a word to find it by. As it is, it takes more than half of the room: two of them do not fit. */
const text = (word: string, share = 0.55) => `"${word} ${"x".repeat(MAX_CODE * share)}"`;
const says = (name: string, share?: number) => `function ${name}() { return ${text(name, share)}; }`;
const textsIn = (sent: string) => [...sent.matchAll(/"(\w+) x+"/g)].map((m) => m[1]);

describe("when there is no room for both, the nearest goes first", () => {
  const Orders = `@Injectable() class Orders { find() { return ${text("find")}; } }`;
  it.each<[string, Files, string, string[]]>([
    [
      "what a service does, and not what another function of the route does",
      nest(`${Orders}\n${says("other")}`, "a() { other(); return this.orders.find(); }", {
        takes: "private orders: Orders",
      }),
      "find",
      ["other"],
    ],
    [
      "the same for a service of a service: that is no call in between",
      nest(
        `${Orders}\n@Injectable() class Shop { constructor(readonly orders: Orders) {} open() {} }\nfunction near() { return far(); }\n${says("far")}`,
        "a() { near(); return this.shop.orders.find(); }",
        { takes: "private shop: Shop" },
      ),
      "find",
      ["far"],
    ],
    [
      "the same when it is kept in a field",
      nest(`${Orders}\n${says("other")}`, "a() { other(); return this.orders.find(); }", {
        more: "@Inject() private orders: Orders;",
      }),
      "find",
      ["other"],
    ],
    [
      "but not what a function calls that is kept in a field",
      nest(
        `@Injectable() class Shop { list = () => far(); }\n${says("near")}\n${says("far")}`,
        "a() { return [this.shop.list(), near()]; }",
        { takes: "private shop: Shop" },
      ),
      "near",
      ["far"],
    ],
    [
      "what the class above a service does",
      nest(
        `@Injectable() class Users { all() { return far(); } }\n${says("far")}\nclass Base { owns() { return ${text("owns")}; } }\n@Injectable() class Shop extends Base { find() { return this.owns(); } }`,
        "a() { this.users.all(); return this.shop.find(); }",
        { takes: "private shop: Shop, private users: Users" },
      ),
      "owns",
      ["far"],
    ],
    [
      "what the route's own mark is made of",
      nest(
        `function Own() { return check(); }\n${says("check")}\n${says("find")}`,
        "a() { return find(); }",
        {
          on: "@Own()",
        },
      ),
      "check",
      ["find"],
    ],
    [
      "also when that mark is not called",
      nest(`const Own = check();\n${says("check")}\n${says("find")}`, "a() { return find(); }", {
        on: "@Own",
      }),
      "check",
      ["find"],
    ],
    [
      "but not what another mark is only given",
      nest(
        `function rule() { return check(); }\n${says("check")}\n${says("find")}`,
        "a() { return find(); }",
        {
          on: "@Is(rule)",
          head: `import { Is } from "is";`,
        },
      ),
      "find",
      ["check"],
    ],
    [
      "what the route calls, and not what carries out the command of a function before it",
      nest(
        `class Close {}\n@CommandHandler(Close) class DoClose { execute() { return ${text("execute")}; } }\nfunction close(bus) { return bus.execute(new Close()); }\n${says("find")}`,
        "a() { close(this.bus); return find(); }",
        {
          takes: "private bus: CommandBus",
          head: `import { CommandBus, CommandHandler } from "@nestjs/cqrs";`,
        },
      ),
      "find",
      ["execute"],
    ],
    [
      "what the route takes, and not what it says about its answer",
      nest(
        `class Answer { text = ${text("answer")}; }\nclass Close { note = ${text("close")}; }`,
        "a(@Body() body: Close) {}",
        { on: "@Gives(Answer)", head: `import { Gives } from "gives";` },
      ),
      "close",
      [],
    ],
    [
      "but what is called, and not what a function further on takes",
      nest(
        `class Wanted { note = ${text("wanted")}; }\nfunction find(by: Wanted) { return far(); }\n${says("far")}`,
        "a() { return find(1); }",
      ),
      "far",
      [],
    ],
    [
      "what is called, and not what a field of its input is checked with",
      nest(
        `class Close { @Max(most()) note: number; }\n${says("most")}\nfunction near() { return far(); }\n${says("far")}`,
        "a(@Body() body: Close) { return near(); }",
        { head: `import { Max } from "class-validator";` },
      ),
      "far",
      [],
    ],
    [
      "what may be a check, and not what writes a log",
      express(`${says("logger")}\n${says("owns")}`, "logger(); owns();"),
      "owns",
      ["logger"],
    ],
    [
      "what is called, however far, and not what a condition around a check is about",
      express(
        `const check = (req, res, next) => next();\n${says("isOpen")}\nif (!isOpen()) app.use(check);\nconst near = () => far();\n${says("far")}`,
        "near();",
      ),
      "far",
      ["isOpen"],
    ],
    [
      "the same for what decides in a module whether it has a guard",
      nest(
        `${says("options")}\nconst near = () => far();\n${says("far")}\nclass G { canActivate() {} }\n@Module({}) class AuthModule { static with(o) { return { module: AuthModule, providers: o.on ? [{ provide: APP_GUARD, useClass: G }] : [] }; } }`,
        "a() { return near(); }",
        { head: `import { APP_GUARD } from "@nestjs/core";`, imports: "AuthModule.with(options())" },
      ),
      "far",
      ["options"],
    ],
    [
      "the same for what a module is given that is only there at times",
      nest(
        `${says("options")}\nconst near = () => far();\n${says("far")}\nclass G { canActivate() {} }\n@Module({ providers: [{ provide: APP_GUARD, useClass: G }] }) class AuthModule extends Theirs {}`,
        "a() { return near(); }",
        {
          head: `import { APP_GUARD } from "@nestjs/core";`,
          imports: "...(process.env.LIVE ? [AuthModule.with(options())] : [])",
        },
      ),
      "far",
      ["options"],
    ],
  ])("%s", (_what, files, first, named) => {
    const { sent, notShown } = sentOf(files);
    expect(textsIn(sent)).toEqual([first]);
    expect(notShown).toEqual(named);
  });

  it("a long one comes after the short ones that are as near", () => {
    const code = `${says("long")}\n${says("one", 0.25)}\n${says("two", 0.25)}`;
    const { sent, notShown } = sentOf(express(code, "long(); one(); two();"));
    expect(textsIn(sent)).toEqual(["one", "two"]);
    expect(notShown).toEqual(["long"]);
  });
});

describe("what does not fit is named, unless it only describes data", () => {
  const LONG = `"${"x".repeat(MAX_CODE)}"`;
  const long = `{ note = ${LONG}; }`;
  const own = `{ provide: APP_GUARD, useValue: { canActivate: () => ${LONG} } }`;
  it.each<[string, Files, string[]]>([
    [
      "a class that Nest makes, also when it only keeps something",
      nest(
        `@Injectable() class Rules ${long}\n@Injectable() class Shop { constructor(private rules: Rules) {} find() { return this.rules.note; } }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
      ["Rules"],
    ],
    [
      "a class that only says what it extends",
      nest(`class Own extends Theirs { /* ${LONG} */ }`, "a() { return new Own().canActivate(); }"),
      ["Own"],
    ],
    [
      "a guard, by the name of its class",
      nest(`class Own extends Theirs { /* ${LONG} */ }`, "a() {}", { on: "@UseGuards(Own)" }),
      ["Own"],
    ],
    [
      "what carries out a command, by the name of its class",
      nest(
        `class Close {}\n@CommandHandler(Close) class DoClose extends Theirs { /* ${LONG} */ }`,
        "a() { return this.bus.execute(new Close()); }",
        {
          takes: "private bus: CommandBus",
          head: `import { CommandBus, CommandHandler } from "@nestjs/cqrs";`,
        },
      ),
      ["DoClose"],
    ],
    [
      "a guard without a name, by how it starts",
      nest(`@Module({ providers: [${own}] }) class AuthModule {}`, "a() {}", {
        head: `import { APP_GUARD } from "@nestjs/core";`,
        imports: "AuthModule",
      }),
      [own.slice(0, 60)],
    ],
    [
      "a method of a table",
      nest(
        `@Entity() class Order { @Column() id: number; isOf(who) { return ${LONG}; } }`,
        "a() { const o: Order = null; return o.isOf(1); }",
      ),
      ["isOf"],
    ],
    [
      "but not a column of it",
      nest(
        `@Entity() class Order { @Column({ comment: ${LONG} }) id: number; isOf(who) { return 1; } }`,
        "a() { const o: Order = null; return o.isOf(1); }",
      ),
      [],
    ],
    ["nor a class with only fields", nest(`class Answer ${long}`, "a(): Answer {}"), []],
    ["nor an interface", nest(`interface Answer { note: ${LONG} }`, "a(): Answer {}"), []],
    [
      "nor what it is made of, however far",
      nest(
        `interface Answer { kind: typeof kinds; order: Order }\nconst kinds = [more()];\nfunction more() { return ${LONG}; }\nclass Order extends Base { total() {} }\nclass Base extends Theirs(${LONG}) { all() {} }`,
        "a(): Answer {}",
      ),
      [],
    ],
    [
      "nor what a field of an input may be",
      nest(
        `const lists = { kinds: [${LONG}], other: [] };\nclass Close { @IsIn(lists.kinds) kind: string; }`,
        "a(@Body() body: Close) {}",
        { head: `import { IsIn } from "class-validator";` },
      ),
      [],
    ],
    [
      "nor what that is made of",
      nest(
        `const lists = { kinds: more(), other: [] };\nfunction more() { return ${LONG}; }\nclass Close { @IsIn(lists.kinds) kind: string; }`,
        "a(@Body() body: Close) {}",
        { head: `import { IsIn } from "class-validator";` },
      ),
      [],
    ],
    [
      "nor one of a list of names",
      nest(`enum Kind { Long = ${LONG}, Short = 1 }`, "a() { return Kind.Long; }"),
      [],
    ],
    ["nor all of such a list", nest(`enum Kind { Long = ${LONG} }`, "a() { return Object.keys(Kind); }"), []],
  ])("%s", (_what, files, named) => {
    const { sent, notShown } = sentOf(files);
    expect(notShown).toEqual(named);
    expect(sent).not.toContain("xxxx");
  });

  it("what may hold a check and is not there is named once, with the reason that says most", () => {
    const { notShown, why } = sentOf({
      "app.js": `import Fastify from "fastify";\nimport auth from "./gone";\nconst app = Fastify();\napp.register(auth);\napp.get("/a", async () => []);`,
    });
    expect(notShown).toEqual(["auth"]);
    expect(why).toEqual([`"./gone" was not found`]);
  });
  it("what is inside of code that is shown takes its room only once", () => {
    const { sent, notShown } = sentOf(express("", `const rows = [${text("rows")}]; res.json(rows);`));
    expect(textsIn(sent)).toEqual(["rows"]);
    expect(notShown).toEqual([]);
  });
});

describe("what is asked for is sent, and what nobody asks for is not", () => {
  const YES = `"WANTED"`;
  const NO = `"NOT_THIS"`;
  it.each<[string, Files]>([
    [
      "not another route that has the name of something else that is called",
      nest("", `a() { return [x.close(), ${YES}]; }`, { more: `@Post() close() { return ${NO}; }` }),
    ],
    [
      "not a module that is only named",
      nest(`@Module({ providers: [${NO}] }) class Extra {}`, `a() { return [refs.select(Extra), ${YES}]; }`),
    ],
    [
      "of what a constructor is given only what is used there",
      nest(
        `class Db { open() { return ${YES}; } }\nclass Mail { note = ${NO}; }\n@Injectable() class Shop { constructor(private db: Db, private mail: Mail) { db.open(); } find() {} }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "not what a constructor is given and does not keep, when something else has that name",
      nest(
        `class Note { text = ${NO}; }\n@Injectable() class Shop { constructor(note: Note) { start(); } find() { return ${YES}; } }`,
        "a() { return [this.shop.find(), x.note]; }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "not a constructor that only keeps what nobody asks for",
      nest(
        `@Injectable() class Shop {\n  // ${NO}\n  constructor(private mail: Mail) {}\n  find() { return ${YES}; } }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "what a constructor calls",
      nest(
        `const setUp = () => ${YES};\n@Injectable() class Shop { constructor(private db) { setUp(); } find() {} }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "not something with the name that a field has",
      nest(
        `const list = ${NO};\n@Injectable() class Shop { list = ${YES}; find() { return this.list; } }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "what a mark on the class of the route is made of",
      nest(`const Secured = () => SetMetadata("who", ${YES});`, "a() {}", {
        above: "@Secured()",
        head: `import { SetMetadata } from "@nestjs/common";`,
      }),
    ],
    [
      "what the app puts in a field, also when a lot is said about that field",
      nest(`class SqlOrders { find() { return ${YES}; } }`, "a() { return this.orders.find(); }", {
        more: `\n/* ${"x".repeat(MAX_CODE / 2)} */\n@Inject("ORDERS") private readonly orders: Repository;`,
        head: `import { Repository } from "typeorm";`,
        providers: `{ provide: "ORDERS", useClass: SqlOrders }`,
      }),
    ],
    [
      "a method that is asked for between brackets",
      nest("", `a() { return this["owns"](1); }`, { more: `owns(id) { return ${YES}; }` }),
    ],
    [
      "of a list of functions, the one behind the name that is used",
      nest(
        `const isOwner = () => ${YES};\nconst isOther = () => ${NO};\nconst rules = { owns: isOwner, other: isOther };`,
        "a() { return rules.owns(1); }",
      ),
    ],
    [
      "one value of a list of names, also when all of the list is too long and is asked for as well",
      nest(
        `enum Role { Owner = ${YES}, Long = "${"x".repeat(MAX_CODE)}" }`,
        "a(role: Role) { return role === Role.Owner; }",
      ),
    ],
    [
      "what an answer is made of",
      nest(`interface Item { kind: ${YES} }\ninterface Answer { items: Item[] }`, "a(): Answer {}"),
    ],
    [
      "not what a table is related to",
      nest(
        `class User { note = ${NO}; }\n@Entity() class Order { @Column() kind = ${YES}; @ManyToOne(() => User) user: User; }`,
        "a() { const o: Order = null; return o; }",
      ),
    ],
    [
      "nor the class above it, also when the table can do something",
      nest(
        `class User { note = ${NO}; }\nclass Base { by = ${NO}; }\n@Entity() class Order extends Base { @ManyToOne(() => User) user: User; total() { return ${YES}; } }`,
        "a() { const o: Order = null; return o.total(); }",
      ),
    ],
    [
      "not a field that nobody asks for",
      nest(
        `@Injectable() class Shop implements Theirs { note = ${NO}; find() { return ${YES}; } }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "but one that the class above may ask for, because that can be in a package",
      nest(
        `@Injectable() class Shop extends Theirs { mode = ${YES}; find() {} }`,
        "a() { return this.shop.find(); }",
        { takes: "private shop: Shop" },
      ),
    ],
    [
      "not what is beside the place where a check gets its value",
      express(
        `let auth;\nconst parts = { note: ${NO}, on() { auth = () => ${YES}; } };\nparts.on();\napp.use(auth);`,
        "res.end();",
      ),
    ],
    [
      "without Nest any field, for then we cannot tell who asks, but not what a constructor keeps",
      express(
        `class Shop { mode = ${YES}; constructor(private mail = ${NO}) {} find() {} }\nconst shop = new Shop();`,
        "shop.find();",
      ),
    ],
  ])("%s", (_what, files) => {
    const { sent } = sentOf(files);
    expect(sent).toContain("WANTED");
    expect(sent).not.toContain("NOT_THIS");
  });
});

describe("what is sent, as the AI sees it", () => {
  it("has the number of each line, a mark for each gap, and the empty lines inside of what is shown", () => {
    const code = `import express from "express";
const app = express();
const unused = 1;

function check() {
  return 1;

}
const alsoUnused = 2;
app.get("/a", (req, res) => {
  check();
});
const last = 3;
`;
    expect(sentOf({ "app.js": code }).sent.split("\n")).toEqual([
      " ... |",
      "5 | function check() {",
      "6 |   return 1;",
      "7 | ",
      "8 | }",
      " ... |",
      `10 | app.get("/a", (req, res) => {`,
      "11 |   check();",
      "12 | })",
      " ... |",
    ]);
  });
  it("is never more than it may be, with the indent of each line", () => {
    const names = Array.from({ length: 300 }, (_, i) => `m${i}`);
    const methods = names.map((m) => `${" ".repeat(60)}${m}() { return 1; }\nun${m}() {}`).join("\n");
    const files = nest(
      `@Injectable() class Shop {\n${methods}\n}`,
      `a() { return [${names.map((m) => `this.shop.${m}()`)}]; }`,
      { takes: "private shop: Shop" },
    );
    const { sent, notShown } = sentOf(files);
    expect(sent).toContain("m0() { return 1; }");
    expect(notShown.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThanOrEqual(MAX_CODE);
  });
  it("nor with the brackets of a constructor around what it is given", () => {
    const size = (length: number) => {
      const code = `import { Controller, Get, Module } from "@nestjs/common";\nimport { NestFactory } from "@nestjs/core";\nimport { Repository } from "typeorm";\n@Controller("a")\nclass A {\n  /** ${"What this is for. ".repeat(10)}*/\n  constructor(\n    private readonly orders: Repository,\n  ) {}\n  @Get() a() { return this.orders.find("${"x".repeat(length)}"); }\n}\n@Module({ controllers: [A] }) class AppModule {}\nNestFactory.create(AppModule);`;
      return sentOf({ "app.ts": code }).sent.length;
    };
    const room = MAX_CODE - size(0);
    expect(size(room - 100)).toBe(MAX_CODE - 100); // all of it still fits
    for (let length = room - 100; length < room + 60; length++) {
      expect(size(length)).toBeLessThanOrEqual(MAX_CODE);
    }
  });
});
