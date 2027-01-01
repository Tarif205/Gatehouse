/**
 * Slice 17: what a route of a Next.js app asks for. Next is told nothing about that: each route takes its own
 * request apart.
 *
 * What these tests prove:
 *   - the body, the query and the address are followed by what they are, whatever they are called
 *   - a schema that looks at them first says every name, and whether a call is refused without it
 *   - what is handed on whole to where nobody can look is said, and what only writes a log is not
 *   - an input that the code looks for where Gatehouse does not send it is said at the tool
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type EvidenceFile, readSource } from "../src/analyse.js";
import { inputNotes, inputPlaces, inputsRead } from "../src/inputs-read.js";
import { nextApp } from "../src/next.js";
import type { Candidate } from "../src/work-list.js";

type Files = Record<string, string>;
const filesOf = (files: Files): EvidenceFile[] =>
  Object.entries({ "package.json": '{ "dependencies": { "next": "16.0.0" } }', ...files }).map(
    ([path, text]) => ({ path, text, bytes: text.length, scan: "clean", untrusted: true }),
  );
function readOf(files: Files, method: string) {
  const all = filesOf(files);
  const evidence = nextApp(all).routes.find((r) => r.method === method);
  if (!evidence) throw new Error(`no ${method} route`);
  const { path } = evidence;
  return inputsRead({ method, path, foundIn: "code", notInOpenApi: true, evidence } as Candidate, all);
}
const MARK = { needed: "!", expected: "", optional: "?" };
/** "id! note?": an input with "!" is needed, one with "?" is a choice. "+" when there may be more. */
function asks(files: Files, method: string) {
  const { inputs, unclear } = readOf(files, method);
  const names = inputs.map((i) => i.name + MARK[i.need]).sort();
  return [...names, ...(unclear ? ["+"] : [])].join(" ");
}
const HEAD = `import { z } from "zod";
const Order = z.object({ id: z.number(), note: z.string().optional() });
const Page = z.object({ page: z.coerce.number(), size: z.coerce.number().optional() });
`;
/** A route of the newer kind with this code in it. */
const route = (body: string, { method = "POST", more = "" } = {}) => ({
  "app/api/orders/[orderId]/route.ts": `${HEAD}${more}\nexport async function ${method}(request, context) {\n${body}\n}`,
});
/** And one of the older kind. */
const pages = (body: string, { method = "POST", more = "" } = {}) => ({
  "pages/api/orders/[orderId].ts": `${HEAD}${more}\nexport default async function handler(req, res) {\n  if (req.method !== "${method}") return res.status(405).end();\n${body}\n}`,
});
const post = (body: string, more = "") => asks(route(body, { more }), "POST");
const get = (body: string, more = "") => asks(route(body, { method: "GET", more }), "GET");

describe("the body", () => {
  it.each([
    ["by name", "const body = await request.json();\nsave(body.id);", "id"],
    ["taken apart", "const { id, note } = await request.json();\nsave(id, note);", "id note"],
    ["at once", "save((await request.json()).id);", "id"],
    ["or nothing", "const body = await request.json().catch(() => ({}));\nsave(body.id);", "id"],
    [
      "when it is tried",
      "let body;\ntry { body = await request.json(); } catch { return bad(); }\nsave(body.id);",
      "id",
    ],
    ["as text", "const body = JSON.parse(await request.text());\nsave(body.id);", "id"],
    ["a copy of it", "const body = await request.clone().json();\nsave(body.id);", "id"],
    ["of a copy of all", "const body = await new NextRequest(request).json();\nsave(body.id);", "id"],
    [
      "of a new request for the same",
      "const again = new Request(request.url, { body: text });\nsave((await again.json()).id);",
      "id",
    ],
    ["but not of another one", "const other = new Request(OTHER);\nsave((await other.json()).id);", ""],
    ["with an else", "const { note = '' } = await request.json();\nsave(note);", "note?"],
    [
      "refused without it",
      "const { id } = await request.json();\nif (!id) return Response.json({ error: 'id' }, { status: 400 });\nsave(id);",
      "id!",
    ],
    [
      "under another name",
      "const { id: orderNumber } = await request.json();\nif (!orderNumber) throw new Error('no id');\nsave(orderNumber);",
      "id!",
    ],
  ])("%s", (_name, body, expected) => {
    expect(post(body)).toBe(expected);
  });
  it.each([
    ["by name", "save(req.body.id);", "id"],
    ["taken apart", "const { id, note } = req.body;\nsave(id, note);", "id note"],
    ["inside of the request", "const { body: { id } } = req;\nsave(id);", "id"],
    ["or nothing", "const { id } = req.body ?? {};\nsave(id);", "id"],
    ["as text", "const body = JSON.parse(req.body);\nsave(body.id);", "id"],
  ])("of the older kind: %s", (_name, body, expected) => {
    expect(asks(pages(body), "POST")).toBe(expected);
  });
  it("whatever the request is called, and only that", () => {
    const text = `export async function POST(r, { params }) {\n  const input = await r.json();\n  const other = await fetch(url);\n  const body = await other.json();\n  save(input.id, body.total);\n}`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id");
  });
  it("of the older kind: taken out of the request where that comes in", () => {
    const text =
      'export default async function handler({ method, body }, res) {\n  if (method !== "POST") return res.status(405).end();\n  save(body.id);\n}';
    expect(asks({ "pages/api/a.ts": text }, "POST")).toBe("id");
  });
  it("in a function that one call makes the route of, whatever that gives besides", () => {
    const text =
      "export const { POST } = serve(async (request) => {\n  save((await request.json()).id);\n});";
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id");
  });
  it("in what a route is wrapped in, and what that hands on", () => {
    const more = `const withBody = (fn) => async (request) => { const body = await request.json(); if (!body.key) return bad(400); return fn({ request, body }); };`;
    const text = `${more}\nexport const POST = withBody(async ({ body }) => { save(body.id); });`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id key!");
  });
});

