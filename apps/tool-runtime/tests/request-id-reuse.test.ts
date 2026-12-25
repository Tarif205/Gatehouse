/**
 * A request ID names ONE request: this customer, this tool, these inputs.
 *
 * Used again for anything else it must not return the first request's answer, because that
 * tells the customer something was done when it was not. Nor may it run, because the client
 * has said two different things under one name. The app is a stub with no rules of its own.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, callToolModern, runtime } from "./helpers.js";

let mode: "ok" | "slow" | "hang" | number = "ok";
let received: unknown[] = [];
let app: Server;
let rt: ReturnType<typeof runtime>;
let alice: string;
let bob: string;
const fingerprintKey = process.env.INPUT_FINGERPRINT_KEY;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };

const FIRST = "FirstPrivateText";
type Reply = Awaited<ReturnType<typeof callTool>>;
const text = (r: Reply) =>
  String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");
const json = (r: Reply) => JSON.parse(text(r)) as Record<string, unknown>;
const create = (title: string, requestId: string, pass = alice) =>
  callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass,
    tool: "create_ticket",
    args: { title },
    requestId,
  });

/** Refused as a different request, saying nothing about the first one. */
function expectRefused(r: Reply) {
  expect(text(r)).toMatch(/already used for a different request.*new request ID/i);
  expect(r.payload?.result).toMatchObject({ isError: true });
  expect(r.raw).not.toContain(FIRST);
  expect(r.raw).not.toMatch(/already ?done/i);
}

