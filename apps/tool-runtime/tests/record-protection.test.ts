/**
 * What a customer typed never appears in an action record.
 *
 * The app here is a stub that ECHOES the customer's text in every kind of answer, because
 * real apps do, and that is how text gets into a record that never stored the inputs. The
 * check reads whole rows, not named columns, so a column added later is covered too.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { runFiveChecks } from "../src/five-checks.js";
import { loadRecordProtection, type SealedAnswer } from "../src/record-protection.js";
import { loadLiveTools } from "../src/tool-loader.js";
import { callTool, callToolModern, runtime } from "./helpers.js";

const MARK = "ZebraPrivateText";
const newKey = () => randomBytes(32).toString("base64url");
const FINGERPRINT_KEY = newKey();
const ANSWER_KEY = newKey();

type Mode = "ok" | "error" | "not-json" | "hang";
let mode: Mode = "ok";
let calls = 0;
let app: Server;
let appUrl: string;
let rt: ReturnType<typeof runtime>;
let alice: string;
let bob: string;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };

type Row = {
  id: string;
  outcome: string;
  detail: string | null;
  app_called: boolean;
  inputs_fingerprint: string | null;
  inputs_fingerprint_key_id: string | null;
  result: SealedAnswer | null;
  result_key_id: string | null;
};
const rows = async () =>
  (await rt.sql`select * from action_record where project_slug = 'helpdesk'
    order by created_at`) as unknown as Row[];

/** Every column of every row, as text, must be free of the marker in any form we can name. */
async function expectNoText(...marks: string[]) {
  const found = await rt.sql`select row_to_json(a)::text as whole from action_record a
    union all select row_to_json(c)::text from action_claim c
    union all select row_to_json(i)::text from request_id i`;
  expect(found.length, "nothing was recorded, so this would prove nothing").toBeGreaterThan(0);
  for (const { whole } of found as unknown as { whole: string }[]) {
    for (const mark of marks) {
      expect(whole).not.toContain(mark);
      expect(whole).not.toContain(Buffer.from(mark).toString("base64url").slice(0, -2));
      expect(whole).not.toContain(Buffer.from(mark).toString("hex"));
    }
  }
}

const create = (args: Record<string, unknown>, requestId?: string, pass = alice) =>
  callTool(rt.fetchHandler, { app: "helpdesk", pass, tool: "create_ticket", args, requestId });
const shown = (r: { payload: Record<string, unknown> | null }) =>
  String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");

