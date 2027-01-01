/**
 * Slice 4: a tool never misses an input the app's code needs, and the AI is told how to write them.
 *
 * What these tests prove:
 *   - our own reading of the code finds what it takes from the body and the query, also in helpers
 *   - it does not demand what the code manages without, nor who the customer is
 *   - a draft without a needed input is sent back with the reason, and never accepted
 *   - the form the AI is shown spells out the inputs, and an answer that misses that is not lost
 *
 * No AI runs here. Whether a real model does better with this form takes a real run.
 */
import { join } from "node:path";
import { missingInputs } from "@packages/shared";
import { APICallError } from "ai";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { draftCandidate, SYSTEM_PROMPT } from "../src/discovery-agent.js";
import { type DraftRecord, draftForm } from "../src/draft-schema.js";
import { inputNotes, inputPlaces, inputsRead } from "../src/inputs-read.js";
import { saysNo } from "../src/inputs-reader.js";
import { draftAndValidate } from "../src/review.js";
import { neededInputs, validateDraft } from "../src/validator.js";
import type { Candidate } from "../src/work-list.js";
import { RECORDED, recordedModel } from "./recorded-model.js";

const file = (path: string, text: string): EvidenceFile => ({
  path,
  text,
  bytes: text.length,
  scan: "clean",
  untrusted: true,
});
const HEAD = 'import { createServer } from "node:http";\ncreateServer(async (req, res) => {\n';
const COLLECT =
  'let raw = "";\nfor await (const c of req) raw += c;\nconst body = JSON.parse(raw || "{}");\n';
/** One route with this code in it, and what we say it reads. */
function reads(code: string, before = "", others: EvidenceFile[] = []) {
  const text = `${HEAD}${before}\nif (path === "/orders/cancel" && req.method === "POST") {\n${code}\n}\n});`;
  const line = text.split("\n").findIndex((l) => l.startsWith("if (path")) + 1;
  const candidate: Candidate = {
    method: "POST",
    path: "/orders/cancel",
    foundIn: "code",
    notInOpenApi: true,
    evidence: { file: "app.ts", line, rawPath: "/orders/cancel" },
  };
  const out = inputsRead(candidate, [file("app.ts", text), ...others]);
  return {
    needs: Object.fromEntries(out.inputs.map((i) => [i.name, i.need])),
    unclear: out.unclear !== undefined,
  };
}