describe("the query", () => {
  it.each([
    ["nextUrl", "const q = request.nextUrl.searchParams.get('q');"],
    ["a new URL", "const q = new URL(request.url).searchParams.get('q');"],
    ["a part of it", "const { searchParams } = new URL(request.url);\nconst q = searchParams.get('q');"],
    ["by name", "const url = new URL(request.url);\nconst all = url.searchParams;\nconst q = all.get('q');"],
    ["all that have the name", "const q = request.nextUrl.searchParams.getAll('q');"],
    ["made from the address", "const q = new URLSearchParams(request.nextUrl.search).get('q');"],
    ["as an object", "const { q } = Object.fromEntries(request.nextUrl.searchParams);"],
    [
      "as an object, one by one",
      "const all = Object.fromEntries(new URL(request.url).searchParams.entries());\nconst q = all.q;",
    ],
  ])("%s: what is left out of an address changes nothing, so it is a choice", (_name, body) => {
    expect(get(`${body}\nreturn Response.json(find(q));`)).toBe("q?");
  });
  it("is needed when the code says no without it, and not when it has an answer", () => {
    const q = "const q = request.nextUrl.searchParams.get('q');\n";
    expect(
      get(
        `${q}if (!q) return Response.json({ error: 'q' }, { status: 400 });\nreturn Response.json(find(q));`,
      ),
    ).toBe("q!");
    expect(get(`${q}if (!q) return Response.json([]);\nreturn Response.json(find(q));`)).toBe("q?");
  });
  it.each([
    ["by name", "res.json(find(req.query.q));"],
    ["taken apart", "const { q } = req.query;\nres.json(find(q));"],
    ["in brackets", "res.json(find(req.query['q']));"],
    ["inside of the request", "const { query: { q } } = req;\nres.json(find(q));"],
    ["as one of two", "const q = req.query.q ?? '';\nres.json(find(q));"],
  ])("of the older kind: %s", (_name, body) => {
    expect(asks(pages(body, { method: "GET" }), "GET")).toBe("q?");
  });
  it.each([
    ["another address", "const q = new URL(OTHER).searchParams.get('q');"],
    ["something that is made for another one", "const q = new URLSearchParams(OTHER).get('q');"],
  ])("not of %s", (_name, body) => {
    expect(get(`${body}\nreturn Response.json(find(q));`)).toBe("");
  });
  it("what is in the address itself is no input of the query", () => {
    expect(
      asks(
        pages(
          "const { orderId, q } = req.query;\nif (!orderId) return bad(400);\nres.json(find(orderId, q));",
          { method: "GET" },
        ),
        "GET",
      ),
    ).toBe("q?");
    expect(asks(pages("save(req.body.orderId);"), "POST")).toBe("orderId");
  });
  it("a name that is worked out is said", () => {
    expect(get("return Response.json(KEYS.map((k) => request.nextUrl.searchParams.get(k)));")).toBe("+");
    expect(asks(pages("res.json(KEYS.map((k) => req.query[k]));", { method: "GET" }), "GET")).toBe("+");
  });
});

