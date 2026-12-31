/**
 * Slice 16: what decides whether a check runs at all is shown together with the check.
 *
 * What these tests prove, for an app in Express, Fastify and NestJS:
 *   - a condition around a check is sent with it, however it is written, and so is a `return` in front
 *   - that holds as well when the condition is around a call that leads to the check, in any file
 *   - when a check is kept in a variable, what that gets later is sent too, and not what other routes do
 *   - a condition that is about the whole app, and not about the check alone, is not sent
 *   - when it does not fit it is named, and when it changes the code counts as changed
 *   - however long a check is, no more is sent than may be, and the route is not refused for it
 */
import { describe, expect, it } from "vitest";
import type { EvidenceFile } from "../src/analyse.js";
import { expressApp } from "../src/express.js";
import { fastifyApp } from "../src/fastify.js";
import { nestApp } from "../src/nest.js";
import { codeHash, MAX_CODE, routeCode } from "../src/route-code.js";
import type { Candidate } from "../src/work-list.js";

type Files = Record<string, string>;
const asFiles = (files: Files): EvidenceFile[] =>
  Object.entries(files).map(([path, text]) => ({
    path,
    text,
    bytes: text.length,
    scan: "clean",
    untrusted: true,
  }));
/** What is sent with `GET /a`: each file with its numbered lines. */
function sentOf(files: Files) {
  const all = asFiles(files);
  const routes = [...expressApp(all).routes, ...fastifyApp(all).routes, ...nestApp(all).routes];
  const evidence = routes.find((r) => r.path === "/a" && r.method === "GET");
  if (!evidence) throw new Error(`no GET /a in ${routes.map((r) => r.path)}`);
  const candidate = { method: "GET", path: "/a", foundIn: "code", evidence } as unknown as Candidate;
  const code = routeCode(candidate, all);
  if (!code.ok) throw new Error(code.reason);
  const lines = code.files.flatMap((f) => f.text.split("\n").map((l) => l.replace(/^\d+ \| /, "")));
  const size = code.files.map((f) => f.text).join("\n").length;
  return { lines, size, notShown: code.notShown.map((n) => n.name), hash: codeHash(candidate, all) };
}
const linesOf = (files: Files) => sentOf(files).lines.map(bare);
/** A call is shown without the `;` behind it. */
const bare = (text: string) => text.replace(/;$/gm, "");

const check = `const check = (req, res, next) => (req.user ? next() : res.sendStatus(401));`;
/** `code` is between the app and its only route. */
const express = (code: string) => ({
  "app.js": `import express from "express";\nconst app = express();\n${check}\n${code}\napp.get("/a", (req, res) => res.json([]));\n`,
});

describe("a condition around a check, in an Express app", () => {
  it.each<[string, string, string[]]>([
    ["on one line", `if (process.env.LIVE) app.use(check);`, [`if (process.env.LIVE) app.use(check);`]],
    [
      "around more lines",
      `if (process.env.LIVE) {\n  prepare();\n  app.use(check);\n}`,
      ["if (process.env.LIVE) {", " ... |", "  app.use(check);"],
    ],
    [
      "that has to be false",
      `if (process.env.OPEN) {\n  warn();\n} else {\n  app.use(check);\n}`,
      ["if (process.env.OPEN) {", " ... |", "} else {", "  app.use(check);"],
    ],
    [
      "one after the other",
      `if (process.env.OPEN) {\n  warn();\n} else if (process.env.LIVE) {\n  app.use(check);\n}`,
      ["if (process.env.OPEN) {", " ... |", "} else if (process.env.LIVE) {", "  app.use(check);"],
    ],
    [
      "in one another",
      `if (process.env.LIVE) {\n  if (process.env.SAFE)\n    app.use(check);\n}`,
      ["if (process.env.LIVE) {", "  if (process.env.SAFE)", "    app.use(check);"],
    ],
    ["written as &&", `process.env.LIVE && app.use(check);`, [`process.env.LIVE && app.use(check);`]],
    ["written as ||", `process.env.OPEN || app.use(check);`, [`process.env.OPEN || app.use(check);`]],
    ["written as ??", `process.env.OPEN ?? app.use(check);`, [`process.env.OPEN ?? app.use(check);`]],
    [
      "written as a question, when true",
      `process.env.LIVE\n  ? app.use(check)\n  : warn();`,
      ["process.env.LIVE", "  ? app.use(check)"],
    ],
    [
      "written as a question, when not",
      `process.env.OPEN\n  ? warn()\n  : app.use(check);`,
      ["process.env.OPEN", "  ?", "  : app.use(check);"],
    ],
    [
      "written as a list of cases",
      `switch (process.env.MODE) {\n  case "open":\n    warn();\n    break;\n  case "live":\n    app.use(check);\n}`,
      ["switch (process.env.MODE) {", " ... |", `  case "live":`, "    app.use(check);"],
    ],
    [
      "as something that may go wrong first",
      `try {\n  load();\n  app.use(check);\n} catch (error) {\n  console.error(error);\n}`,
      ["try {", " ... |", "  app.use(check);", "} catch (error) {", "  console.error(error);", "}"],
    ],
    [
      "as what is done when something goes wrong",
      `try {\n  load();\n} catch {\n  app.use(check);\n}`,
      ["catch {", "  app.use(check);"],
    ],
    [
      "as what is left of a list of cases",
      `switch (process.env.MODE) {\n  case "open":\n    break;\n  default:\n    app.use(check);\n}`,
      ["switch (process.env.MODE) {", " ... |", "  default:", "    app.use(check);"],
    ],
  ])("is shown %s", (_what, code, lines) => {
    expect(linesOf(express(code)).join("\n")).toContain(bare(lines.join("\n")));
  });

  it("is not looked for in what is no condition", () => {
    const lines = linesOf(
      express(`const added = [app.use(check)] + "" === "x";\nif (app.use(check)) warn();`),
    );
    expect(lines.join("\n")).not.toMatch(/=== "x"|warn/);
    // Nothing is caught here, so what goes wrong stops the app.
    for (const code of [
      "try {\n  app.use(check);\n} finally {\n}",
      "try {\n} finally {\n  app.use(check);\n}",
      "try {\n  load();\n} catch {\n  warn();\n} finally {\n  app.use(check);\n}",
    ]) {
      expect(linesOf(express(code)).join("\n")).not.toMatch(/try|finally|catch/);
    }
  });
  it.each([
    ["what is asked", `if (app.use(check)) warn();`, "if ("],
    ["the first part", `app.use(check) && warn();`, "&&"],
  ])("is not about %s, which is always done", (_what, code, not) => {
    const lines = linesOf(express(code));
    expect(lines).toContain("app.use(check)");
    expect(lines.join("\n")).not.toContain(not);
    const inside = `function protect(server) {\n  server.use(check);\n}\n${code.replace("app.use(check)", "protect(app)")}`;
    expect(linesOf(express(inside))).toContain("  server.use(check)");
    expect(linesOf(express(inside)).join("\n")).not.toMatch(/protect/);
  });
});