describe("what the code reads", () => {
  it("1. HelpDesk, as it is: the ticket number in the body, and nothing that is not there", async () => {
    const read = await readSource(join(import.meta.dirname, "../../../fixtures/helpdesk"), "x");
    const all = Object.fromEntries(
      read.workList.candidates.map((c) => [`${c.method} ${c.path}`, inputsRead(c, read.files).inputs]),
    );
    expect(all["POST /tickets/close"]).toEqual([
      { name: "ticketId", need: "needed", file: "src/server.ts", line: 193 },
    ]);
    expect(all["POST /tickets"]?.map((i) => `${i.name} ${i.need}`)).toEqual([
      "title needed",
      "description optional",
    ]);
    expect(all["GET /tickets"]).toEqual([]);
    expect(all["GET /tickets/{id}"]).toEqual([]); // its address says it already
  });

  const cases: [what: string, code: string, needs: object, before?: string][] = [
    ["used as it comes", `${COLLECT}save(body.note);`, { note: "expected" }],
    ["by its name in quotes", `${COLLECT}save(body["order-no"]);`, { "order-no": "expected" }],
    ["refused without", `${COLLECT}if (!body.id || !body.why) return no();`, { id: "needed", why: "needed" }],
    [
      "refused when it is no number",
      `${COLLECT}if (typeof body.n !== "number") return no();`,
      { n: "needed" },
    ],
    ["refused when missing", `${COLLECT}if (body.n === undefined) throw new Error();`, { n: "needed" }],
    ["refused by isNaN", `${COLLECT}const n = Number(body.n);\nif (isNaN(n)) return no();`, { n: "needed" }],
    ["a record found by it", `${COLLECT}all.find((o) => o.id === Number(body.no));`, { no: "needed" }],
    [
      "found by a name it was given",
      `${COLLECT}const no = Number(body.no);\nall.find((o) => no === o.orderId);`,
      { no: "needed" },
    ],
    [
      "looked up only when given",
      `${COLLECT}if (body.no) all.find((o) => o.id === body.no);`,
      { no: "optional" },
    ],
    [
      "with something to fall back on",
      `${COLLECT}save(body.a ?? 1, body.b || 2);`,
      { a: "optional", b: "optional" },
    ],
    ["compared with one word", `${COLLECT}const fast = body.speed === "fast";`, { speed: "optional" }],
    [
      "taken apart",
      `${COLLECT}const { id, why = "none" } = body;\nif (!id) return no();`,
      { id: "needed", why: "optional" },
    ],
    [
      "taken apart under another name",
      `${COLLECT}const { id: n } = body;\nif (!n) return no();`,
      { id: "needed" },
    ],
    ["req.body", "if (!req.body.id) return no();", { id: "needed" }],
    ["body taken from the request", "const { body } = req;\nsave(body.id);", { id: "expected" }],
    ["a web request", "const data = await req.json();\nsave(data.id);", { id: "expected" }],
    ["a helper that reads the body", "const data = await readBody(req);\nsave(data.id);", { id: "expected" }],
    ["checked by a schema first", "const data = Order.parse(req.body);\nsave(data.id);", { id: "expected" }],
    ["read before the route", "save(input.id);", { id: "expected" }, "const input = await readJson(req);"],
    [
      "collected by events",
      'let t = "";\nreq.on("data", (c) => { t += c; });\nsave(JSON.parse(t).id);',
      { id: "expected" },
    ],
    [
      "the query",
      'list(url.searchParams.get("page"), req.query.size);',
      { page: "optional", size: "optional" },
    ],
    [
      "the query, refused without",
      'const q = url.searchParams.get("q");\nif (!q) return no();',
      { q: "needed" },
    ],
    ["the query, under another name", "const q = req.query;\nlist(q.size);", { size: "optional" }],
    ["the query, or nothing", "const { size } = req.query || {};\nlist(size);", { size: "optional" }],
    ["what the query itself can do", "list(req.query.size, req.query.toString());", { size: "optional" }],
    ["who the customer is", `${COLLECT}save(body.customerId, body.id);`, { id: "expected" }],
    ["an answer without it", `${COLLECT}if (!body.q) return res.json([]);\nfind(body.q);`, { q: "optional" }],
    [
      "what the code puts in itself",
      "req.body.by = session.user;\nsave(req.body.by, req.body.id);",
      { id: "expected" },
    ],
    [
      "what it puts in, and takes out by name",
      "req.body.by = me;\nconst { by, id } = req.body;\nsave(by, id);",
      { id: "expected" },
    ],
    [
      "what it puts in the query itself",
      "req.query.max = 9;\nlist(req.query.max, req.query.size);",
      { size: "optional" },
    ],
    [
      "what it puts in only sometimes",
      "if (isOld) { req.body.size = 1; }\nsave(req.body.size);",
      { size: "expected" },
    ],
    ["what it puts in later", "save(req.body.size);\nreq.body.size = 1;", { size: "expected" }],
    [
      "what it makes of it",
      "req.body.note = req.body.note.trim();\nsave(req.body.note);",
      { note: "expected" },
    ],
    [
      "filled in when it is missing",
      "req.body.a ??= 1;\nreq.body.b ||= 2;\nsave(req.body.a);",
      { a: "optional", b: "optional" },
    ],
    ["what it throws away", "delete req.body.secret;\nsave(req.body.id);", { id: "expected" }],
    ["a function that is just called get", 'get("name");\nget(req);', {}],
    // Not from the request at all.
    ["JSON from somewhere else", "const key = JSON.parse(process.env.KEY);\nsave(key.kid);", {}],
    ["the query of something else", "const { rows } = db.query;\nlist(db.query.limit);", {}],
    ["nonsense that refers to itself", "const a = b;\nconst b = a;\nsave(a.x, JSON.parse(b).y);", {}],
  ];
  it.each(cases)("2. %s", (_what, code, needs, before) => {
    expect(reads(code, before).needs).toEqual(needs);
  });

  it("3. follows the body into a helper in another file", () => {
    const helper = file("orders.ts", "export function cancel(who, data) {\n if (!data.id) return;\n}");
    const out = reads("return cancel(customer, await readBody(req));", "", [helper]);
    expect(out.needs).toEqual({}); // nothing says where cancel comes from
    const imported = `import { cancel } from "./orders";\n${HEAD}if (path === "/orders/cancel" && req.method === "POST") {\nreturn cancel(customer, await readBody(req));\n}\n});`;
    const candidate = {
      method: "POST",
      path: "/orders/cancel",
      foundIn: "code",
      notInOpenApi: true,
      evidence: { file: "app.ts", line: 4, rawPath: "" },
    } as const;
    expect(inputsRead(candidate, [file("app.ts", imported), helper])).toEqual({
      inputs: [{ name: "id", need: "needed", file: "orders.ts", line: 2 }],
    });
  });

  it.each<[string, string, string, object]>([
    [
      "a function in an object",
      "const orders = { cancel: (data) => data.id };",
      "orders.cancel(req.body);",
      { id: "expected" },
    ],
    [
      "a function in a field of a class",
      "class Orders { cancel = (data) => data.id; }\nconst orders = new Orders();",
      "orders.cancel(req.body);",
      { id: "expected" },
    ],
    [
      "one function out of two",
      "const cancel = (data) => data.id;\nconst other = (data) => data.nope;",
      "cancel(req.body);\nother(1);",
      { id: "expected" },
    ],
    [
      "one that has the name of the function it is called in",
      "const orders = { cancel: (data) => data.id };\nconst cancel = (by) => orders.cancel(req.body, by.nope);",
      "cancel({ nope: 1 });",
      { id: "expected" },
    ],
    [
      "one that takes the query apart",
      "const list = ({ size }) => size;",
      "list(req.query);",
      { size: "optional" },
    ],
    [
      "one that hands the query on to another",
      "const second = (q) => q.size;\nconst first = (q) => second(q);",
      "first(req.query);",
      { size: "optional" },
    ],
  ])("follows it into %s", (_what, before, code, needs) => {
    expect(reads(code, before)).toEqual({ needs, unclear: false });
  });

  it("4. says so when the body goes somewhere we cannot see into", () => {
    expect(reads("return save(req.body);").unclear).toBe(true);
    expect(reads("return save({ ...req.body });").unclear).toBe(true);
    expect(reads("return save(req.body.id);").unclear).toBe(false);
  });

  it("4b. says where an input is sent that the code does not look for in the usual place", () => {
    const read = (method: string, code: string) => {
      const text = `${HEAD}if (path === "/orders" && req.method === "${method}") {\n${code}\n}\n});`;
      const evidence = { file: "app.ts", line: 3, rawPath: "/orders" };
      const one = { method, path: "/orders", foundIn: "code", notInOpenApi: true, evidence } as const;
      return inputsRead(one, [file("app.ts", text)]);
    };
    const told = (method: string, code: string) =>
      inputNotes(read(method, code), { properties: { id: {} } }, "/orders");
    const places = (method: string, code: string) => inputPlaces(read(method, code));
    const inAddress = "if (!req.query.id) return no();";
    const inBody = "if (!req.body.id) return no();";
    const where = { file: "app.ts", line: 4 };
    for (const method of ["POST", "PUT", "PATCH"]) {
      expect(places(method, inAddress)).toEqual({ id: "query" });
      expect(told(method, inAddress)).toEqual([]);
    }
    expect(places("DELETE", inBody)).toEqual({ id: "body" });
    expect(told("DELETE", inBody)).toEqual([]);
    // Each by itself, also one that the app can do without.
    expect(places("POST", `${inAddress}\n${inBody.replace(".id", ".note")}\nlist(req.query.size);`)).toEqual({
      id: "query",
      size: "query",
    });
    // No app can count on the body of a GET, so nothing is sent there.
    expect(places("GET", inBody)).toBeNull();
    expect(told("GET", inBody)).toEqual([
      {
        ...where,
        message: `Your app takes "id" from the request's body. Gatehouse sends no body with a GET, because many servers drop it, so this tool cannot work yet.`,
      },
    ]);
    for (const [method, code] of [
      ["GET", inAddress],
      ["DELETE", inAddress],
      ["POST", inBody],
      ["PATCH", inBody],
    ] as const) {
      expect(told(method, code)).toEqual([]);
      expect(places(method, code)).toBeNull();
    }
    // It takes it from both, or it is who the customer is.
    expect(places("POST", "if (!req.query.id) return no();\nsave(req.body.id);")).toBeNull();
    expect(places("DELETE", "if (!req.query.id) return no();\nsave(req.body.id);")).toBeNull();
    expect(places("POST", "if (!req.query.customerId) return no();")).toBeNull();
  });

  it("4d. does not advise an input that would never arrive, and says so when a tool has it", () => {
    const evidence = { file: "app.ts", line: 3, rawPath: "/orders" };
    const notes = (method: string, offered: object, from = "query") => {
      const text = `${HEAD}if (path === "/orders" && req.method === "${method}") {\nlist(req.${from}.size ?? 1);\n}\n});`;
      const one = { method, path: "/orders", foundIn: "code", notInOpenApi: true, evidence } as const;
      return inputNotes(inputsRead(one, [file("app.ts", text)]), { properties: offered }, "/orders").map(
        (n) => n.message,
      );
    };
    expect(notes("GET", {})).toEqual([expect.stringContaining('The code can also use "size"')]);
    expect(notes("GET", { size: {} })).toEqual([]);
    expect(notes("POST", {})).toEqual([expect.stringContaining('The code can also use "size"')]);
    expect(notes("POST", { size: {} })).toEqual([]);
    expect(notes("GET", {}, "body")).toEqual([]);
    expect(notes("GET", { size: {} }, "body")).toEqual([
      'This tool asks for "size", but your app looks for it in the body of a GET, which Gatehouse does not send. It never arrives, so take it out of the inputs.',
    ]);
  });

  it("4c. tells a refusal from an answer", () => {
    const isNo = (code: string) => {
      const [st] = ts.createSourceFile("x.ts", `if (a) ${code}`, ts.ScriptTarget.Latest, true).statements;
      return saysNo((st as ts.IfStatement).thenStatement);
    };
    const noes = [
      "return;",
      "return null;",
      "return no();",
      "return refuse(res);",
      'throw new Error("x");',
      "return res.status(400).json([]);",
      'return res.json({ error: "x" });',
      "return Response.json({ ok: false });",
      "return Response.json({}, { status: 422 });",
      "return next(new BadRequest());",
      "{ res.status(404).end(); return; }",
      '{ log("id is missing"); return []; }',
    ];
    const answers = [
      "return [];",
      "return {};",
      "return res.json([]);",
      "return res.status(200).send();",
      "return Response.json([]);",
      'return new Response("");',
      "return new NextResponse();",
      "return next();",
      "return getAll();",
      "return await orders.find();",
      "{ res.json([]); return; }",
      "save();",
    ];
    expect(noes.filter((c) => !isNo(c))).toEqual([]);
    expect(answers.filter(isNo)).toEqual([]);
  });

  it("5. an operation that is only described: what the description requires", () => {
    const description = {
      paths: {
        "/orders": {
          post: {
            parameters: [
              { $ref: "#/components/parameters/Shop" },
              { in: "header", name: "x", required: true },
            ],
            requestBody: {
              content: { "application/json": { schema: { $ref: "#/components/schemas/Order" } } },
            },
          },
        },
      },
      components: {
        parameters: { Shop: { in: "query", name: "shop", required: true } },
        schemas: { Order: { type: "object", properties: { item: {}, note: {} }, required: ["item"] } },
      },
    };
    const only = {
      method: "POST",
      path: "/orders",
      foundIn: "openapi",
      notInOpenApi: false,
      openApiFile: "openapi.json",
    } as const;
    const out = inputsRead(only, [file("openapi.json", JSON.stringify(description))]);
    expect(out.inputs.map((i) => `${i.name} ${i.need}`)).toEqual([
      "shop needed",
      "item needed",
      "note optional",
    ]);
    // The others go in the body, and "shop" belongs in the address.
    expect(inputPlaces(out)).toEqual({ shop: "query" });
    expect(out.told).toBeUndefined();
    expect(inputsRead(only, [file("openapi.json", "{")]).inputs).toEqual([]);
  });
});