describe("a schema that looks at it", () => {
  it.each([
    ["parse", "const order = Order.parse(await request.json());"],
    ["parseAsync", "const order = await Order.parseAsync(await request.json());"],
    ["of a name", "const body = await request.json();\nconst order = Order.parse(body);"],
    ["of text", "const order = Order.parse(JSON.parse(await request.text()));"],
    [
      "refused with what it says",
      "const read = Order.safeParse(await request.json());\nif (!read.success) return bad(400);\nconst order = read.data;",
    ],
    [
      "refused with a part of what it says",
      "const { success, data: order } = Order.safeParse(await request.json());\nif (!success) return bad(400);",
    ],
    [
      "refused with another part",
      "const { error, data: order } = Order.safeParse(await request.json());\nif (error) throw error;",
    ],
    ["in Yup's words", "const order = await Order.validate(await request.json());"],
    ["given with it", "const order = parse(Order, await request.json());"],
    ["in a function of the app", "const order = await parseRequest(request, Order);"],
  ])("says every name, and whether it is needed: %s", (_name, body) => {
    expect(post(`${body}\nsave(order, order.extra);`)).toBe("id! note?");
  });
  it.each([
    ["when it is asked at once", "if (!Order.safeParse(body).success) return bad(400);"],
    ["when something is asked about what it gives", "if (Order.parse(body).note) tell();"],
  ])("decides what is needed, also %s", (_name, check) => {
    expect(post(`const body = await request.json();\n${check}\nsave(body.id);`)).toBe("id! note?");
  });
  it("one that is given to something that does not look with it says nothing", () => {
    expect(post("const body = await request.json();\nkeep(Order, body);")).toBe("+");
  });
  it("one that refuses nothing says what there is, and that nobody has to give it", () => {
    expect(post("const read = Order.safeParse(await request.json());\nsave(read.data);")).toBe("id? note?");
    expect(
      post(
        "const read = Order.safeParse(await request.json());\nif (!read.success) return Response.json([]);\nsave(read.data);",
      ),
    ).toBe("id? note?");
    expect(
      post(
        "const read = Order.safeParse(await request.json());\nif (!user) return bad(401);\nsave(read.data);",
      ),
    ).toBe("id? note?");
  });
  it("one that is only used sometimes does not decide what is needed", () => {
    expect(
      post(
        "const body = await request.json();\nif (body.kind === 'order') Order.parse(body);\nsave(body.kind);",
      ),
    ).toBe("id? kind? note?");
    expect(
      post(
        "const body = await request.json();\nconst order = LIVE ? Order.parse(body) : body;\nsave(order);",
      ),
    ).toBe("id? note?");
    expect(post("const body = await request.json();\nLIVE && Order.parse(body);")).toBe("id? note?");
    expect(post("const order = (await draft()) ?? Order.parse(await request.json());\nsave(order);")).toBe(
      "id? note?",
    );
    expect(
      post("const body = await request.json();\nswitch (kind) { case 'order': save(Order.parse(body)); }"),
    ).toBe("id? note?");
    expect(post("try { work(); } catch { Order.parse(await request.json()); }")).toBe("id? note?");
  });
  it("whether the method is right is no such question", () => {
    const text = `${HEAD}export default async function handler(req, res) {\n  if (req.method === "POST") { save(Order.parse(req.body)); return res.json(1); }\n  res.status(405).end();\n}`;
    expect(asks({ "pages/api/a.ts": text }, "POST")).toBe("id! note?");
    const choice = `${HEAD}export default async function handler(req, res) {\n  switch (req.method) {\n  case "POST": save(Order.parse(req.body)); return res.json(1);\n  default: res.status(405).end(); }\n}`;
    expect(asks({ "pages/api/a.ts": choice }, "POST")).toBe("id! note?");
  });
  it("with several for one body, only what all of them need", () => {
    const more = "const Other = z.object({ id: z.number(), code: z.string() });";
    expect(post("const body = await request.json();\nOrder.parse(body);\nOther.parse(body);", more)).toBe(
      "code? id! note?",
    );
  });
  it("of the query, and of both", () => {
    expect(
      get("const p = Page.parse(Object.fromEntries(request.nextUrl.searchParams));\nreturn list(p);"),
    ).toBe("page! size?");
    expect(
      get(
        "const { searchParams } = new URL(request.url);\nconst p = Page.parse({ page: searchParams.get('page') ?? undefined, size: searchParams.get('size') });\nreturn list(p);",
      ),
    ).toBe("page! size?");
    expect(
      asks(pages("const p = Page.parse(req.query);\nres.json(list(p));", { method: "GET" }), "GET"),
    ).toBe("page! size?");
    expect(
      asks(pages("const order = Order.parse({ ...req.query, ...req.body });\nsave(order);"), "POST"),
    ).toBe("id! note?");
  });
  it("what the code puts in by hand is not asked for", () => {
    expect(
      post(
        "const order = Order.parse({ ...(await request.json()), id: context.params.orderId });\nsave(order);",
      ),
    ).toBe("note?");
    expect(
      get(
        "const p = Page.parse({ page: 1, size: request.nextUrl.searchParams.get('most') });\nreturn list(p);",
      ),
    ).toBe("most?");
    expect(
      get("const p = Page.parse({ page: request.nextUrl.searchParams.get('at') || '1' });\nreturn list(p);"),
    ).toBe("at?");
    expect(
      get("const p = Page.parse({ page: Number(request.nextUrl.searchParams.get('at')) });\nreturn list(p);"),
    ).toBe("at!");
  });
  it.each([
    [
      "under a name",
      "const at = request.nextUrl.searchParams.get('at');\nlist(Page.parse({ page: at }));",
      "at!",
    ],
    [
      "when wrong data is no reason to stop",
      "const read = Page.safeParse({ page: request.nextUrl.searchParams.get('at') });\nlist(read.data);",
      "at?",
    ],
    [
      "with something else in its place",
      "const { at = 1 } = Object.fromEntries(request.nextUrl.searchParams);\nlist(Page.parse({ page: at }));",
      "at?",
    ],
  ])("but what it puts in may be an input: %s", (_name, body, expected) => {
    expect(get(body)).toBe(expected);
  });
  it("one of what goes out, or of something else, says nothing", () => {
    expect(
      post(
        "const { id } = await request.json();\nconst out = Order.parse(await find(id));\nreturn Response.json(Page.parse(out));",
      ),
    ).toBe("id");
    expect(
      post(
        "const { id } = await request.json();\nreturn respond(sendOrderResponse, request, id);",
        "const sendOrderResponse = z.object({ total: z.number() });",
      ),
    ).toBe("id");
    expect(
      post(
        "const { id } = await request.json();\nreturn sendJson(request, OrderResponse, find(id));",
        "const OrderResponse = z.object({ total: z.number() });",
      ),
    ).toBe("id");
  });
  it("one that we cannot read is said", () => {
    expect(
      post(
        "const order = Unseen.parse(await request.json());\nsave(order);",
        'import { Unseen } from "elsewhere";',
      ),
    ).toBe("+");
  });
  it("of one that we cannot read, what the code does with the data says the names", () => {
    const more = 'import { Unseen } from "elsewhere";';
    expect(
      post(
        "const read = Unseen.safeParse(await request.json());\nif (!read.success) return bad(read.error.message);\nsave(read.data.id);",
        more,
      ),
    ).toBe("id");
    // This word is for many things: what it gives may be the data, or only how it went.
    expect(
      post(
        "const { error, value } = Unseen.validate(await request.json());\nif (error) return bad(400);\nsave(value.id);",
        more,
      ),
    ).toBe("+");
  });
});