describe("a way out in front of a check", () => {
  const inside = (code: string) => express(`function protect(server) {\n${code}\n}\nprotect(app);`);
  it.each<[string, string, string[]]>([
    [
      "a return",
      `  if (!process.env.LIVE) return;\n  server.use(check);`,
      ["  if (!process.env.LIVE) return;"],
    ],
    [
      "a return at the end of more",
      `  if (!process.env.LIVE) {\n    warn();\n    return;\n  }\n  server.use(check);`,
      ["  if (!process.env.LIVE) {", " ... |", "    return;"],
    ],
    [
      "a return further in",
      `  if (process.env.A) {\n    if (process.env.B) return;\n  }\n  server.use(check);`,
      ["  if (process.env.A) {", "    if (process.env.B) return;"],
    ],
    [
      "a return in a loop",
      `  for (const x of list) if (x.isOpen) return;\n  server.use(check);`,
      ["  for (const x of list) if (x.isOpen) return;"],
    ],
    [
      "the next round of a loop",
      `  for (const at of ["/a", "/b"]) {\n    if (open.has(at)) continue;\n    server.use(at, check);\n  }`,
      ["    if (open.has(at)) continue;"],
    ],
    [
      "a return in the same case",
      `  switch (process.env.MODE) {\n    case "live":\n      if (process.env.OPEN) return;\n      server.use(check);\n  }`,
      ["  switch (process.env.MODE) {", `    case "live":`, "      if (process.env.OPEN) return;"],
    ],
    [
      "the end of the same case",
      `  switch (process.env.MODE) {\n    case "live":\n      if (process.env.OPEN) break;\n      server.use(check);\n  }`,
      ["  switch (process.env.MODE) {", `    case "live":`, "      if (process.env.OPEN) break;"],
    ],
    [
      "the end of a loop",
      `  for (const at of ["/a", "/b"]) {\n    if (at === last) break;\n    server.use(at, check);\n  }`,
      ["    if (at === last) break;"],
    ],
    [
      "the end of a block that has a name",
      `  live: {\n    if (process.env.OPEN) break live;\n    server.use(check);\n  }`,
      ["    if (process.env.OPEN) break live;"],
    ],
    [
      "the next round of a loop, from a loop inside of it",
      `  all: for (const at of ["/a", "/b"]) {\n    one: for (const x of open) if (x === at) continue all;\n    server.use(at, check);\n  }`,
      ["    for (const x of open) if (x === at) continue all;"],
    ],
    [
      "the next round of a loop, from a list of cases inside of it",
      `  for (const at of ["/a", "/b"]) {\n    switch (at) {\n      case skipped:\n        continue;\n    }\n    server.use(at, check);\n  }`,
      ["    switch (at) {", "      case skipped:", "        continue;"],
    ],
    [
      "a return without a condition, so the check never runs",
      `  return;\n  server.use(check);`,
      ["  return;", "  server.use(check);"],
    ],
    [
      "one around the block it is in",
      `  if (!process.env.LIVE) return;\n  {\n    server.use(check);\n  }`,
      ["  if (!process.env.LIVE) return;"],
    ],
  ])("is shown: %s", (_what, code, lines) => {
    const all = linesOf(inside(code)).join("\n");
    expect(all).toContain(bare(lines.join("\n")));
    expect(all).toContain("server.use(");
    expect(all).not.toContain("warn()");
  });
  it("is shown wherever the app itself is in its own file", () => {
    const files = (above: string) => ({
      "app.js": `import express from "express";\nimport { protect } from "./protect.js";\n${above}export const app = express();\nprotect();\napp.get("/a", (req, res) => res.json([]));\n`,
      "protect.js": `import { app } from "./app.js";\n${check}\nexport function protect() {\n  if (!process.env.LIVE) return;\n  app.use(check);\n}\n`,
    });
    for (let length = 0; length < 300; length += 10) {
      expect(linesOf(files("\n".repeat(length)))).toContain("  if (!process.env.LIVE) return");
    }
  });
  it("is shown for a return of the file itself", () => {
    const lines = linesOf(express("if (process.env.OPEN) return;\napp.use(check);"));
    expect(lines).toContain("if (process.env.OPEN) return");
  });
  it.each([
    ["behind it", `  server.use(check);\n  if (process.env.OPEN) return;`],
    [
      "of another function",
      `  const f = () => {\n    if (process.env.OPEN) return;\n  };\n  server.use(check);`,
    ],
    [
      "of a class",
      `  class X {\n    static {\n      if (process.env.OPEN) return;\n    }\n  }\n  server.use(check);`,
    ],
    [
      "of a loop in front of it",
      `  for (const x of list) {\n    if (process.env.OPEN) continue;\n    warn();\n  }\n  server.use(check);`,
    ],
    [
      "the end of a loop in front of it",
      `  for (const x of list) {\n    if (process.env.OPEN) break;\n    warn();\n  }\n  server.use(check);`,
    ],
    [
      "the end of a case in front of it",
      `  switch (process.env.OPEN) {\n    case "1":\n      warn();\n      break;\n  }\n  server.use(check);`,
    ],
    [
      "the end of a block with a name in front of it",
      `  live: {\n    if (process.env.OPEN) break live;\n    warn();\n  }\n  server.use(check);`,
    ],
  ])("is not shown when it is %s", (_what, code) => {
    expect(linesOf(inside(code)).join("\n")).not.toMatch(/OPEN|return;/);
  });
});

describe("a condition around a call that leads to a check", () => {
  const live = "if (process.env.LIVE) protect(app);";
  it("is shown with the function that the call is about", () => {
    const code = `function protect(server) {\n  warn();\n  server.use(check);\n}\n${live}`;
    expect(linesOf(express(code)).join("\n")).toContain(
      bare(`function protect(server) {\n ... |\n  server.use(check);\n ... |\n${live}`),
    );
  });
  it.each([
    [
      "kept in a variable",
      `const protect = (server) => {\n  server.use(check);\n};`,
      "protect = (server) => {",
    ],
    [
      "in brackets",
      `const protect = (function (server) {\n  server.use(check);\n});`,
      "protect = (function (server) {",
    ],
    [
      "without a block",
      `const protect = (server) => server.use(check);`,
      "protect = (server) => server.use(check)",
    ],
  ])("is shown for a function %s", (_what, code, head) => {
    const lines = linesOf(express(`${code}\n${live}`)).join("\n");
    expect(lines).toContain(head);
    expect(lines).toContain(bare(live));
  });
  it("is shown from another file, and from further away", () => {
    const files = {
      ...express(`import { setup } from "./setup.js";\nif (process.env.LIVE) setup({ server: app });`),
      "setup.js": `import { protect } from "./protect.js";\nexport function setup({ server }) {\n  protect(server);\n}\n`,
      "protect.js": `${check}\nexport function protect(app) {\n  app.use(check);\n}\n`,
    };
    const all = linesOf(files);
    expect(all).toEqual(
      expect.arrayContaining([
        "if (process.env.LIVE) setup({ server: app })",
        "export function setup({ server }) {",
        "  protect(server)",
        "export function protect(app) {",
        "  app.use(check)",
      ]),
    );
  });
  it("is shown for a function that takes the app from around it", () => {
    const code = "function protect() {\n  app.use(check);\n}\nif (process.env.LIVE) protect();";
    const lines = linesOf(express(code));
    expect(lines).toContain("if (process.env.LIVE) protect()");
    expect(lines).toContain("function protect() {");
    const brackets = code.replace("function protect() {", "const protect = (() => {").replace("}\n", "});\n");
    expect(linesOf(express(brackets))).toContain("if (process.env.LIVE) protect()");
    // The nearest function counts, not one further out that is always called.
    const inside = `function setup() {\n  const protect = () => app.use(check);\n  if (process.env.LIVE) protect();\n}\nsetup();`;
    expect(linesOf(express(inside))).toContain("  if (process.env.LIVE) protect()");
  });
  it("is shown for a function that is only there at times", () => {
    const code = "const protect = process.env.LIVE && (() => app.use(check));\nif (protect) protect();";
    expect(linesOf(express(code)).join("\n")).toContain("process.env.LIVE &&  app.use(check)");
  });
  it("is shown for each call of it, also for one inside of another call", () => {
    const code = `function protect() {\n  app.use(check);\n}\nif (process.env.ONE) protect();\nif (process.env.TWO) whenReady(() => protect());`;
    const lines = linesOf(express(code));
    expect(lines).toContain("if (process.env.ONE) protect()");
    expect(lines).toContain("if (process.env.TWO)  protect()");
  });
  it("is not shown for what is further out than the app itself", () => {
    const code = `function start() {\n  const app = express();\n  if (process.env.LIVE) protect();\n  function protect() {\n    app.use(check);\n  }\n  app.get("/a", (req, res) => res.json([]));\n}\nif (process.env.WEB) start();`;
    const all = linesOf({ "app.js": `import express from "express";\n${check}\n${code}\n` }).join("\n");
    expect(all).toContain("if (process.env.LIVE) protect()");
    expect(all).not.toMatch(/WEB|function start/);
  });
  it.each([
    ["a method", "  protect() {", "    this.app.use(check);\n  }"],
    ["a function in a field", "  protect = () => {", "    this.app.use(check);\n  };"],
  ])("is shown for %s of a class", (_what, head, body) => {
    const files = {
      "app.js": `import express from "express";\n${check}\nclass Server {\n  constructor() {\n    this.app = express();\n    this.app.get("/a", (req, res) => res.json([]));\n  }\n  start() {\n    if (process.env.LIVE) this.protect();\n  }\n${head}\n${body}\n}\nnew Server().start();\nif (process.env.OTHER) protect();\n`,
    };
    const lines = linesOf(files);
    expect(lines).toContain("    if (process.env.LIVE) this.protect()");
    expect(lines).toContain(head);
    expect(lines.join("\n")).not.toContain("OTHER");
  });
  it("is shown for a method of an object, and for a class that is made", () => {
    const code = `const guards = {\n  protect() {\n    app.use(check);\n  },\n};\nif (process.env.LIVE) guards.protect();`;
    expect(linesOf(express(code))).toContain("if (process.env.LIVE) guards.protect()");
    const kept = `const guards = {\n  protect: () => {\n    app.use(check);\n  },\n};\nif (process.env.LIVE) guards.protect();`;
    expect(linesOf(express(kept))).toContain("if (process.env.LIVE) guards.protect()");
    const later = `const guards = {};\nguards.protect = () => {\n  app.use(check);\n};\nif (process.env.LIVE) guards.protect();`;
    expect(linesOf(express(later))).toContain("if (process.env.LIVE) guards.protect()");
    expect(linesOf(express(later))).toContain("guards.protect = () => {");
    const named = `let protect;\nprotect = () => app.use(check);\nif (process.env.LIVE) protect();`;
    expect(linesOf(express(named))).toContain("if (process.env.LIVE) protect()");
    const made = `class Guards {\n  constructor() {\n    app.use(check);\n  }\n}\nif (process.env.LIVE) new Guards();`;
    expect(linesOf(express(made))).toContain("if (process.env.LIVE) new Guards()");
  });
  it("is shown when the call is inside of a function that is run at once", () => {
    const code = `if (process.env.LIVE) {\n  ["/a"].forEach((at) => app.use(at, check));\n}`;
    expect(linesOf(express(code))).toContain("if (process.env.LIVE) {");
  });
  it("is shown together with a call that is always made", () => {
    const code = `function protect(server) {\n  server.use(check);\n}\n${live}\nprotect(app);\nprotect(app, 2);`;
    const lines = linesOf(express(code));
    expect(lines).toContain(bare(live));
    expect(lines).toContain("protect(app)");
    expect(lines).not.toContain("protect(app, 2)");
  });
  it("says nothing about a call that is always made", () => {
    const code = `function protect(server) {\n  server.use(check);\n}\nprotect(app);`;
    const lines = linesOf(express(code));
    expect(lines).toContain("  server.use(check)");
    expect(lines.join("\n")).not.toMatch(/function protect|protect\(app\)/);
    const inside = `function protect(server) {\n  if (process.env.LIVE) server.use(check);\n}\nprotect(app);`;
    const all = linesOf(express(inside));
    expect(all).toContain("  if (process.env.LIVE) server.use(check)");
    expect(all.join("\n")).not.toMatch(/function protect|protect\(app\)/);
  });
  it("says nothing about a call that is always made, when two ways lead to one that is not", () => {
    const by = (name: string, to: string) => `function ${name}(app) {\n  ${to}(app);\n}\n`;
    const code = `function protect(app) {\n  app.use(check);\n}\n${by("one", "protect")}${by("two", "protect")}function both(app) {\n  one(app);\n  two(app);\n}\nif (process.env.LIVE) both(app);`;
    const lines = linesOf(express(code));
    // Each way in full: none of them ends in a call that seems to be made in any case.
    for (const name of ["one", "two", "both"]) expect(lines).toContain(`function ${name}(app) {`);
    expect(lines).toContain("if (process.env.LIVE) both(app)");
    expect(lines.filter((l) => l === "  protect(app)")).toHaveLength(2);
  });
  it("comes to an end when functions call each other", () => {
    const code = (again: string) =>
      `function one(app) {\n  app.use(check);\n  two(app);\n}\nfunction two(app) {\n  ${again}one(app);\n}\none(app);`;
    expect(linesOf(express(code("if (process.env.AGAIN) ")))).toContain("  if (process.env.AGAIN) one(app)");
    expect(linesOf(express(code(""))).join("\n")).not.toMatch(/one|two/);
  });
  it("does not say that a call is always made, when only the check leads to it", () => {
    const code = `function one(app) {\n  app.use(check);\n  two(app);\n}\nfunction two(app) {\n  one(app);\n}\nif (process.env.LIVE) two(app);`;
    const lines = linesOf(express(code));
    expect(lines).toEqual(
      expect.arrayContaining(["function two(app) {", "  one(app)", "if (process.env.LIVE) two(app)"]),
    );
    expect(lines).not.toContain("  two(app)");
  });
  it("is named when it is too long to be shown", () => {
    const call = `protect(app, "${"x".repeat(11_000)}")`;
    const code = `function protect(server) {\n  server.use(check);\n}\nif (process.env.LIVE) ${call};`;
    const { lines, notShown } = sentOf(express(code));
    expect(lines).toContain("  server.use(check)");
    expect(notShown).toEqual([call.slice(0, 60)]);
    // What decides about it is what matters most.
    expect(lines).toContain("if (process.env.LIVE)");
  });
});