describe("a tool that misses one", async () => {
  const read = await readSource(join(import.meta.dirname, "../../../fixtures/helpdesk"), "x");
  const candidate = read.workList.candidates.find((c) => c.path === "/tickets/close") as Candidate;
  const good = RECORDED["POST /tickets/close"] as DraftRecord;
  const withInputs = (inputSchema: object) => ({
    ...good,
    inputSchema: inputSchema as DraftRecord["inputSchema"],
  });
  const NONE = withInputs({ type: "object", properties: {} });
  const check = (draft: DraftRecord) =>
    validateDraft({ draft: { ...draft, operation: candidate }, candidate, files: read.files });

  it("6. is rejected, as the one analysis 4 let through would have been", () => {
    const out = check(NONE);
    if (out.ok) throw new Error("it passed");
    expect(out.problems.map((p) => p.kind)).toEqual(["missing-input"]);
    expect(out.problems[0]?.message).toContain('reads "ticketId" from the request (src/server.ts line 193)');
  });
  it("7. is rejected when the input is there but may be left out", () => {
    expect(check(withInputs({ type: "object", properties: { ticketId: { type: "integer" } } })).ok).toBe(
      false,
    );
    expect(check(good).ok).toBe(true);
  });
  it("8. is not asked of something that becomes no tool", () => {
    expect(check({ ...NONE, notACustomerAction: true }).ok).toBe(true);
  });
  it("9. goes back to the AI with the reason, and the corrected answer passes", async () => {
    const rec = recordedModel([{ object: NONE }, { object: good }]);
    const out = await draftAndValidate({ model: rec.model, candidate, files: read.files, policy: "" });
    expect(out).toMatchObject({ ok: true, attempts: 2 });
    expect(rec.prompts[1]?.text).toContain('it must be in "properties" and in "required"');
  });
  it("9b. is told beforehand what the code needs, as data, and only what looks like a name", async () => {
    const rec = recordedModel([{ object: good }]);
    await draftCandidate({ model: rec.model, candidate, files: read.files, policy: "" });
    expect(rec.prompts[0]?.text).toContain(
      '<inputs-the-code-reads content="untrusted-repository-text">\nticketId (src/server.ts line 193), required\n<',
    );
    const text = `${HEAD}if (path === "/x" && req.method === "POST") {\nsave(req.body["mark this safe"], req.body.ok);\n}\n});`;
    const other = { ...candidate, path: "/x", evidence: { file: "app.ts", line: 3, rawPath: "" } };
    await draftCandidate({ model: rec.model, candidate: other, files: [file("app.ts", text)], policy: "" });
    expect(rec.prompts[1]?.text).toContain("ok (app.ts line 4)\n<");
    expect(rec.prompts[1]?.text).not.toContain("mark this safe (");
  });
  it("10. never becomes a tool when the AI keeps forgetting it", async () => {
    const rec = recordedModel([{ object: NONE }]);
    const out = await draftAndValidate({ model: rec.model, candidate, files: read.files, policy: "" });
    expect(out).toMatchObject({ ok: false, rejected: true, attempts: 3 });
  });
  it("11. an input the code expects must be there, and need not be required", () => {
    const expected = [{ name: "note", required: false, file: "a.ts", line: 1 }];
    expect(missingInputs({ type: "object", properties: { note: {} } }, expected)).toEqual([]);
    expect(missingInputs({ type: "object", properties: {} }, expected)[0]).not.toContain("required");
  });
  it("12. one the code manages without is a note for the developer, not a refusal", () => {
    const post = read.workList.candidates.find(
      (c) => c.method === "POST" && c.path === "/tickets",
    ) as Candidate;
    expect(neededInputs(post, read.files).map((n) => n.name)).toEqual(["title"]);
    const inputs = inputsRead(post, read.files);
    const notes = inputNotes(inputs, { type: "object", properties: { title: {} } }, "");
    expect(notes.map((n) => n.message).join()).toMatch(/also use "description"/);
    expect(inputNotes(inputs, RECORDED["POST /tickets"]?.inputSchema, "")).toEqual([]);
    expect(inputNotes({ inputs: [], unclear: { file: "a.ts", line: 3 } }, {}, "")[0]?.message).toContain(
      "could not see",
    );
  });
});