describe("a schema in what the route is wrapped in", () => {
  const wrapped = (call: string) =>
    asks(
      {
        "app/api/a/route.ts": `import { route, withApi } from "api-kit";\n${HEAD}export const POST = ${call};`,
      },
      "POST",
    );
  it.each([
    ["by part", "withApi({ body: Order, handler: async ({ body }) => save(body) })"],
    [
      "among the schemas",
      "withApi({ schemas: { body: Order }, handler: async ({ parsedInput }) => save(parsedInput.body) })",
    ],
    ["under a longer name", "withApi({ requestBodySchema: Order }, async (request, { body }) => save(body))"],
    ["given by itself", "withApi(Order, async (request, { body }) => save(body))"],
    ["in a chain", "route().body(Order).handler(async (request, { body }) => save(body))"],
    [
      "whatever else is done with it",
      "withApi({ body: Order, handler: async ({ body }) => save(body.id, body.extra) })",
    ],
  ])("%s", (_name, call) => {
    expect(wrapped(call)).toBe("id! note?");
  });
  it("one for the query says nothing about the body", () => {
    expect(
      wrapped(
        "withApi({ query: Page, handler: async (request) => { const body = await request.json(); save(body.id); } })",
      ),
    ).toBe("id page! size?");
  });
  it("without one, what the handler is given goes by its name", () => {
    expect(wrapped("withApi(async ({ parsedInput }) => save(parsedInput.body.id))")).toBe("id");
  });
  it("in a chain, each part says what it is for", () => {
    const more = "const Id = z.object({ orderId: z.number() });";
    const chain = (parts: string) =>
      asks(
        {
          "app/api/a/route.ts": `import { route } from "api-kit";\n${HEAD}${more}\nexport const POST = route()${parts}.handler(async () => 1);`,
        },
        "POST",
      );
    expect(chain(".query(Page).body(Order)")).toBe("id! note? page! size?");
    expect(chain(".searchParams(Page)")).toBe("page! size?");
    expect(
      chain(".params(Id).headers(Id).cookies(Id).context(Id).metadata(Id).output(Page).body(Order)"),
    ).toBe("id! note?");
  });
  it("of the query, when it says so", () => {
    expect(wrapped("withApi({ query: Page, body: Order, handler: async () => 1 })")).toBe(
      "id! note? page! size?",
    );
    expect(wrapped("withApi({ response: Page, body: Order, output: Page, handler: async () => 1 })")).toBe(
      "id! note?",
    );
    expect(
      wrapped("withApi({ body: Order, validateResponse: { body: Page }, handler: async () => 1 })"),
    ).toBe("id! note?");
  });
  it("one that we cannot read is said, and a word is no schema", () => {
    expect(wrapped("withApi({ body: made.up, handler: async () => 1 })")).toBe("+");
    expect(wrapped('withApi({ input: "json", handler: async () => 1 })')).toBe("");
  });
});