describe("a check that is kept in a variable, and gets another value later", () => {
  const open = "const open = (req, res, next) => next();\n";
  it.each<[string, string, string[]]>([
    [
      "in one case",
      `let auth = open;\nif (process.env.LIVE) auth = check;\napp.use(auth);`,
      ["let auth = open;", "if (process.env.LIVE) auth = check", "app.use(auth)"],
    ],
    [
      "in either case",
      `let auth;\nif (process.env.LIVE) {\n  auth = check;\n} else {\n  auth = open;\n}\napp.use(auth);`,
      ["let auth;", "if (process.env.LIVE) {", "  auth = check", "} else {", "  auth = open"],
    ],
    ["when it has none", `let auth;\nauth ??= check;\napp.use(auth);`, ["let auth;", "auth ??= check"]],
    [
      "as one more in a list",
      `const checks = [];\nif (process.env.LIVE) checks.push(check);\napp.use(checks);`,
      ["const checks = [];", "if (process.env.LIVE) checks.push(check)"],
    ],
    [
      "as one more in a list that is spread out",
      `const checks = [];\nif (process.env.LIVE) checks.unshift(check);\napp.use(...checks);`,
      ["const checks = [];", "if (process.env.LIVE) checks.unshift(check)"],
    ],
    [
      "as one more in a list that a loop goes through",
      `const checks = [];\nif (process.env.LIVE) checks.push(check);\nfor (const each of checks) app.use(each);`,
      ["const checks = [];", "if (process.env.LIVE) checks.push(check)"],
    ],
    [
      "as a part of something",
      `const guards = { auth: open, other: open };\nif (process.env.LIVE) guards.auth = check;\napp.use(guards.auth);`,
      ["if (process.env.LIVE) guards.auth = check"],
    ],
    [
      "as a whole, when a part of it is used",
      `let guards = { auth: open };\nif (process.env.LIVE) guards = { auth: check };\napp.use(guards.auth);`,
      ["if (process.env.LIVE) guards = { auth: check }"],
    ],
    [
      "when it is used in brackets",
      `let auth = open;\nif (process.env.LIVE) auth = check;\napp.use((auth));`,
      ["if (process.env.LIVE) auth = check"],
    ],
    [
      "when it is one of two",
      `let auth = open;\nif (process.env.LIVE) auth = check;\napp.use(process.env.X ? open : auth);`,
      ["if (process.env.LIVE) auth = check"],
    ],
    [
      "when it comes from a package",
      `import checks from "some-checks";\nif (process.env.LIVE) checks.push(check);\napp.use(checks);`,
      ["if (process.env.LIVE) checks.push(check)"],
    ],
    [
      "where a function is given it",
      `function setup(server, auth) {\n  server.use(auth);\n}\nlet mine = open;\nif (process.env.LIVE) mine = check;\nsetup(app, mine);`,
      ["let mine = open;", "if (process.env.LIVE) mine = check"],
    ],
  ])("is shown with what it gets %s", (_what, code, lines) => {
    const all = linesOf(express(open + code)).map((l) => l.replace(/^;/, ""));
    expect(all).toEqual(expect.arrayContaining([check, ...lines].map(bare)));
  });
  it("is shown with what it gets in another file, and where it is used", () => {
    const code = `import { checks as all } from "./checks.js";\nif (process.env.HERE) all.push(check);\napp.use(all);`;
    const there = `export const checks = [];\nif (process.env.THERE) checks.push(open);\n${open}`;
    const lines = linesOf({ ...express(code), "checks.js": there });
    expect(lines).toContain("if (process.env.HERE) all.push(check)");
    expect(lines).toContain("if (process.env.THERE) checks.push(open)");
    expect(lines).toContain(bare(open.trim()));
  });
  it("is shown when it is the route itself", () => {
    const code = `let list;\nlist = (req, res) => res.json(["OWN"]);\napp.get("/a", list);`;
    const files = { "app.js": `import express from "express";\nconst app = express();\n${code}\n` };
    expect(linesOf(files)).toContain(`list = (req, res) => res.json(["OWN"])`);
  });
  it("is shown without what is about the whole app, or about another part of the same thing", () => {
    const code = `function start() {\n  if (global.app) return;\n  const app = express();\n  const guards = { auth: open };\n  if (process.env.LIVE) guards.auth = check;\n  if (process.env.OTHER) guards.other = check;\n  app.use(guards.auth);\n  app.get("/a", (req, res) => res.json([]));\n}\nif (process.env.WEB) start();`;
    const files = { "app.js": `import express from "express";\n${check}\n${open}${code}\n` };
    const all = linesOf(files).join("\n");
    expect(all).toContain("if (process.env.LIVE) guards.auth = check");
    expect(all).not.toMatch(/WEB|OTHER|global/);
  });
  it("is not looked for in the data that other routes change", () => {
    const change = `orders = orders.filter((o) => o.id !== 1)`;
    const uses = [
      `app.use((req, res, next) => (orders.length > 0 ? next() : next("none")));`,
      `app.use((req, res, next) => { for (const o of orders) sum(o); next(); });`,
      `app.use(limit(orders));`,
      `function setup(server, data) {\n  server.use((req, res, next) => next(data));\n}\nsetup(app, orders);`,
    ].join("\n");
    const code = `let orders = [];\napp.delete("/a", (req, res) => { ${change}; });\napp.post("/a", (req, res) => { orders.push(req.body); });\n${uses}`;
    const all = linesOf(express(code)).join("\n");
    expect(all).toContain("let orders = []");
    expect(all).toContain("for (const o of orders)");
    expect(all).toContain("setup(app, orders)");
    expect(all).not.toMatch(/filter|push/);
    const files = {
      ...express(`import { orders } from "./store.js";\n${uses}`),
      "store.js": `export let orders = [];\nexport const remove = () => { ${change}; };\n`,
    };
    const there = linesOf(files).join("\n");
    expect(there).toContain("export let orders = []");
    expect(there).not.toMatch(/filter/);
  });
});