beforeAll(async () => {
  app = createServer(async (req, res) => {
    let sent = "";
    for await (const c of req) sent += c;
    calls++;
    if (mode === "hang") return; // took it, never answers
    if (mode === "not-json") return void res.writeHead(200).end(MARK);
    res.writeHead(mode === "error" ? 422 : 201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: calls, echoed: sent ? JSON.parse(sent) : null }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  appUrl = `http://localhost:${(app.address() as AddressInfo).port}`;
  process.env.HELPDESK_BASE_URL = appUrl;
  process.env.APP_CALL_TIMEOUT_MS = "500";
  await push();
  await seed();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
  bob = await mintPass("bob", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = before.url;
  if (before.timeout === undefined) delete process.env.APP_CALL_TIMEOUT_MS;
  else process.env.APP_CALL_TIMEOUT_MS = before.timeout;
});

beforeEach(async () => {
  process.env.INPUT_FINGERPRINT_KEY = FINGERPRINT_KEY;
  process.env.SAVED_ANSWER_KEY = ANSWER_KEY;
  mode = "ok";
  calls = 0;
  await seed();
});

describe("what a customer typed never reaches an action record", () => {
  it("1. in any outcome, even when the app echoes it back", async () => {
    const say = (n: number) => ({ title: `${MARK} ${n}`, description: `${MARK} body` });
    await create(say(1), "R-1"); // success
    await create(say(1), "R-1"); // repeat
    await create(say(2), "R-2", bob); // refused
    mode = "error";
    await create(say(3), "R-3");
    mode = "not-json";
    await create(say(4), "R-4");
    mode = "hang";
    await create(say(5), "R-5");
    await rt.sql`update project set api_base_url = 'http://localhost:1' where slug = 'helpdesk'`;
    await create(say(6), "R-6");

    // Each case really was the outcome it claims to cover.
    expect((await rows()).map((r) => r.outcome)).toEqual([
      "success",
      "repeat",
      "refused",
      "app_error",
      "outcome_unknown",
      "outcome_unknown",
      "unavailable",
    ]);
    await expectNoText(MARK);
  });

  it("2. through a confirmation, whose sealed state does not carry it to the client either", async () => {
    const ticketId = 918273645;
    const close = (more: object = {}) =>
      callToolModern(rt.fetchHandler, {
        app: "helpdesk",
        pass: alice,
        tool: "close_my_ticket",
        args: { ticketId },
        canElicit: true,
        ...more,
      });
    const question = (await close()).payload?.result as { requestState: string };
    const readable = question.requestState
      .split(".")
      .map((part) => Buffer.from(part, "base64url").toString())
      .join("\n");
    expect(readable, "this is not the payload, so the next line proves nothing").toContain("close_my_ticket");
    expect(readable).not.toContain(String(ticketId));

    await close({
      inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
      requestState: question.requestState,
    });
    expect((await rows()).map((r) => r.outcome)).toEqual(["refused", "success"]);
    expect(calls).toBe(1);
    await expectNoText(String(ticketId));
  });

  it("3. when an input is refused because of a key the customer typed", async () => {
    // The SDK refuses these first today. Check 4 must be safe on its own.
    const record = (await loadLiveTools(rt.db, "helpdesk")).find((t) => t.toolName === "create_ticket")!;
    const checked = await runFiveChecks({
      db: rt.db,
      record: {
        ...record,
        inputSchema: { type: "object", additionalProperties: { type: "number" } },
      } as typeof record,
      customerId: "alice",
      inputs: { [MARK]: "text" },
    });
    expect(checked.ok).toBe(false);
    expect(checked.checks.at(-1)?.check).toBe("inputs_correct");
    expect(JSON.stringify(checked)).not.toContain(MARK);
  });
});

describe("the fingerprint", () => {
  const scope = { projectSlug: "helpdesk", customerId: "alice", toolName: "create_ticket" };
  const load = async () => {
    const loaded = await loadRecordProtection();
    if (!loaded.ok) throw new Error(loaded.reason);
    return loaded.protection;
  };

  it("4. is a keyed hash that ignores key order and is scoped to project, customer and tool", async () => {
    const p = await load();
    const base = p.fingerprint(scope, { a: 1, b: { c: 2, d: 3 } });
    expect(p.fingerprint(scope, { b: { d: 3, c: 2 }, a: 1 })).toBe(base);
    expect(p.fingerprint(scope, { a: 1, b: { c: 2, d: 4 } })).not.toBe(base);
    for (const other of [{ projectSlug: "shop" }, { customerId: "bob" }, { toolName: "other" }]) {
      expect(p.fingerprint({ ...scope, ...other }, { a: 1, b: { c: 2, d: 3 } })).not.toBe(base);
    }

    process.env.INPUT_FINGERPRINT_KEY = newKey();
    const rotated = await load();
    expect(rotated.fingerprint(scope, { a: 1, b: { c: 2, d: 3 } })).not.toBe(base);
    expect(rotated.fingerprintKeyId).not.toBe(p.fingerprintKeyId);
    expect(rotated.answerKeyId).toBe(p.answerKeyId);
  });

  it("5. is stored with the IDs of the keys that were used, and never the keys", async () => {
    await create({ title: "x" }, "R-1");
    await create({ title: "x" }, "R-2", bob);
    const p = await load();
    const [ok, refused] = await rows();
    expect(ok).toMatchObject({
      inputs_fingerprint: p.fingerprint(scope, { title: "x" }),
      inputs_fingerprint_key_id: p.fingerprintKeyId,
      result_key_id: p.answerKeyId,
    });
    expect(refused).toMatchObject({
      inputs_fingerprint_key_id: p.fingerprintKeyId,
      result: null,
      result_key_id: null,
    });
    await expectNoText(FINGERPRINT_KEY, ANSWER_KEY);
    expect(p.fingerprintKeyId).not.toBe(
      createHash("sha256").update(FINGERPRINT_KEY).digest("hex").slice(0, 16),
    );
  });
});

describe("the saved answer", () => {
  it("6. is still given back for a repeat, marked or not, without calling the app again", async () => {
    await create({ title: MARK }, "R-1");
    for (const id of ["R-1", "R-2"]) {
      const again = JSON.parse(shown(await create({ title: MARK }, id)));
      expect(again).toMatchObject({ alreadyDone: true, result: { id: 1, echoed: { title: MARK } } });
    }
    expect(calls).toBe(1);
    // Only the first record holds it. A copy in each repeat would outlive the original.
    expect((await rows()).map((r) => r.result !== null)).toEqual([true, false, false]);

    // The same answer encrypted three times never looks the same twice.
    const loaded = await loadRecordProtection();
    if (!loaded.ok) throw new Error(loaded.reason);
    const row = { id: "r", projectSlug: "p", customerId: "c", toolName: "t" };
    const sealed = [1, 2, 3].map(() => loaded.protection.seal(row, { same: "answer" }));
    expect(new Set(sealed.map((s) => s.iv)).size).toBe(3);
    expect(new Set(sealed.map((s) => s.data)).size).toBe(3);
  });

  it("7. after the key changes, a repeat still does not act twice, and says so", async () => {
    await create({ title: "x" }, "R-1");
    process.env.SAVED_ANSWER_KEY = newKey();
    const again = JSON.parse(shown(await create({ title: "x" }, "R-1")));
    expect(again.alreadyDone).toBe(true);
    expect(again).not.toHaveProperty("result");
    expect(again.note).toMatch(/not done again/);
    expect(calls).toBe(1);
    expect((await rows())[1]).toMatchObject({ outcome: "repeat", result: null, result_key_id: null });
    expect((await rows())[1]?.detail).toMatch(/which is not loaded/);
  });

  it("8. cannot be changed, or moved from one row to another", async () => {
    await create({ title: "first" }, "R-1");
    await create({ title: "second" }, "R-2");
    const [first, second] = (await rows()) as [Row, Row];
    // Alice's second answer placed in her first row: right key, right customer, wrong row.
    await rt.sql`update action_record set result = ${JSON.stringify(second.result)}::jsonb
      where id = ${first.id}`;
    const moved = JSON.parse(shown(await create({ title: "first" }, "R-1")));
    expect(moved.alreadyDone).toBe(true);
    expect(JSON.stringify(moved)).not.toContain("second");
    expect(moved).not.toHaveProperty("result");
    expect((await rows()).at(-1)?.detail).toMatch(/failed authentication/);

    const sealed = second.result as SealedAnswer;
    const data = sealed.data;
    const changed = { ...sealed, data: (data[0] === "A" ? "B" : "A") + data.slice(1) };
    await rt.sql`update action_record set result = ${JSON.stringify(changed)}::jsonb where id = ${second.id}`;
    const altered = JSON.parse(shown(await create({ title: "second" }, "R-2")));
    expect(altered).not.toHaveProperty("result");
    expect(calls).toBe(2);
    expect((await rows()).at(-1)?.detail).toMatch(/failed authentication/);
  });

  it("9. is not opened with a shortened authentication tag", async () => {
    const loaded = await loadRecordProtection();
    if (!loaded.ok) throw new Error(loaded.reason);
    const p = loaded.protection;
    const row = { id: "r", projectSlug: "p", customerId: "c", toolName: "t" };
    const sealed = p.seal(row, { a: 1 });
    expect(p.open(row, sealed, p.answerKeyId)).toEqual({ ok: true, value: { a: 1 } });
    const short = Buffer.from(sealed.tag, "base64url").subarray(0, 4).toString("base64url");
    expect(p.open(row, { ...sealed, tag: short }, p.answerKeyId).ok).toBe(false);
  });
});

describe("without both keys, nothing happens", () => {
  const good = FINGERPRINT_KEY;
  it.each([
    ["the fingerprint key is missing", "INPUT_FINGERPRINT_KEY", undefined],
    ["the answer key is missing", "SAVED_ANSWER_KEY", undefined],
    ["the fingerprint key is too short", "INPUT_FINGERPRINT_KEY", "short"],
    ["the answer key is too short", "SAVED_ANSWER_KEY", "short"],
    ["both are the same key", "SAVED_ANSWER_KEY", good],
  ])("10. %s: refused, recorded, and the app is never called", async (_, name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;

    const res = await create({ title: MARK }, "R-1");
    expect((res.payload?.result as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect(shown(res)).toMatch(/not set up correctly/);
    expect(shown(res), "the customer is told about our keys").not.toContain(name);
    expect(calls).toBe(0);

    const saved = await rows();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ outcome: "refused", app_called: false, inputs_fingerprint: null });
    expect(saved[0]?.detail).toContain(name);
    await expectNoText(MARK);
  });
});