describe("functions of the app's own", () => {
  const post = (body: string, more: string) => asks(route(body, { more }), "POST");
  it.each([
    [
      "what it gives back",
      "const readOrder = async (r) => r.json();\nconst Nothing = 1;",
      "const body = await readOrder(request);",
    ],
    [
      "in a try, whatever it gives when that fails",
      "async function load(r) { try { return await r.json(); } catch { return null; } }",
      "const body = await load(request);",
    ],
    [
      "the last thing that it gives back",
      "async function load(r) { if (!r.ok) return null; const text = await r.text(); return JSON.parse(text); }",
      "const body = await load(request);",
    ],
    [
      "the last thing that it gives back, and not another one before it",
      "async function load(r) { if (isEmpty(r)) return {}; return r.json(); }",
      "const body = await load(request);",
    ],
    [
      "the last thing that it gives back, when that is not nothing",
      "async function load(r) { if (isJson(r)) return r.json(); return null; }",
      "const body = await load(request);",
    ],
    [
      "in a try, also when it gives something else when that fails",
      "async function load(r) { try { return await r.json(); } catch { return {}; } }",
      "const body = await load(request);",
    ],
    [
      "one part of what it gives",
      "async function load(r) { return { user: await who(r), body: await r.json() }; }",
      "const { body } = await load(request);",
    ],
    [
      "by the name of the part",
      "async function load(r) { return { user: await who(r), input: await r.json() }; }",
      "const all = await load(request);\nconst body = all.input;",
    ],
    [
      "in what it spreads",
      "async function load(r) { return { ...(await r.json()) }; }",
      "const body = await load(request);",
    ],
  ])("%s", (_name, more, body) => {
    expect(post(`${body}\nsave(body.id);`, more)).toBe("id");
  });
  it.each([
    ["the body", 'import { readJson } from "kit";', "const body = await readJson(request);"],
    [
      "the body, and how it went",
      'import { parseBody } from "kit";',
      "const { success, data: body } = await parseBody(request);",
    ],
    [
      "the body, and how it went, by name",
      'import { parseBody } from "kit";',
      "const read = await parseBody(request);\nif (!read.success) return bad(400);\nconst body = read.data;",
    ],
    ["both of them", 'import { parseRequest } from "kit";', "const { body } = await parseRequest(request);"],
    [
      "both of them, under another word",
      'import { parseRequest } from "kit";',
      "const { data: body } = await parseRequest(request);",
    ],
  ])("one that we cannot see into goes by its name: %s", (_name, more, body) => {
    expect(post(`${body}\nsave(body.id);`, more)).toBe("id");
  });
  it("and so does one that gives the query", () => {
    const more = 'import { getSearchParams, parseQuery } from "kit";';
    expect(get("const { q } = getSearchParams(request);\nreturn list(q);", more)).toBe("q?");
    expect(get("const { q } = getSearchParams(request.url);\nreturn list(q);", more)).toBe("q?");
    expect(get("const { q } = parseQuery(request.url);\nreturn list(q);", more)).toBe("q?");
    expect(get("const { ok, data } = parseQuery(request);\nreturn list(data.q);", more)).toBe("q?");
  });
  it("one that gives something else of the request says nothing about its inputs", () => {
    const more = 'import { getTokenFromBody, getUser } from "kit";';
    expect(post("const token = await getTokenFromBody(request);\nsave(token.kind);", more)).toBe("");
    expect(post("const user = await getUser(request);\nsave(user.team);", more)).toBe("");
  });
  it.each(["new Orders()", "container.get(Orders)"])("one of a class that we can see into: %s", (made) => {
    const more = `class Orders { create(order) { save(order.id); } }\nconst orders = ${made};`;
    expect(post("orders.create(await request.json());", more)).toBe("id");
  });
  it("one that is too long to be shown is not one that we can see into", () => {
    const long = `function keep(order) {\n${`  doTheWork("${"x".repeat(2000)}");\n`.repeat(6)}  save(order.id);\n}`;
    expect(post("keep(await request.json());", long)).toBe("+");
  });
  it("one that is given the data as it came, and also after a schema looked at it", () => {
    const more = "function keep(order) { save(order.extra); }";
    expect(post("const body = await request.json();\nkeep(Order.parse(body));\nkeep(body);", more)).toBe(
      "extra id! note?",
    );
  });
  it("one that we can see into goes by what it gives, and not by its name", () => {
    const more =
      "async function readBody(r) { const body = await r.json(); keep(body.id); return { at: now() }; }";
    expect(post("const read = await readBody(request);\nsave(read.at);", more)).toBe("id");
  });
  it("one that is given the request, and elsewhere what is in it, has the request", () => {
    const text =
      'export default function handler(req, res) {\n  if (req.method !== "POST") return res.status(405).end();\n  keep(req.body);\n  keep(req);\n}\nfunction keep(from) { save(from.body.id); }';
    expect(asks({ "pages/api/a.ts": text }, "POST")).toBe("id");
  });
  it("one that is given the body, or a part of an object with it", () => {
    expect(
      post("const body = await request.json();\nkeep(body);", "function keep(order) { save(order.id); }"),
    ).toBe("id");
    expect(
      post(
        "const body = await request.json();\nkeep({ body, user });",
        "function keep({ body, user }) { save(body.id, user.team); }",
      ),
    ).toBe("id");
    expect(
      post(
        "const body = await request.json();\nkeep({ order: body });",
        "function keep(given) { save(given.order.id); }",
      ),
    ).toBe("id");
    expect(
      post(
        "const body = await request.json();\nkeep({ order: body });",
        "const keep = ({ order: { id } }) => save(id);",
      ),
    ).toBe("id");
  });
  it.each([
    ["by name", "const all = { input: await request.json(), at: now() };\nsave(all.input.id, all.at);"],
    [
      "with what is spread in it",
      "const all = { ...(await request.json()), at: now() };\nsave(all.id, all.at);",
    ],
    ["in brackets", "const all = { ...(await request.json()), at: now() };\nsave(all['id'], all['at']);"],
    ["in parts", "const { id, at } = { ...(await request.json()), at: now() };\nsave(id, at);"],
    [
      "in parts of a name",
      "const all = { ...(await request.json()), at: now() };\nconst { id, at } = all;\nsave(id, at);",
    ],
    [
      "with something that has the body in it",
      "const all = { ...(await parseRequest(request)), at: now() };\nsave(all.body.id, all.at);",
    ],
    [
      "twice",
      "const some = { ...(await request.json()), at: now() };\nconst all = { ...some, user };\nsave(all.id, all.at, all.user);",
    ],
    [
      "in a function",
      "const body = await request.json();\nkeep({ ...body, at: now() });\nfunction keep({ id, at }) { save(id, at); }",
    ],
  ])("an object that the code puts together has the names of what is in it: %s", (_name, body) => {
    expect(post(body, "")).toBe("id");
  });
  it.each([
    [
      "its own",
      "const more = { at: now() };\nconst all = { ...(await request.json()), ...more };",
      "save(all.id, all.at);",
      "id",
    ],
    [
      "only sometimes",
      "const all = { ...(await request.json()), ...(user && { at: 1 }), ...(ok ? { by: 1 } : {}) };",
      "save(all.id, all.at, all.by);",
      "id",
    ],
    [
      "something that we cannot see into",
      "const all = { ...(await request.json()), ...context };",
      "save(all.id);",
      "+",
    ],
    [
      "sometimes something that we cannot see into",
      "const all = { ...(await request.json()), ...(ok ? { by: 1 } : context) };",
      "save(all.id);",
      "+",
    ],
    ["that, in parts", "const { id } = { ...context, ...(await request.json()) };", "save(id);", "+"],
    [
      "that, and its own",
      "const all = { ...(await request.json()), ...context, at: now() };",
      "save(all.at);",
      "",
    ],
    [
      "that, beside the body",
      "const all = { input: await request.json(), ...context };",
      "save(all.input.id, all.at);",
      "id",
    ],
  ])("with something else in it: %s", (_name, made, use, expected) => {
    expect(post(`${made}\n${use}`, "")).toBe(expected);
  });
  it("a function that only has the name of one that is given the request is another one", () => {
    const more = `import { db } from "kit";\nfunction keep(data) { return db.orders.create({ ...data, at: 1 }); }\nasync function create(request) { const body = await request.json(); keep({ id: body.id }); }`;
    expect(post("return create(request);", more)).toBe("id");
    expect(post("keep(await request.json());\nreturn create(request);", more)).toBe("id +");
  });
  it("and it is handed on whole as well", () => {
    const all = "const all = { ...(await request.json()), at: now() };\n";
    expect(post(`${all}save(all);`, "")).toBe("+");
    expect(post(`${all}save({ ...all });`, "")).toBe("+");
    expect(post(`${all}save(all[key]);`, "")).toBe("+");
    expect(post(`${all}const { at, ...rest } = all;\nsave(rest);`, "")).toBe("+");
  });
});