describe("what a condition is about, when that gets another value later", () => {
  it.each<[string, string, string[]]>([
    [
      "a name",
      `let isLive = false;\nif (process.argv.includes("live")) isLive = true;\nif (isLive) app.use(check);`,
      [
        "let isLive = false;",
        `if (process.argv.includes("live")) isLive = true`,
        "if (isLive) app.use(check)",
      ],
    ],
    [
      "a name that has to be false",
      `let isOpen = false;\nif (process.env.DEMO) isOpen = true;\nif (!isOpen) app.use(check);`,
      ["let isOpen = false;", "if (process.env.DEMO) isOpen = true", "if (!isOpen) app.use(check)"],
    ],
    [
      "a part of something, with more",
      `const config = { isOpen: false };\nconfig.isOpen = process.env.DEMO === "1";\nif (process.env.LIVE && !config.isOpen) app.use(check);`,
      [`config.isOpen = process.env.DEMO === "1"`, "if (process.env.LIVE && !config.isOpen) app.use(check)"],
    ],
    [
      "a way out in front of it",
      `let isOpen = false;\nif (process.env.DEMO) isOpen = true;\nif (isOpen) return;\napp.use(check);`,
      ["if (process.env.DEMO) isOpen = true", "if (isOpen) return;"],
    ],
  ])("is shown for %s", (_what, code, lines) => {
    expect(linesOf(express(code))).toEqual(expect.arrayContaining(lines.map(bare)));
  });
  it("is shown once, when it is in what is shown already", () => {
    const change = `failed = "${"x".repeat(6000)}"`;
    const code = `let failed = "";\ntry {\n  load();\n  app.use(check);\n} catch {\n  ${change};\n}`;
    const { lines, notShown } = sentOf(express(code));
    expect(lines.filter((l) => l.includes(change))).toHaveLength(1);
    // Twice would be too long, and then it would be named as missing.
    expect(notShown).toEqual([]);
  });
});

describe("a condition about the whole app", () => {
  const route = `app.get("/a", (req, res) => res.json([]));`;
  it.each([
    ["it is made in there", `if (!global.app) {\n  const app = express();\n  app.use(check);\n  ${route}\n}`],
    [
      "it is made where something may go wrong",
      `try {\n  const app = express();\n  app.use(check);\n  ${route}\n} catch (error) {\n  stop(global.app);\n}`,
    ],
    ["it is filled in there", `let app;\nif (!app) {\n  app = express();\n  app.use(check);\n  ${route}\n}`],
    [
      "the function that makes it can stop before",
      `function start() {\n  if (global.app) return;\n  const app = express();\n  app.use(check);\n  ${route}\n}\nif (!global.app) start();`,
    ],
  ])("is not shown when %s", (_what, code) => {
    const lines = linesOf({ "app.js": `import express from "express";\n${check}\n${code}\n` });
    expect(lines.join("\n")).toContain("app.use(check)");
    expect(lines.join("\n")).not.toContain("global.app");
    expect(lines.join("\n")).not.toContain("if (");
  });
});

describe("in a Fastify app", () => {
  const hook = `const check = async (request, reply) => { if (!request.user) reply.code(401).send(); };`;
  const fastify = (code: string, more: Files = {}) => ({
    "app.js": `import Fastify from "fastify";\nimport fp from "fastify-plugin";\nconst app = Fastify();\n${hook}\n${code}\napp.get("/a", async () => []);\n`,
    ...more,
  });
  it.each<[string, string, string[]]>([
    [
      "a hook",
      `if (process.env.LIVE) app.addHook("onRequest", check);`,
      [`if (process.env.LIVE) app.addHook("onRequest", check);`],
    ],
    [
      "a plugin",
      `const auth = fp(async (server) => {\n  server.addHook("onRequest", check);\n});\nif (process.env.LIVE) app.register(auth);`,
      [`if (process.env.LIVE) app.register(auth);`, "(server) => {", `  server.addHook("onRequest", check);`],
    ],
    [
      "a plugin that stops by itself",
      `app.register(fp(async (server) => {\n  if (!process.env.LIVE) return;\n  server.addHook("onRequest", check);\n}));`,
      ["  if (!process.env.LIVE) return;", `  server.addHook("onRequest", check);`],
    ],
    [
      "a function that is given the app",
      `function protect(server) {\n  server.addHook("onRequest", check);\n}\nif (process.env.LIVE) protect(app);`,
      ["if (process.env.LIVE) protect(app);", "function protect(server) {"],
    ],
    [
      "a function inside of a plugin",
      `const auth = fp(async (server) => {\n  const protect = () => server.addHook("onRequest", check);\n  protect();\n});\nif (process.env.LIVE) app.register(auth);`,
      ["if (process.env.LIVE) app.register(auth);", "  protect()", "protect = () =>"],
    ],
    [
      "a plugin inside of a plugin",
      `const auth = fp(async (server) => {\n  server.addHook("onRequest", check);\n});\nconst core = fp(async (server) => {\n  server.register(auth);\n});\nif (process.env.LIVE) app.register(core);`,
      ["if (process.env.LIVE) app.register(core);", "  server.register(auth);"],
    ],
    [
      "a package",
      `import auth from "some-auth";\nif (process.env.LIVE) app.register(auth);`,
      ["if (process.env.LIVE) app.register(auth);"],
    ],
    [
      "a plugin that cannot be followed",
      `if (process.env.LIVE) app.register(await pick());`,
      ["if (process.env.LIVE) app.register(await pick());"],
    ],
    [
      "middleware",
      `if (process.env.LIVE) app.use(check);`,
      ["if (process.env.LIVE) app.use(check);", "const check = async (request, reply) => {"],
    ],
  ])("is shown for %s", (_what, code, lines) => {
    expect(linesOf(fastify(code))).toEqual(
      expect.arrayContaining(lines.map((l) => expect.stringContaining(bare(l)))),
    );
  });
  it("is shown for a function in another file, and for one that calls that", () => {
    const files = fastify(`import { setup } from "./setup.js";\nif (process.env.LIVE) setup(app);`, {
      "setup.js": `import { protect } from "./protect.js";\nexport function setup(server) {\n  protect(server);\n}\n`,
      "protect.js": `${hook}\nexport function protect(server) {\n  server.addHook("onRequest", check);\n}\n`,
    });
    expect(linesOf(files)).toContain("if (process.env.LIVE) setup(app)");
    expect(linesOf(files)).toContain("  protect(server)");
  });
  it("says nothing about a plugin that is always there, when only a function inside of it is not", () => {
    const code = `const auth = fp(async (server) => {\n  const protect = () => server.addHook("onRequest", check);\n  if (process.env.LIVE) protect();\n});\napp.register(auth);`;
    expect(linesOf(fastify(code))).toContain("  if (process.env.LIVE) protect()");
    expect(linesOf(fastify(code)).join("\n")).not.toContain("app.register");
  });
  it("is shown for a route that is written as an object, and not for what is about the whole app", () => {
    const route = `server.route({ method: "GET", url: "/a", handler: async () => [] });`;
    const add = `function add(server) {\n  ${route}\n}\nif (process.env.LIVE) add(app);`;
    const start = `import Fastify from "fastify";\nimport { add } from "./add.js";`;
    const files = {
      "app.js": `${start}\nif (process.env.WEB) {\n  const app = Fastify();\n  if (process.env.LIVE) add(app);\n}\n`,
      "add.js": `export ${add.split("\nif")[0]}\n`,
    };
    expect(linesOf(files)).toContain("  if (process.env.LIVE) add(app)");
    expect(linesOf(files).join("\n")).not.toContain("WEB");
    const here = `${start}\nif (process.env.WEB) {\n  const app = Fastify();\n  ${route.replace("server", "app")}\n}\n`;
    expect(linesOf({ "app.js": here }).join("\n")).not.toContain("WEB");
  });
  it("is shown for a way out between the app and its hook, wherever the route is", () => {
    const code = `app.get("/a", async () => []);\nif (process.env.OPEN) return;\napp.addHook("onRequest", check);`;
    const files = { "app.js": `import Fastify from "fastify";\nconst app = Fastify();\n${hook}\n${code}\n` };
    expect(linesOf(files)).toContain("if (process.env.OPEN) return");
  });
  it.each([
    ["in a list of the options", "let auth;\nif (process.env.LIVE) auth = check;", "{ preHandler: [auth] }"],
    ["with a short name", "let preHandler;\nif (process.env.LIVE) preHandler = check;", "{ preHandler }"],
  ])("is shown for a check of the route that gets its value later, %s", (_what, code, options) => {
    const route = `app.get("/a", ${options}, async () => []);`;
    const files = {
      "app.js": `import Fastify from "fastify";\nconst app = Fastify();\n${hook}\n${code}\n${route}\n`,
    };
    expect(linesOf(files)).toEqual(expect.arrayContaining([bare(hook), ...code.split("\n").map(bare)]));
  });
  it("is shown for a check that is kept on the app", () => {
    const code = `if (process.env.LIVE) app.decorate("auth", check);\nelse app.decorate("auth", async () => {});\napp.addHook("onRequest", app.auth);`;
    expect(linesOf(fastify(code))).toEqual(
      expect.arrayContaining([
        `if (process.env.LIVE) app.decorate("auth", check)`,
        `else app.decorate("auth", async () => {})`,
      ]),
    );
  });
  it("is shown for a folder of plugins", () => {
    const load = `if (process.env.LIVE) app.register(autoload, { dir: join(import.meta.dirname, "plugins") });`;
    const files = fastify(
      `import autoload from "@fastify/autoload";\nimport { join } from "node:path";\n${load}`,
      {
        "plugins/auth.js": `import fp from "fastify-plugin";\n${hook}\nexport default fp(async (server) => {\n  server.addHook("onRequest", check);\n});\n`,
      },
    );
    expect(linesOf(files)).toContain(bare(load));
    const inside = `const core = fp(async (app) => {\n  ${load.replace("if (process.env.LIVE) ", "")}\n});\nif (process.env.LIVE) app.register(core);`;
    const all = linesOf({ ...files, "app.js": files["app.js"].replace(load, inside) });
    expect(all).toContain("if (process.env.LIVE) app.register(core)");
    expect(all).toContain("async (app) => {");
  });
  it("is shown for the hooks of a folder", () => {
    const load = `if (process.env.LIVE) app.register(autoload, { dir: join(import.meta.dirname, "routes"), autoHooks: true, cascadeHooks: true });`;
    const files = {
      "app.js": `import Fastify from "fastify";\nimport autoload from "@fastify/autoload";\nimport { join } from "node:path";\nconst app = Fastify();\n${load}\n`,
      "routes/autohooks.js": `${hook}\nexport default async function hooks(server) {\n  server.addHook("onRequest", check);\n}\n`,
      "routes/a/index.js": `export default async function a(server) {\n  server.get("/", async () => []);\n}\n`,
    };
    const lines = linesOf(files);
    expect(lines).toContain(bare(load));
    expect(lines).toContain("export default async function hooks(server) {");
  });
});