beforeAll(async () => {
  app = createServer(async (req, res) => {
    let sent = "";
    for await (const c of req) sent += c;
    received.push(sent ? JSON.parse(sent) : req.url);
    const id = received.length;
    if (mode === "hang") return;
    if (typeof mode === "number") return void res.writeHead(mode).end("{}");
    if (mode === "slow") await sleep(300);
    res.writeHead(201).end(JSON.stringify({ id, echoed: sent }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  process.env.APP_CALL_TIMEOUT_MS = "500";
  await push();
  await seed();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
  bob = await mintPass("bob", "helpdesk");
});

afterAll(async () => {
  process.env.INPUT_FINGERPRINT_KEY = fingerprintKey;
  await rt.close();
  await rt.sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = before.url;
  if (before.timeout === undefined) delete process.env.APP_CALL_TIMEOUT_MS;
  else process.env.APP_CALL_TIMEOUT_MS = before.timeout;
});

beforeEach(async () => {
  process.env.INPUT_FINGERPRINT_KEY = fingerprintKey;
  mode = "ok";
  received = [];
  await seed();
});

it("1. after a success: refused, recorded, and the first request still answers to its ID", async () => {
  await create(FIRST, "R");
  expectRefused(await create("other", "R"));
  expect(received).toHaveLength(1);
  const [row] = await rt.sql`select outcome, app_called, result, detail from action_record
    order by created_at desc limit 1`;
  expect(row).toMatchObject({ outcome: "refused", app_called: false, result: null });
  expect(row?.detail).toMatch(/request id/i);

  // The refused attempt did not take the ID over, and a new ID is all the other one needed.
  expect(json(await create(FIRST, "R"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
  expect(json(await create("other", "R-new"))).toMatchObject({ id: 2 });
});

it("2. after a failure: refused, while the same inputs may still try again", async () => {
  mode = 422;
  await create(FIRST, "R");
  mode = "ok";
  expectRefused(await create("other", "R"));
  expect(received).toHaveLength(1);
  expect(json(await create(FIRST, "R"))).toMatchObject({ id: 2 });
});

it("3. after an unknown outcome: refused, and the block stays on the first request", async () => {
  mode = "hang";
  await create(FIRST, "R");
  mode = "ok";
  expectRefused(await create("other", "R"));
  expect(text(await create(FIRST, "R"))).toMatch(/never learned/);
  expect(received).toHaveLength(1);
  expect(json(await create("other", "R-new"))).toMatchObject({ id: 2 });
});

it("4. while the first is still in progress: refused at once, without waiting for it", async () => {
  mode = "slow"; // 300 ms
  let firstDone = false;
  const first = create(FIRST, "R").finally(() => {
    firstDone = true;
  });
  while (received.length === 0) await sleep(5);
  expectRefused(await create("other", "R"));
  expect(firstDone).toBe(false);
  expect(json(await first)).toMatchObject({ id: 1 });
  expect(received).toHaveLength(1);
});

it("5. both sent at once: one acts, the other is refused", async () => {
  mode = "slow";
  for (let i = 1; i <= 5; i++) {
    const both = await Promise.all([create("one", `R-${i}`), create("two", `R-${i}`)]);
    expect(received).toHaveLength(i);
    expect(both.filter((r) => /already used for a different request/.test(text(r)))).toHaveLength(1);
    await seed();
  }
});

it("6. for another tool: refused, whichever tool came first, and before asking the person", async () => {
  const other = (tool: string, args: Record<string, unknown>, requestId: string) =>
    callToolModern(rt.fetchHandler, { app: "helpdesk", pass: alice, tool, args, requestId, canElicit: true });
  await create(FIRST, "R");
  expectRefused(await other("list_my_tickets", {}, "R"));
  expectRefused(await other("close_my_ticket", { ticketId: 1 }, "R"));
  expect(received).toHaveLength(1);

  await other("list_my_tickets", {}, "S");
  expectRefused(await create("other", "S"));
  expect(received).toHaveLength(2);
  // Reading again under its own ID is still a fresh read.
  expect(json(await other("list_my_tickets", {}, "S"))).toMatchObject({ id: 3 });
});

it("7. another customer's ID has no effect and is never revealed", async () => {
  await rt.sql`update access_setting set allowed = true`;
  await create(FIRST, "R");
  for (const title of [FIRST, "other"]) {
    const his = await create(title, `R${title === FIRST ? "" : "2"}`, bob);
    expect(json(his)).toEqual({ id: received.length, echoed: JSON.stringify({ title }) });
  }
  // Somebody called "alice" at another app is another person.
  await rt.sql`insert into request_id (project_slug, customer_id, request_id, tool_name,
    inputs_fingerprint, inputs_fingerprint_key_id) values ('shop', 'alice', 'X', 'buy', 'f', 'k')`;
  try {
    expect(json(await create("elsewhere", "X"))).toMatchObject({ id: received.length });
  } finally {
    await rt.sql`delete from request_id where project_slug = 'shop'`;
  }
  // Nor when the first is unknown, or the inputs differ under the very same ID.
  mode = "hang";
  await create(FIRST, "Q");
  mode = "ok";
  expect(json(await create("third", "Q", bob))).toMatchObject({ echoed: '{"title":"third"}' });
  // And Bob's use did not take the ID from Alice.
  expect(json(await create(FIRST, "R"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
});

it("8. after a fingerprint key change: refused because nobody can tell, never 'already done'", async () => {
  await create(FIRST, "R");
  process.env.INPUT_FINGERPRINT_KEY = randomBytes(32).toString("base64url");
  for (const title of [FIRST, "other"]) {
    const r = await create(title, "R");
    expect(text(r)).toMatch(/cannot tell whether this is the same request/i);
    expect(r.payload?.result).toMatchObject({ isError: true });
    expect(r.raw).not.toMatch(/already ?done|id\\":1/i);
  }
  // Another tool is a different request under any key.
  const list = { app: "helpdesk", pass: alice, tool: "list_my_tickets", args: {}, requestId: "R" };
  expectRefused(await callTool(rt.fetchHandler, list));
  expect(received).toHaveLength(1);
  expect(json(await create("other", "R-new"))).toMatchObject({ id: 2 });
});

it("9. an attempt that never got past the five checks does not use its ID up", async () => {
  const close = (ticketId: number, more = {}) =>
    callToolModern(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "close_my_ticket",
      args: { ticketId },
      requestId: "R",
      canElicit: true,
      ...more,
    });
  await close(1); // asked, and the person changes their mind about which one
  const asked = (await close(2)).payload?.result as { requestState: string };
  const yes = { confirm: { action: "accept", content: { confirm: true } } };
  const done = await close(2, { requestState: asked.requestState, inputResponses: yes });
  expect(received).toEqual([{ ticketId: 2 }]);
  expect(json(done)).toMatchObject({ id: 1 });
});