describe("data that is handed on whole", () => {
  const post = (body: string, more = "") =>
    asks(route(`const body = await request.json();\n${body}`, { more }), "POST");
  it.each([
    ["in a call", "await db.insert(body);"],
    ["in a new thing", "new Order(body);"],
    ["in a new thing, with others", "const all = { ...body, user };\nnew Order({ ...all, at: now() });"],
    ["in an object", "await db.insert({ data: body });"],
    ["in an object under its own name", "await db.insert({ body });"],
    ["with other things", "await db.insert({ ...body, user });"],
    ["in a list", "await db.insert([body]);"],
    ["one by one", "for (const part of body) save(part);"],
    ["with a function of its own", "body.map(save);"],
    ["with the rest", "const { id, ...rest } = body;\nsave(rest);"],
    ["by a name that is worked out", "save(body[key]);"],
    ["in a request to somebody else", 'await fetch(new Request(OTHER, { method: "POST", body }));'],
  ])("%s, we cannot see every name", (_name, body) => {
    expect(post(body)).toMatch(/(^| )\+$/);
  });
  it.each([
    ["only writes a log", "console.log(body);\nlogger.info({ body });\nreq.log.debug(body);"],
    ["only asks what it is", "if (!Array.isArray(body)) return bad(400);"],
    ["only stops it", "request.body?.cancel();"],
    ["is a function that we can see into", "keep(body);"],
  ])("but not by what %s", (_name, body) => {
    expect(post(`${body}\nsave(body.id);`, "function keep(order) { check(order.id); }")).toBe("id");
  });
  it("a body that is a list has names in it that we cannot see, and how long it is is none of them", () => {
    expect(post("if (body.length > 9) return bad(400);")).toBe("+");
  });
  it("what a function of ours hands on in its turn is said too", () => {
    expect(post("keep(body);", "function keep(order) { db.insert(order); }")).toBe("+");
    expect(post("keep({ body });", "function keep({ body }) { db.insert(body); }")).toBe("+");
    expect(post("keep({ body, user });", "function keep({ user, ...rest }) { db.insert(rest); }")).toBe("+");
    expect(
      post("keep({ body, user });", "function keep({ body, ...rest }) { save(body.id); tell(rest); }"),
    ).toBe("id");
  });
  it("not when a schema has said every name", () => {
    expect(post("const order = Order.parse(body);\ndb.insert(order);\ndb.insert(body);")).toBe("id! note?");
    expect(
      post("const read = Order.safeParse(body);\nif (!read.success) return bad(400);\ndb.insert(read.data);"),
    ).toBe("id! note?");
  });
  it("but when it looks at the other part, or only at some of it", () => {
    const query = "Page.parse(Object.fromEntries(request.nextUrl.searchParams));";
    expect(post(`${query}\ndb.insert(body);`)).toBe("page! size? +");
    expect(post("Order.parse({ id: body.id });\ndb.insert(body);")).toBe("id! +");
  });
  it("what the wrapper does with a handler is looked at in the handler", () => {
    const more =
      "const withBody = (fn) => async (request) => { const body = await request.json(); return fn({ request, body }); };";
    const other =
      "const withBody = (options) => async (request) => { const body = await request.json(); return options.handler(body); };";
    const last =
      "const withBody = (fn) => async (request) => { const body = await request.json(); return tell(body); };";
    const text = (way: string, call: string) => ({
      "app/api/a/route.ts": `${way}\nexport const POST = withBody(${call});`,
    });
    expect(asks(text(more, "async ({ body }) => save(body.id)"), "POST")).toBe("id");
    expect(asks(text(other, "{ handler: async (body) => save(body.id) }"), "POST")).toBe("id");
    expect(asks(text(last, "async () => 1"), "POST")).toBe("+");
  });
  it.each([
    [
      "by itself",
      "(fn) => async (request) => fn(await request.json())",
      "withBody(async (order) => save(order.id))",
    ],
    ["by its name", "(fn) => async (request) => fn(await request.json())", "withBody(keep)"],
    [
      "after something else",
      "(name, fn) => async (request) => fn(await request.json())",
      "withBody('orders', async (order) => save(order.id))",
    ],
    [
      "after what it says about itself",
      "(name) => (fn) => async (request) => fn(await request.json())",
      "withBody('orders')(async (order) => save(order.id))",
    ],
    [
      "before what it says about itself",
      "(fn) => (name) => async (request) => fn(await request.json())",
      "withBody(async (order) => save(order.id))('orders')",
    ],
    [
      "among its options",
      "(options) => async (request) => options.run(await request.json())",
      "withBody({ run: async (order) => save(order.id) })",
    ],
    [
      "among its options, by name",
      "(options) => async (request) => options.run(await request.json())",
      "withBody({ run: keep })",
    ],
    [
      "among its options, as a method",
      "(options) => async (request) => options.run(await request.json())",
      "withBody({ async run(order) { save(order.id); } })",
    ],
    [
      "as one of its options",
      "({ run }) => async (request) => run(await request.json())",
      "withBody({ run: async (order) => save(order.id) })",
    ],
    [
      "as the second thing that it is given",
      "(fn) => async (request) => fn(user, await request.json())",
      "withBody(async (me, order) => save(me.team, order.id))",
    ],
  ])("a wrapper gives the body to the route's own function, which has it %s", (_name, way, call) => {
    const more = `const keep = async (order) => save(order.id);\nconst withBody = ${way};`;
    expect(asks({ "app/api/a/route.ts": `${more}\nexport const POST = ${call};` }, "POST")).toBe("id");
  });
  it("and it is not taken for what another wrapper is given", () => {
    const more =
      "const withLog = (write, fn) => async (request) => { write(request.url); return fn(request); };\nconst withBody = (fn) => async (request) => fn(await request.json());";
    const text = `${more}\nexport const POST = withLog((line) => keep(line), withBody(async (order) => save(order.id)));`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id");
  });
  it.each(["opts", "options", "config", "settings", "handlers", "callbacks", "hooks"])(
    "what a route may give to what it is wrapped in, and does not, gets nothing: %s",
    (name) => {
      const ask = (call: string) =>
        asks(
          {
            "app/api/a/route.ts": `const withBody = (${name}) => async (request) => { const body = await request.json(); ${name}.${call}; return ${name}.run(body); };\nexport const POST = withBody({ run: async (order) => save(order.id) });`,
          },
          "POST",
        );
      expect(ask("onRead(body)")).toBe("id");
      expect(ask("onRead({ body })")).toBe("id");
    },
  );
  it("but something else that is given there may get it", () => {
    const more =
      "const withBody = (db, fn) => async (request) => { const body = await request.json(); db.insert(body); return fn(body); };";
    const text = `import { db } from "kit";\n${more}\nexport const POST = withBody(db, async (order) => save(order.id));`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id +");
  });
  it("what a wrapper gives a handler is no request, whatever its place", () => {
    const more =
      "const withOrder = (fn) => async (request) => { const order = Order.parse(await request.json()); return fn(order); };";
    const text = `${HEAD}${more}\nexport const POST = withOrder(async (order) => save(order.body.text));`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id! note?");
  });
  it.each([
    ["a new one", "(fn) => async (request) => fn(new Request(request.url, { body: await request.text() }))"],
    [
      "by a function that makes one",
      "(fn) => async (request) => fn(await withBody(request, await request.arrayBuffer()))",
    ],
  ])("but a copy of the request is one: %s", (_name, way) => {
    const more = `const withBody = (request, body) => old(request) ? new NextRequest(request.url, { body }) : new Request(request.url, { body });\nconst limited = ${way};`;
    const text = `${more}\nexport const POST = limited(async (request) => { const body = await request.json(); save(body.id, request.headers.get("x")); });`;
    expect(asks({ "app/api/a/route.ts": text }, "POST")).toBe("id");
  });
  it("a function that is given the request and its body at once has both", () => {
    expect(
      post(
        "await keep({ request, body });",
        "function keep({ request, body }) { check(request.headers); save(body.id); }",
      ),
    ).toBe("id");
    expect(
      post(
        "await keep({ request, body });",
        "function keep(all) { check(all.request.headers); save(all.body.id); }",
      ),
    ).toBe("id");
  });
  it("what only says something about a body does not give it", () => {
    const more = 'import { hasBody, verifyBody, checkJson } from "kit";';
    const body =
      "const a = hasBody(request);\nconst b = await verifyBody(request);\nconst c = checkJson(request);\nsave(a.x, b.y, c.z, body.id);";
    expect(post(body, more)).toBe("id");
  });
  it("without a body in the request, nothing in one can be missed", () => {
    const whole = (method: string) =>
      asks(
        route("const body = await request.json().catch(() => null);\nawait db.find(body);", { method }),
        method,
      );
    expect(whole("GET")).toBe("");
    expect(whole("DELETE")).toBe("+"); // one is sent when the code reads it
    expect(whole("PUT")).toBe("+");
  });
  it("the query too", () => {
    expect(get("return list(Object.fromEntries(request.nextUrl.searchParams));")).toBe("+");
    expect(get("return list(request.nextUrl.searchParams);")).toBe("+");
    expect(asks(pages("res.json(list(req.query));", { method: "GET" }), "GET")).toBe("+");
    expect(asks(pages("res.json(list({ ...req.query, user }));", { method: "GET" }), "GET")).toBe("+");
    expect(asks(pages("res.json(new List({ ...req.query, user }));", { method: "GET" }), "GET")).toBe("+");
  });
  it("is said with the place where it is handed on", () => {
    const { unclear } = readOf(
      route("const body = await request.json();\nawait db.insert(body);\nawait tell(body);"),
      "POST",
    );
    expect(unclear).toEqual({ file: "app/api/orders/[orderId]/route.ts", line: 7 });
  });
});