describe("in a NestJS app", () => {
  const from = `import { Controller, Get, Module } from "@nestjs/common";\nimport { APP_GUARD, NestFactory } from "@nestjs/core";\nimport { ConditionalModule } from "@nestjs/config";\n`;
  const Check = `class Check { canActivate(c) { return !!c.switchToHttp().getRequest().user; } }\n`;
  const a = `@Controller("a") class A { @Get() list() { return []; } }\n${Check}`;
  type More = { code?: string; setup?: string; module?: string };
  /** `module` is one line of the module the app starts with, and `setup` is done to the app. */
  const nest = ({ code = "", setup = "", module = "" }: More) => ({
    "main.ts": `${from}${a}${code}\n@Module({\n  controllers: [A],\n  ${module}\n})\nclass AppModule {}\nasync function start() {\n  const app = await NestFactory.create(AppModule);\n  ${setup}\n  await app.listen(3000);\n}\nstart();\n`,
  });
  const guard = "{ provide: APP_GUARD, useClass: Check }";
  const auth = `@Module({\n  providers: [\n    ${guard},\n  ],\n})\nexport class AuthModule {}`;

  it("is shown for a guard on the app, also when another function puts it there", () => {
    const setup = "if (process.env.LIVE) app.useGlobalGuards(new Check());";
    expect(linesOf(nest({ setup }))).toContain(bare(`  ${setup}`));
    const code = "function protect(app) {\n  app.useGlobalGuards(new Check());\n}";
    const lines = linesOf(nest({ code, setup: "if (process.env.LIVE) protect(app);" }));
    expect(lines).toContain("  if (process.env.LIVE) protect(app)");
    expect(lines).toContain("function protect(app) {");
    const files = {
      ...nest({ code: `import { protect } from "./protect";`, setup: "if (process.env.LIVE) protect(app);" }),
      "protect.ts": `${from}${Check}export ${code}`,
    };
    expect(linesOf(files)).toContain("  if (process.env.LIVE) protect(app)");
    const further = {
      ...nest({ code: `import { setup } from "./setup";`, setup: "if (process.env.LIVE) setup(app);" }),
      "setup.ts": `import { protect } from "./protect";\nexport function setup(app) {\n  protect(app);\n}`,
      "protect.ts": files["protect.ts"],
    };
    expect(linesOf(further)).toContain("  if (process.env.LIVE) setup(app)");
    expect(linesOf(further)).toContain("  protect(app)");
  });
  it("is not looked for where other code calls the method that answers the route", () => {
    const code = `class A { @Get() list() { return []; } @Post() add(@Body() b) { if (b.isDone) return this.list(); } }`;
    const files = nest({ setup: "app.useGlobalGuards(new Check());" });
    const main = files["main.ts"]
      .replace(/class A \{.*\}/, code)
      .replace("{ Controller", "{ Body, Post, Controller");
    expect(main).toContain("isDone");
    expect(linesOf({ "main.ts": main }).join("\n")).not.toContain("isDone");
  });
  it("is shown for a way out between the app and its guard", () => {
    const setup = "if (process.env.OPEN) return app;\n  app.useGlobalGuards(new Check());";
    expect(linesOf(nest({ setup }))).toContain("  if (process.env.OPEN) return app");
  });
  it("is shown for a guard on the app that gets its value later", () => {
    const code =
      "class Open { canActivate() { return true; } }\nlet guard = new Open();\nif (process.env.LIVE) guard = new Check();";
    const lines = linesOf(nest({ code, setup: "app.useGlobalGuards(guard);" }));
    expect(lines).toContain("let guard = new Open()");
    expect(lines).toContain("if (process.env.LIVE) guard = new Check()");
    expect(lines.join("\n")).toContain("getRequest().user");
    const list = "const guards = [];\n  if (process.env.LIVE) guards.push(new Check());";
    const more = linesOf(nest({ setup: `${list}\n  app.useGlobalGuards(...guards);` }));
    expect(more).toContain("  if (process.env.LIVE) guards.push(new Check())");
    expect(more.join("\n")).toContain("getRequest().user");
  });
  it("is shown for a guard in the list of a module", () => {
    const lines = linesOf(nest({ module: `providers: [...(process.env.LIVE ? [${guard}] : [])],` }));
    expect(lines).toContain(`  process.env.LIVE ? [${guard}`);
  });
  it.each([
    ["in a list", "imports: [...(process.env.LIVE ? [AuthModule] : [])],", "process.env.LIVE ? [AuthModule"],
    ["or not at all", "imports: process.env.LIVE ? [AuthModule] : [],", "process.env.LIVE ? [AuthModule"],
    ["or another one", "imports: [process.env.LIVE ? AuthModule : B],", "process.env.LIVE ? AuthModule"],
    [
      "with &&",
      "imports: [process.env.LIVE && AuthModule].filter(Boolean),",
      "process.env.LIVE && AuthModule",
    ],
    [
      "as Nest does it",
      `imports: [ConditionalModule.registerWhen(AuthModule, "LIVE")],`,
      `ConditionalModule.registerWhen(AuthModule, "LIVE")`,
    ],
  ])("is shown for a module that is imported %s", (_what, module, line) => {
    const lines = linesOf(nest({ code: `@Module({}) class B {}\n${auth}`, module }));
    expect(lines).toContain(`  ${line}`);
    expect(lines).toContain(`    ${guard}`);
    expect(lines).toContain("class AuthModule {");
  });
  it("is shown for a module that makes itself, and for its middleware", () => {
    const made = `@Module({})\nclass AuthModule {\n  static forRoot() {\n    return {\n      module: AuthModule,\n      providers: [${guard}],\n    };\n  }\n  configure(consumer) {\n    consumer.apply(Check).forRoutes("*");\n  }\n}`;
    const lines = linesOf(
      nest({ code: made, module: "imports: process.env.LIVE ? [AuthModule.forRoot()] : []," }),
    );
    expect(lines).toContain("  process.env.LIVE ? [AuthModule.forRoot()");
    expect(lines).toContain("  static forRoot() {");
    expect(lines).toContain("  configure(consumer) {");
    expect(lines).toContain(`    consumer.apply(Check).forRoutes("*")`);
    // The name of the class that it is in leads nowhere.
    expect(lines.join("\n")).not.toContain("module: AuthModule");
  });
  it.each([
    ["middleware", "", `consumer.apply(Check).forRoutes("*");`, "  configure(consumer) {"],
    ["guard", `@Module({\n  providers: [${guard}],\n})\n`, "", "class Base {"],
  ])("is shown for the %s of a class above the module", (_what, list, middleware, head) => {
    const code = `${list}class Base {\n  configure(consumer) {\n    ${middleware}\n  }\n}\nclass AuthModule extends Base {}`;
    const lines = linesOf(nest({ code, module: "imports: process.env.LIVE ? [AuthModule] : []," }));
    expect(lines).toContain("  process.env.LIVE ? [AuthModule");
    expect(lines).toContain(head);
  });
  it.each<[string, string, string, string]>([
    [
      "a function that makes a module",
      "imports: process.env.LIVE ? [auth()] : [],",
      `@Module({}) class AuthModule {}\nexport function auth() {\n  return { module: AuthModule, providers: [${guard}] };\n}`,
      "export function auth() {",
    ],
    [
      "one that makes it in parts",
      "imports: process.env.LIVE ? [auth()] : [],",
      `const part = { providers: [${guard}] };\n@Module({}) class AuthModule {}\nexport function auth() {\n  return { module: AuthModule, ...part };\n}`,
      "export function auth() {",
    ],
    [
      "one that makes a module of which the class is missing",
      "imports: process.env.LIVE ? [auth()] : [],",
      `export function auth() {\n  return { module: Missing, providers: [${guard}] };\n}`,
      "export function auth() {",
    ],
    [
      "a method that makes another module",
      "imports: process.env.LIVE ? [auth.forRoot()] : [],",
      `@Module({ providers: [${guard}] }) class Other {}\n@Module({}) export class auth {\n  static forRoot() {\n    return { module: Other };\n  }\n}`,
      "  static forRoot() {",
    ],
    [
      "an object that is a module",
      "imports: process.env.LIVE ? [auth] : [],",
      `@Module({}) class AuthModule {}\nexport const auth = { module: AuthModule, providers: [${guard}] };`,
      `auth = { providers: [${guard}`,
    ],
    [
      "what a module is given by name",
      "imports: process.env.LIVE ? [auth] : [],",
      `const parts = { providers: [${guard}] };\n@Module(parts)\nexport class auth {}`,
      `parts = { providers: [${guard}`,
    ],
    [
      "what a module is given later",
      "imports: process.env.LIVE ? [auth] : [],",
      `const parts = {};\nparts.providers = [${guard}];\n@Module(parts)\nexport class auth {}`,
      "class auth {",
    ],
    [
      "a list of modules",
      "imports: [...(process.env.LIVE ? auth : [])],",
      `@Module({ providers: [${guard}] }) class AuthModule {}\nexport const auth = [AuthModule];`,
      "auth = [AuthModule",
    ],
    [
      "a list that is made of another",
      "providers: process.env.LIVE ? auth : [],",
      `const own = [${guard}];\nexport const auth = own.filter(Boolean);`,
      `own = [${guard}`,
    ],
    [
      "a list with another one behind it",
      "providers: process.env.LIVE ? auth : [],",
      `const own = [${guard}];\nexport const auth = [].concat(own);`,
      `own = [${guard}`,
    ],
    [
      "a list with one more behind it",
      "providers: process.env.LIVE ? auth : [],",
      `const own = ${guard};\nexport const auth = [].concat(own);`,
      `own = ${guard}`,
    ],
    [
      "a list that is said to be of something",
      "providers: process.env.LIVE ? auth : [],",
      `export const auth = [${guard}] as Provider[];`,
      `auth = [${guard}`,
    ],
    [
      "a list with one of two in it",
      "providers: process.env.LIVE ? auth : [],",
      `export const auth = [process.env.OPEN ? 1 : ${guard}];`,
      `auth = [process.env.OPEN ?`,
    ],
    [
      "one of two lists",
      "providers: process.env.LIVE ? auth : [],",
      `export const auth = process.env.OPEN ? [] : [${guard}];`,
      `auth = process.env.OPEN ?`,
    ],
    [
      "a module that is made once and has a name",
      "imports: process.env.LIVE ? [auth] : [],",
      `@Module({}) class M {}\nconst make = () => ({ module: M, providers: [${guard}] });\nexport const auth = make();`,
      "auth = make()",
    ],
    [
      "a list that gets a new value",
      "providers: process.env.LIVE ? auth : [],",
      `export let auth = [];\nauth = [${guard}];`,
      `auth = [${guard}`,
    ],
    [
      "a list that something is added to",
      "providers: process.env.LIVE ? auth : [],",
      `const own = ${guard};\nexport const auth = [];\nauth.push(own);`,
      `own = ${guard}`,
    ],
    [
      "a module of which the parts are made by a function",
      "imports: process.env.LIVE ? [auth] : [],",
      `const parts = () => ({ providers: [${guard}] });\n@Module(parts())\nexport class auth {}`,
      "parts = () => (",
    ],
    [
      "a list that is in a list",
      "providers: process.env.LIVE ? auth : [],",
      `const own = [${guard}];\nexport const auth = [...own];`,
      `own = [${guard}`,
    ],
    [
      "a list of providers",
      "providers: process.env.LIVE ? auth : [],",
      `export const auth = [${guard}];`,
      `auth = [${guard}`,
    ],
    [
      "a function that fills such a list",
      "providers: process.env.LIVE ? auth() : [],",
      `export function auth() {\n  const list = [${guard}];\n  return list;\n}`,
      `export function auth() {\n  list = [${guard}`,
    ],
    [
      "a function that makes such a list",
      "providers: process.env.LIVE ? auth() : [],",
      `export const auth = () => [${guard}];`,
      `auth = () => [${guard}`,
    ],
    ["a provider", "providers: process.env.LIVE ? [auth] : [],", `export const auth = ${guard};`, guard],
    [
      "a provider that is one of two",
      "providers: process.env.LIVE ? [auth] : [],",
      `const other = { provide: "other", useValue: 1 };\nexport const auth = process.env.OPEN ? other : ${guard};`,
      "auth = process.env.OPEN ?",
    ],
    [
      "a function that gives a provider by its name",
      "providers: process.env.LIVE ? [auth()] : [],",
      `export function auth() {\n  const own = ${guard};\n  return own;\n}`,
      "export function auth() {",
    ],
    [
      "a function that makes a provider",
      "providers: process.env.LIVE ? [auth()] : [],",
      `export function auth() {\n  return ${guard};\n}`,
      "export function auth() {",
    ],
  ])("is shown where the name is used, for %s in another file", (_what, module, code, line) => {
    const files = {
      ...nest({ code: `import { auth } from "./auth";`, module }),
      "auth.ts": `${from}${Check}${code}\n`,
    };
    const lines = linesOf(files);
    expect(lines.join("\n")).toContain(guard);
    expect(lines.join("\n")).toMatch(/^ {2}process\.env\.LIVE \? \[?auth(\.forRoot)?(\(\))?$/m);
    expect(lines.join("\n")).toContain(line);
  });
  it("is shown with the class that takes its parts by name", () => {
    const code = `const parts = { providers: [${guard}] };\n@Module(parts)\nclass AuthModule {}`;
    const lines = linesOf(nest({ code, module: "imports: process.env.LIVE ? [AuthModule] : []," }));
    expect(lines).toContain("  process.env.LIVE ? [AuthModule");
    expect(lines).toContain("class AuthModule {");
  });
  it("is not looked for at another call with the same name", () => {
    const code = `@Module({ imports: process.env.MAIL ? [MailModule.forRoot()] : [] })\nexport class auth {\n  static forRoot() {\n    return { module: auth, providers: [${guard}] };\n  }\n}`;
    const module = "imports: process.env.LIVE ? [auth.forRoot()] : [],";
    const files = {
      ...nest({ code: `import { auth } from "./auth";`, module }),
      "auth.ts": `import { MailModule } from "a-mailer";\n${from}${Check}${code}\n`,
    };
    expect(linesOf(files)).toContain("  process.env.LIVE ? [auth.forRoot()");
    expect(linesOf(files).join("\n")).not.toContain("MAIL");
  });
  it("is shown for a module that a function in another file gives", () => {
    const module = `imports: process.env.LIVE ? [auth()] : [],`;
    const files = (above: string) => ({
      ...nest({ code: `import { auth } from "./auth";`, module }),
      "auth.ts": `import { AuthModule } from "./auth.module";\nexport const auth = () => ({ module: AuthModule });\n`,
      "auth.module.ts": `${from}${Check}${above}@Module({\n  providers: [\n    ${guard},\n    ${"x,".repeat(40)}\n  ],\n})\nexport class AuthModule {}\n`,
    });
    // Wherever it is in its own file.
    for (const above of ["", `${"\n".repeat(80)}`]) {
      expect(linesOf(files(above))).toContain("  process.env.LIVE ? [auth()");
    }
  });
  it("is shown with what the module is given, or that is named when there is no room for it", () => {
    const code = `const options = { isGlobal: true };\n@Module({})\nclass AuthModule {\n  static forRoot() {\n    return { module: AuthModule, providers: [${guard}] };\n  }\n}`;
    const module = "imports: process.env.LIVE ? [AuthModule.forRoot(options)] : [],";
    expect(linesOf(nest({ code, module }))).toContain("const options = { isGlobal: true }");
    const long = code.replace("true", `"${"x".repeat(11_000)}"`);
    const { lines, notShown } = sentOf(nest({ code: long, module }));
    expect(lines).toContain("  process.env.LIVE ? [AuthModule.forRoot(options)");
    expect(notShown).toEqual(["options"]);
  });
  it.each([
    ["a provider", "providers", "auth", `const auth = ${guard};`],
    ["a list of providers", "providers", "...auth", `const auth = [${guard}];`],
    ["a function that makes such a list", "providers", "...auth()", `const auth = () => [${guard}];`],
    ["a function that makes a provider", "providers", "auth()", `const auth = () => (${guard});`],
    ["a module", "imports", "auth", `@Module({ providers: [${guard}] }) class auth {}`],
    [
      "a function that makes a module",
      "imports",
      "auth()",
      `@Module({}) class M {}\nconst auth = () => ({ module: M, providers: [${guard}] });`,
    ],
    [
      "a module that makes itself",
      "imports",
      "auth.forRoot()",
      `@Module({})\nclass auth {\n  static forRoot() {\n    return { module: auth, providers: [${guard}] };\n  }\n}`,
    ],
  ])("is shown with the place where the same is always used, for %s", (_what, list, use, code) => {
    const always = `@Module({\n  ${list}: [\n    ${use},\n  ],\n})\nclass Always {}`;
    const atTimes = `@Module({ ${list}: process.env.LIVE ? [${use}] : [] }) class AtTimes {}`;
    for (const imports of ["Always, AtTimes", "AtTimes, Always"]) {
      const files = nest({ code: `${code}\n${always}\n${atTimes}`, module: `imports: [${imports}],` });
      expect(linesOf(files).join("\n")).toMatch(/process\.env\.LIVE \? \[ ?auth/);
      expect(linesOf(files).join("\n")).toMatch(/^ {4}auth/m);
    }
  });
  it.each([
    [
      "middleware that the class above puts there",
      "imports: process.env.LIVE ? [AuthModule] : [],",
      `class Base {\n  configure(consumer) {\n    consumer.apply(Check).forRoutes("*");\n  }\n}\n@Module({})\nclass AuthModule extends Base {\n  configure(consumer) {\n    super.configure(consumer);\n  }\n}`,
      "  process.env.LIVE ? [AuthModule",
    ],
    [
      "middleware next to that of the class above",
      "imports: process.env.LIVE ? [AuthModule] : [],",
      `class Base {\n  configure(consumer) {\n    consumer.apply(Other).forRoutes("*");\n  }\n}\n@Module({})\nclass AuthModule extends Base {\n  configure(consumer) {\n    super.configure(consumer);\n    consumer.apply(Check).forRoutes("*");\n  }\n}\nconst Other = 1;`,
      "  process.env.LIVE ? [AuthModule",
    ],
    [
      "middleware that a function inside puts there",
      "imports: [AuthModule],",
      `@Module({})\nclass AuthModule {\n  configure(consumer) {\n    const add = () => consumer.apply(Check).forRoutes("*");\n    if (process.env.LIVE) add();\n  }\n}`,
      "    if (process.env.LIVE) add()",
    ],
    [
      "what a function adds to a list",
      "providers: list,",
      `const list = [];\nconst own = ${guard};\nfunction add() {\n  list.push(own);\n}\nif (process.env.LIVE) add();`,
      "if (process.env.LIVE) add()",
    ],
    [
      "what a function adds to the list of a module that makes itself",
      "imports: [AuthModule.forRoot()],",
      `@Module({})\nclass AuthModule {\n  static forRoot() {\n    const list = [];\n    const add = () => {\n      list.push(${guard});\n    };\n    if (process.env.LIVE) add();\n    return { module: AuthModule, providers: list };\n  }\n}`,
      "    if (process.env.LIVE) add()",
    ],
  ])("is shown where a function is called, for %s", (_what, module, code, line) => {
    const lines = linesOf(nest({ code, module }));
    expect(lines.join("\n")).toMatch(/useClass: Check|apply\(Check\)/);
    expect(lines).toContain(line);
  });
  it("is shown for what is added to a list by name", () => {
    const own = `const own = ${guard};`;
    const code = `const list = [];\n${own}\nif (process.env.LIVE) list.push(own);`;
    expect(linesOf(nest({ code, module: "providers: list," }))).toContain("if (process.env.LIVE)  own");
    const first = code.replace("push", "unshift");
    expect(linesOf(nest({ code: first, module: "providers: list," }))).toContain(
      "if (process.env.LIVE)  own",
    );
    // In an object that a module is made of, and in another file than the list.
    const parts = `const parts = { providers: [] };\n${own}\nif (process.env.LIVE) parts.providers.push(own);\n@Module(parts) class B {}`;
    expect(linesOf(nest({ code: parts, module: "imports: [B]," }))).toContain("if (process.env.LIVE)  own");
    const files = {
      ...nest({ code: `import { list } from "./list";`, module: "providers: list," }),
      "list.ts": "export const list = [];\n",
      "fill.ts": `import { list as all } from "./list";\n${from}${Check}${own}\nif (process.env.LIVE) all.push(own);\n`,
    };
    expect(linesOf(files)).toContain("if (process.env.LIVE)  own");
    // Asking for a list puts nothing in it.
    const asked = `const list = [];\nconst other = list || [${guard}];`;
    expect(linesOf(nest({ code: asked, module: "providers: list," })).join("\n")).not.toContain(guard);
    // The object has no such list when it is made.
    const late = `const parts = {} as ModuleMetadata;\nparts.providers = [${guard}];\n@Module(parts) class B {}`;
    expect(linesOf(nest({ code: late, module: "imports: [B]," })).join("\n")).toContain(guard);
  });
  it("is named when a list is made by something that is built in", () => {
    const code = `const all = { check: ${guard} };`;
    const named = (list: string) => sentOf(nest({ code, module: `providers: ${list},` })).notShown;
    expect(named("Object.values(all)")).toEqual(["Object.values(all)"]);
    // These have nothing of the app's own in them, so it is the guard that is named: it was seen nowhere.
    expect(named(`Object.values("all")`)).toEqual([guard]);
    expect(named("Object.values(process.env)")).toEqual([guard]);
  });
  it("is shown for a function that gives one of two modules", () => {
    const code = `@Module({}) class B {}\n${auth}\nfunction pick() {\n  if (!process.env.LIVE) return B;\n  return AuthModule;\n}`;
    const lines = linesOf(nest({ code, module: "imports: [pick()]," }));
    expect(lines).toContain(`    ${guard}`);
    expect(lines).toContain("  if (!process.env.LIVE) return B");
  });
  it("is shown for what a module gives back only at times", () => {
    const made = `@Module({})\nclass AuthModule {\n  static forRoot(isLive) {\n    if (!isLive) return { module: AuthModule };\n    return { module: AuthModule, providers: [${guard}] };\n  }\n}`;
    const lines = linesOf(nest({ code: made, module: "imports: [AuthModule.forRoot(process.env.LIVE)]," }));
    expect(lines).toContain("    if (!isLive) return { module: AuthModule }");
  });
  it("is shown for an object that is a module, and for a function that picks one", () => {
    const object = `imports: [...(process.env.LIVE ? [{ module: B, providers: [${guard}] }] : [])],`;
    const b = "@Module({}) class B {}";
    expect(linesOf(nest({ code: b, module: object })).join("\n")).toContain("process.env.LIVE ? [");
    const pick = `${b}\n${auth}\nfunction pick() {\n  return process.env.LIVE ? AuthModule : B;\n}`;
    expect(linesOf(nest({ code: pick, module: "imports: [pick()]," }))).toContain(
      "  process.env.LIVE ? AuthModule",
    );
  });
  it("is shown for a module that is imported by one with a condition", () => {
    const code = `${auth}\n@Module({ imports: [AuthModule] })\nclass CoreModule {}`;
    const lines = linesOf(nest({ code, module: "imports: [...(process.env.LIVE ? [CoreModule] : [])]," }));
    expect(lines).toEqual(
      expect.arrayContaining([
        "class AuthModule {",
        "imports: [AuthModule",
        "class CoreModule {",
        "  process.env.LIVE ? [CoreModule",
      ]),
    );
  });
  it("is shown for a package that may be a check", () => {
    const code = `import { KeycloakModule } from "nest-keycloak-connect";`;
    const lines = linesOf(nest({ code, module: "imports: process.env.LIVE ? [KeycloakModule] : []," }));
    expect(lines).toContain("  process.env.LIVE ? [KeycloakModule");
    const core = `${code}\n@Module({ imports: [KeycloakModule] })\nclass CoreModule {}`;
    const all = linesOf(nest({ code: core, module: "imports: process.env.LIVE ? [CoreModule] : []," }));
    expect(all).toContain("  process.env.LIVE ? [CoreModule");
    expect(all).toContain("imports: [KeycloakModule");
    expect(all).toContain("class CoreModule {");
  });
  it("is about a package that is named by all of it, when it is too long to be shown", () => {
    const code = `import { KeycloakModule } from "nest-keycloak-connect";`;
    const use = `KeycloakModule.register("${"x".repeat(11_000)}")`;
    expect(sentOf(nest({ code, module: `imports: [${use}],` })).notShown).toEqual([use.slice(0, 60)]);
  });
  it("is not about the module that the app starts with", () => {
    const files = nest({ module: `providers: [${guard}],` });
    const main = files["main.ts"].replace(
      "await NestFactory.create(AppModule)",
      "global.X || (await NestFactory.create(AppModule))",
    );
    expect(main).toContain("global.X");
    expect(linesOf({ "main.ts": main }).join("\n")).not.toContain("global.X");
  });
  it("is not shown when nothing decides about it", () => {
    const code = `${auth}\n@Module({ imports: [AuthModule] })\nclass CoreModule {}`;
    const lines = linesOf(nest({ code, module: "imports: [CoreModule, AuthModule]," }));
    expect(lines).toContain(`    ${guard}`);
    expect(lines.join("\n")).not.toMatch(/class \w+Module|imports/);
  });
});

describe("a condition", () => {
  it("is named when it does not fit", () => {
    const long = `["${"x".repeat(11_000)}"].includes(process.env.MODE)`;
    const { lines, notShown } = sentOf(express(`if (${long}) {\n  app.use(check);\n}`));
    expect(notShown).toEqual([long.slice(0, 60)]);
    expect(lines.join("\n")).toContain("app.use(check)");
  });
  it("is named on one line", () => {
    const { notShown } = sentOf(
      express(`if (LIVE &&\n    ["${"x".repeat(11_000)}"]) {\n  app.use(check);\n}`),
    );
    expect(notShown).toEqual([`LIVE && ["${"x".repeat(46)}`]);
  });
  it("takes room only once, however many checks it is about", () => {
    const long = (length: number) => `"${"x".repeat(length)}"`;
    const uses = Array.from({ length: 8 }, () => `    server.use(check, ${long(200)});`).join("\n");
    const code = `function protect(server, a = ${long(2_000)}) {\n  if ([${long(3_000)}].includes(a)) {\n${uses}\n  }\n}\nif (process.env.LIVE) protect(app, ${long(2_000)});`;
    const { lines, notShown } = sentOf(express(code));
    expect(notShown).toEqual([]);
    expect(lines.filter((l) => l.includes("server.use(check"))).toHaveLength(8);
    expect(lines.join("\n")).toContain(`function protect(server, a = ${long(2_000)}) {`);
  });
  it("is found in an app where everything calls everything", () => {
    const names = Array.from({ length: 12 }, (_, i) => `f${i}`);
    const all = names.map((f) => `  if (process.env.${f}) ${f}(server);`).join("\n");
    const code = names.map((f) => `function ${f}(server) {\n  server.use(check);\n${all}\n}`).join("\n");
    const files = {
      "app.js": `import Fastify from "fastify";\nconst app = Fastify();\n${check}\n${code}\nf0(app);\napp.get("/a", async () => []);`,
    };
    expect(linesOf(files)).toContain("  if (process.env.f1) f1(server)");
  });
  it("is shown with what it is about, or that is named when there is no room for it", () => {
    const isLive = `const isLive = process.env.NODE_ENV === "production";`;
    const use = "if (isLive) app.use(check);";
    expect(linesOf(express(`${isLive}\n${use}`))).toContain(bare(isLive));
    const long = `const isLive = ["${"x".repeat(11_000)}"].includes(process.env.MODE);`;
    const { lines, notShown } = sentOf(express(`${long}\n${use}`));
    expect(lines).toContain(bare(use));
    expect(notShown).toEqual(["isLive"]);
  });
  it("counts as code that changed", () => {
    const hash = (code: string) => sentOf(express(code)).hash;
    const live = hash("if (process.env.LIVE) app.use(check);");
    expect(live).not.toBeNull();
    expect(hash("if (process.env.OTHER) app.use(check);")).not.toBe(live);
    expect(hash("app.use(check);")).not.toBe(live);
    expect(hash("if (process.env.LIVE) app.use(check);\nif (process.env.X) warn();")).toBe(live);
  });
});

describe("the size of what is sent", () => {
  const nest = (guard: string, code: string) =>
    `import { Controller, Get, Module } from "@nestjs/common";\nimport { APP_GUARD, NestFactory } from "@nestjs/core";\n${code}\n@Controller("a") class A { @Get() a() { return []; } }\n@Module({\n  controllers: [A],\n  providers: [...(process.env.LIVE ? [${guard}] : [])],\n})\nclass AppModule {}\nNestFactory.create(AppModule);`;
  it.each<[string, (text: string) => Files]>([
    [
      "a check in an Express app",
      (x) => express(`if (process.env.LIVE) {\n  app.use((req, res, next) => next("${x}"));\n}`),
    ],
    [
      "a check on all of a group",
      (x) => ({
        "app.js": `import express from "express";\nconst app = express();\nconst r = express.Router();\nr.use((req, res, next) => next("${x}")).get("/a", (req, res) => res.json([])).get("/b", (req, res) => res.json([]));\napp.use(r);`,
      }),
    ],
    [
      "two hooks in a function of a Fastify app",
      (x) => ({
        "app.js": `import Fastify from "fastify";\nconst app = Fastify();\nfunction protect(server, note = "${"y".repeat(400)}") {\n  server.addHook("onRequest", async () => 1);\n  server.addHook("onRequest", async () => "${x}");\n}\nif (process.env.LIVE) protect(app);\napp.get("/a", async () => []);`,
      }),
    ],
    [
      "a hook in a function with a long head",
      (x) => ({
        "app.js": `import Fastify from "fastify";\nconst app = Fastify();\nfunction protect(server, note = "${"y".repeat(400)}") {\n  server.addHook("onRequest", async () => "${x}");\n}\nif (process.env.LIVE) protect(app);\napp.get("/a", async () => []);`,
      }),
    ],
    [
      "a guard in a NestJS app",
      (x) => ({
        "main.ts": nest(
          "{ provide: APP_GUARD, useClass: Check }",
          `class Check { canActivate() { return "${x}"; } }`,
        ),
      }),
    ],
    [
      "one that is made on the spot in a NestJS app",
      (x) => ({
        "main.ts": nest(`{ provide: APP_GUARD, useValue: { canActivate: () => "${x}" } }`, ""),
      }),
    ],
  ])("is never more than may be sent, and the route is always sent: %s", (_what, files) => {
    const sent = (length: number) => sentOf(files("x".repeat(length)));
    let [fits, tooLong] = [0, MAX_CODE];
    while (tooLong - fits > 1) {
      const half = Math.floor((fits + tooLong) / 2);
      if (sent(half).notShown.length === 0) fits = half;
      else tooLong = half;
    }
    expect(sent(fits).size).toBeGreaterThan(MAX_CODE - 150);
    for (let length = fits - 40; length < fits + 40; length++) {
      const { size, notShown } = sent(length);
      expect(size).toBeLessThanOrEqual(MAX_CODE);
      expect(notShown.length > 0).toBe(length > fits);
    }
    // What only helps to read it never takes the room of what has to be known.
    for (let length = fits - 600; length < fits; length += 20) expect(sent(length).notShown).toEqual([]);
  });
});
