/** A request ID is letters, digits, dashes and underscores, 64 at most. Anything else is refused and not kept. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, callToolModern, runtime } from "./helpers.js";

const MARK = "ZebraPrivateText";
let app: Server;
let sent = 0;
let rt: ReturnType<typeof runtime>;
let alice: string;
let bob: string;
const beforeUrl = process.env.HELPDESK_BASE_URL;

const call = async (requestId: unknown, tool = "create_ticket", pass = alice) => {
  const args = tool === "create_ticket" ? { title: "x" } : {};
  const r = await callTool(rt.fetchHandler, { app: "helpdesk", pass, tool, args, requestId });
  const result = r.payload?.result as { isError?: boolean; content?: { text?: string }[] };
  return { isError: Boolean(result?.isError), text: String(result?.content?.[0]?.text ?? "") };
};
const rows = () => rt.sql`select * from action_record where project_slug = 'helpdesk' order by created_at`;

async function expectNotKept(mark: string) {
  const found = await rt.sql`select row_to_json(a)::text as whole from action_record a
    union all select row_to_json(c)::text from action_claim c
    union all select row_to_json(i)::text from request_id i`;
  expect(found.length, "nothing was recorded, so this would prove nothing").toBeGreaterThan(0);
  for (const { whole } of found) expect(whole).not.toContain(mark);
}

beforeAll(async () => {
  app = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(201).end(JSON.stringify({ id: ++sent }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  await push();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
  bob = await mintPass("bob", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = beforeUrl;
});

beforeEach(async () => {
  sent = 0;
  await seed();
});

it.each(["a", "7", "-", "_", "R-55", "req_55", "0b6f4d0e-6c55-4a51-9c5e-2f4f8b1f7a11", "Zz9-".repeat(16)])(
  "1. %s is accepted, kept as it is, and recognised again",
  async (id) => {
    expect((await call(id)).isError).toBe(false);
    expect(JSON.parse((await call(id)).text)).toMatchObject({ alreadyDone: true });
    expect(sent).toBe(1);
    expect((await rows()).map((r) => r.request_id)).toEqual([id, id]);
  },
);

it.each([
  ["65 characters", `${MARK}${"a".repeat(49)}`],
  ["empty", ""],
  ["only spaces", "  "],
  ["a space inside", `${MARK} Smith`],
  ["spaces around it, which are not trimmed", ` ${MARK} `],
  ["a line break at the end", `${MARK}\n`],
  ["a dot", `${MARK}.1`],
  ["an address", `${MARK}@example.com`],
  ["a letter outside A to Z", `${MARK}é`],
  ["a digit outside 0 to 9", `${MARK}٣`],
  ["a number", 12345],
  ["null", null],
  ["an object", { [MARK]: 1 }],
  ["a list holding a good one", [MARK]],
])("2. refused, recorded, not kept and not sent: %s", async (_, id) => {
  const r = await call(id);
  expect(r.isError).toBe(true);
  expect(r.text).toMatch(/not in the accepted format/);
  expect(r.text).not.toContain(MARK);
  expect(sent).toBe(0);
  const saved = await rows();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ outcome: "refused", app_called: false });
  expect(saved[0]?.detail).toMatch(/not in the accepted format/);
  expect(saved[0]?.request_id, "it has no ID of ours either").toMatch(/^[0-9a-f-]{36}$/);
  await expectNotKept(MARK);
  expect(await rt.sql`select 1 from request_id where project_slug = 'helpdesk'`).toHaveLength(0);
});

it("3. sending no ID at all is still fine", async () => {
  expect((await call(undefined)).isError).toBe(false);
  expect(sent).toBe(1);
});

it("4. a tool that only reads refuses it too", async () => {
  expect((await call(`${MARK} x`, "list_my_tickets")).text).toMatch(/not in the accepted format/);
  expect(sent).toBe(0);
  await expectNotKept(MARK);
});

it("5. somebody who may not use the tool gets the usual refusal, and the ID is not kept", async () => {
  const usual = await call(undefined, "create_ticket", bob);
  expect(await call(`${MARK} x`, "create_ticket", bob)).toEqual(usual);
  await expectNotKept(MARK);
});

it("6. nobody is asked to confirm something that will be refused anyway", async () => {
  const r = await callToolModern(rt.fetchHandler, {
    app: "helpdesk",
    pass: alice,
    tool: "close_my_ticket",
    args: { ticketId: 1 },
    canElicit: true,
    requestId: `${MARK} x`,
  });
  expect(r.payload?.result).toMatchObject({ isError: true });
  expect(r.raw).toMatch(/not in the accepted format/);
  await expectNotKept(MARK);
});

it("7. it is refused before the ID is looked at when the keys are missing, and still not kept", async () => {
  const key = process.env.SAVED_ANSWER_KEY;
  delete process.env.SAVED_ANSWER_KEY;
  try {
    expect((await call(`${MARK} x`)).text).toMatch(/not set up correctly/);
  } finally {
    process.env.SAVED_ANSWER_KEY = key;
  }
  await expectNotKept(MARK);
});