describe("what the code puts in by itself", () => {
  it("is not asked for, when it was done before", () => {
    expect(
      post("const body = await request.json();\nbody.slug = slugOf(body.title);\nsave(body.slug);"),
    ).toBe("title");
    expect(
      post(
        "const body = await request.json();\nbody.slug = slugOf(body.title);\nconst { slug } = body;\nsave(slug);",
      ),
    ).toBe("title");
    expect(post("const body = await request.json();\nbody.id = next();\nsave(Order.parse(body));")).toBe(
      "note?",
    );
    expect(
      post("const body = await request.json();\nbody.id = next();\nsave(Order.parse({ ...body }));"),
    ).toBe("note?");
    expect(
      post("const all = { ...(await request.json()) };\nall.slug = slugOf(all.title);\nsave(all.slug);"),
    ).toBe("title");
    expect(
      asks(pages("req.body.by = session.user;\nif (ok) { save(req.body.id, req.body.by); }"), "POST"),
    ).toBe("id");
    expect(
      asks(
        pages("req.query.lang = 'en';\nres.json(list(req.query.q, req.query.lang));", { method: "GET" }),
        "GET",
      ),
    ).toBe("q?");
  });
  it("is asked for when it was put in something else", () => {
    expect(post("const body = await request.json();\npage.title = 'New';\nsave(body.title);")).toBe("title");
  });
  it("but what it uses to do that is", () => {
    expect(
      post("const body = await request.json();\nbody.title = body.title.trim();\nsave(body.title);"),
    ).toBe("title");
    expect(post("const body = await request.json();\nif (!body.size) body.size = 1;\nsave(body.size);")).toBe(
      "size?",
    );
    expect(post("const body = await request.json();\nbody.size ??= 1;\nsave(body.size);")).toBe("size?");
    expect(post("const body = await request.json();\nbody.size ||= 1;\nsave(body.size);")).toBe("size?");
    expect(post("const body = await request.json();\nif (isOld) { body.size = 1; }\nsave(body.size);")).toBe(
      "size",
    );
    expect(post("const body = await request.json();\nsave(body.size);\nbody.size = 1;")).toBe("size");
  });
  it("and what it throws away is not", () => {
    expect(post("const body = await request.json();\ndelete body.secret;\nsave(body.id);")).toBe("id");
  });
});