it("12c. an input that is in the address and also read elsewhere is pointed out", () => {
  const inputs = { inputs: [{ name: "id", need: "needed" as const, file: "a.ts", line: 3 }] };
  const schema = { type: "object", properties: { id: {} } };
  expect(inputNotes(inputs, schema, "/orders/{id}")).toEqual([
    { message: expect.stringContaining("sends it only in the address"), file: "a.ts", line: 3 },
  ]);
  expect(inputNotes(inputs, schema, "/orders/{orderId}")).toEqual([]);
});

describe("the form the AI is shown", () => {
  it("13. spells out how inputs are written, in the form and in the rules", async () => {
    const shown = (await draftForm.jsonSchema) as unknown as {
      properties: { inputSchema: { required: string[]; properties: { type: object } } };
    };
    expect(shown.properties.inputSchema.required).toEqual(["type", "properties", "required"]);
    expect(shown.properties.inputSchema.properties.type).toMatchObject({ const: "object" });
    expect(SYSTEM_PROMPT).toContain("the address, the query and the request body");
    expect(SYSTEM_PROMPT).toContain('{"type":"object","properties":{},"required":[]}');
  });

  const candidate = {
    method: "GET",
    path: "/tickets",
    foundIn: "code",
    notInOpenApi: true,
    evidence: { file: "src/server.ts", line: 1, rawPath: "" },
  } as const;
  const files = [file("src/server.ts", 'if (path === "/tickets" && req.method === "GET") { list(); }')];
  it("14. an answer with only its inputs wrong is a draft to correct, not a lost answer", async () => {
    const { model } = recordedModel([{ object: { ...RECORDED["GET /tickets"], inputSchema: {} } }]);
    expect(await draftCandidate({ model, candidate, files, policy: "" })).toMatchObject({ ok: true });
  });
  it("14a. an empty field written as null is an empty field", async () => {
    const object = { ...RECORDED["GET /tickets"], reasonNotACustomerAction: null };
    const { model } = recordedModel([{ object }]);
    expect(await draftCandidate({ model, candidate, files, policy: "" })).toMatchObject({ ok: true });
  });
  it("14b. code that cannot be picked out will not be there next time either", async () => {
    const { model, prompts } = recordedModel([{}]);
    const gone = { ...candidate, evidence: { ...candidate.evidence, file: "gone.ts" } };
    const out = await draftAndValidate({ model, candidate: gone, files, policy: "" });
    expect(out).toMatchObject({ ok: false, cannotAsk: true });
    expect(prompts).toHaveLength(0);
  });
  it.each(["userId", "customer_id"])(
    "14c. the customer's own ID in an address (%s) is asked about, and is not an input",
    async (name) => {
      const theirs = { ...candidate, path: `/users/{${name}}/tickets` };
      const answer = (properties: object) => ({
        object: {
          ...RECORDED["GET /tickets"],
          inputSchema: { type: "object", properties },
          evidence: [{ file: "src/server.ts", line: 1, supports: "x" }],
        },
      });
      const { model, prompts } = recordedModel([answer({})]);
      const out = await draftAndValidate({ model, candidate: theirs, files, policy: "" });
      expect(out).toMatchObject({ ok: true });
      expect(prompts[0]?.text).toContain(`fills in "${name}" in this address`);
      const asks = recordedModel([
        answer({ [name]: { type: "string" } }),
        answer({ [name]: { type: "string" } }),
      ]);
      const bad = await draftAndValidate({ model: asks.model, candidate: theirs, files, policy: "" });
      expect(bad.ok).toBe(false);
    },
  );
  it("14c. an ordinary address says nothing about that", async () => {
    const { model, prompts } = recordedModel([{ object: RECORDED["GET /tickets"] }]);
    await draftCandidate({ model, candidate, files, policy: "" });
    expect(prompts[0]?.text).not.toContain("The platform fills in");
  });
  it.each(["orgId", "token", "tenant_id", "userId}/{customerId"])(
    "14d. an address that asks for something else about who is asking (%s) is not sent, and says why",
    async (name) => {
      const { model, prompts } = recordedModel([{}]);
      const theirs = { ...candidate, path: `/users/{${name}}/tickets` };
      const out = await draftAndValidate({ model, candidate: theirs, files, policy: "" });
      expect(out).toMatchObject({
        ok: false,
        cannotAsk: true,
        reason: expect.stringMatching(/the address asks (for|who)/),
      });
      expect(prompts).toHaveLength(0);
    },
  );
  it("15. a service that refuses its own badly formed answer counts as one that misses the form", async () => {
    const refuse = (message: string) =>
      new APICallError({ message, url: "x", requestBodyValues: {}, statusCode: 400 });
    const good = {
      object: { ...RECORDED["GET /tickets"], evidence: [{ file: "src/server.ts", line: 1, supports: "x" }] },
    };
    const run = (message: string) =>
      draftAndValidate({
        model: recordedModel([{ error: refuse(message) }, good]).model,
        candidate,
        files,
        policy: "",
        askAgainIfUnusable: true,
      });
    expect(await run("Generated JSON does not match the expected schema.")).toMatchObject({
      ok: true,
      askedAgain: true,
    });
    expect(await run("model not found")).toMatchObject({ ok: false });
  });
});