describe("what comes from both, and what one method has", () => {
  it("a name that may come from the query or the body comes from where Gatehouse sends it", () => {
    const body =
      "const all = { ...req.query, ...req.body };\nif (!all.id) return res.status(400).end();\nsave(all.id);";
    for (const method of ["GET", "POST"]) {
      const read = readOf(pages(body, { method }), method);
      expect(read.inputs).toMatchObject([{ name: "id", need: "needed" }]);
      expect(read.told).toBeUndefined();
    }
    const choice = "const data = req.method === 'GET' ? req.query : req.body;\nsave(data.id);";
    expect(asks(pages(choice), "POST")).toBe("id");
    expect(asks(pages(choice, { method: "GET" }), "GET")).toBe("id?");
  });
  it("each method of one file has its own", () => {
    const text = `${HEAD}export default async function handler(req, res) {
  if (req.method === "GET") return res.json(list(req.query.status));
  if (req.method === "POST") return res.json(save(Order.parse(req.body)));
  return res.status(405).end();
}`;
    expect(asks({ "pages/api/orders.ts": text }, "GET")).toBe("status?");
    expect(asks({ "pages/api/orders.ts": text }, "POST")).toBe("id! note?");
    const newer = `${HEAD}export async function GET(request) { return list(request.nextUrl.searchParams.get("status")); }\nexport async function POST(request) { return save(Order.parse(await request.json())); }`;
    expect(asks({ "app/api/orders/route.ts": newer }, "GET")).toBe("status?");
    expect(asks({ "app/api/orders/route.ts": newer }, "POST")).toBe("id! note?");
  });
});

describe("what the developer is told at the tool", () => {
  const told = (files: Files, method: string) =>
    (readOf(files, method).told ?? []).map((t) => `${t.line}: ${t.message}`);
  const FORM =
    "Your code takes a form or a file here. Gatehouse sends its inputs as JSON, so this tool cannot work yet.";
  it.each([
    ["a form", "const form = await request.formData();\nsave(form.get('file'));"],
    ["a file", "save(await request.arrayBuffer());"],
    [
      "a form as text",
      "const text = await request.text();\nconst form = new URLSearchParams(text);\nsave(form.get('id'));",
    ],
  ])("%s cannot come from a tool", (_name, body) => {
    expect(told(route(body), "POST")).toEqual([expect.stringContaining(FORM)]);
    expect(asks(route(body), "POST")).toBe("");
  });
  it("but the code may take JSON as well", () => {
    const both =
      "const body = request.headers.get('content-type') === 'application/json' ? await request.json() : Object.fromEntries(await request.formData());\nsave(body.id);";
    expect(told(route(both), "POST")).toEqual([]);
    expect(
      told(
        route(
          "const text = await request.text();\nsave(JSON.parse(text).id, new URLSearchParams(text).get('id'));",
        ),
        "POST",
      ),
    ).toEqual([]);
  });
  const places = (files: Files, method: string) => inputPlaces(readOf(files, method));
  it("an input is sent where the code looks for it", () => {
    const query =
      "const id = request.nextUrl.searchParams.get('id');\nif (!id) return Response.json({ error: 'id' }, { status: 400 });\nsave(id);";
    const body = "const { id } = await request.json();\nsave(id);";
    expect(places(route(query), "POST")).toEqual({ id: "query" });
    expect(places(route(body, { method: "DELETE" }), "DELETE")).toEqual({ id: "body" });
    expect(places(route(query, { method: "DELETE" }), "DELETE")).toBeNull();
    expect(places(route(body), "POST")).toBeNull();
    for (const [code, method] of [
      [query, "POST"],
      [body, "DELETE"],
    ] as const)
      expect(told(route(code, { method }), method)).toEqual([]);
  });
  it("all of them at once, and in the usual place when the code takes it from either", () => {
    const query =
      "const { id, kind, size } = Object.fromEntries(request.nextUrl.searchParams);\nif (!id || !kind) return bad(400);\nconst { size: n } = await request.json();\nsave(id, kind, size, n);";
    expect(places(route(query), "POST")).toEqual({ id: "query", kind: "query" });
  });
  it("a body that is handed on whole is unclear for a DELETE too, and a GET has none", () => {
    const code = "const body = await request.json();\nawait remove(body);";
    expect(readOf(route(code, { method: "DELETE" }), "DELETE").unclear).toMatchObject({ line: 7 });
    expect(readOf(route(code, { method: "GET" }), "GET").unclear).toBeUndefined();
  });
  it("also one that the code manages without", () => {
    const body =
      "const q = request.nextUrl.searchParams.get('id');\nconst { note } = await request.json();\nsave(q ?? 1, note);";
    expect(places(route(body), "POST")).toEqual({ id: "query" });
  });
  it("and neither is who the customer is, which is no input at all", () => {
    const files = pages(
      "if (!req.query.customerId) return res.status(400).end();\nsave(req.query.customerId, req.body.id);",
    );
    expect(places(files, "POST")).toBeNull();
    expect(asks(files, "POST")).toBe("id");
  });
  it("reaches the developer with the tool", () => {
    const read = readOf(route("const form = await request.formData();\nsave(form.get('file'));"), "POST");
    expect(inputNotes(read, { properties: {} }, "/api/orders/{orderId}")).toEqual([
      { file: "app/api/orders/[orderId]/route.ts", line: 6, message: FORM },
    ]);
  });
  it("together with which method we took", () => {
    const text = "export default function handler(req, res) { res.json(list(req.query.q)); }";
    const files = { "pages/api/a.ts": text };
    expect(told(files, "GET")).toEqual([
      "1: Your code does not say which method this is for, so we took GET.",
    ]);
    expect(asks(files, "GET")).toBe("q?");
  });
});

describe("the sample Next.js shop", () => {
  it("each operation has its own inputs, and nothing is unclear", async () => {
    const shop = await readSource(join(import.meta.dirname, "../../../fixtures/samples/next-shop"), "x");
    const all = shop.workList.candidates.map((c) => {
      const { inputs, unclear, told } = inputsRead(c, shop.files);
      expect([unclear, told]).toEqual([undefined, undefined]);
      return [`${c.method} ${c.path}`, ...inputs.map((i) => `${i.name} ${i.need}`)];
    });
    expect(all).toEqual([
      ["GET /api/customers/{customerId}/orders"],
      ["GET /api/orders", "status optional"],
      ["GET /api/orders/{orderId}"],
      ["GET /api/orders/{orderId}/delivery"],
      ["GET /api/products", "category optional"],
      ["POST /api/orders", "productId needed", "quantity needed"],
      ["POST /api/orders/cancel", "orderId needed"],
    ]);
  });
});
