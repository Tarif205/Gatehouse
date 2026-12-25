/**
 * Slice 4: "A repeated request does not create a second ticket." (blueprint 13.1, F1)
 *
 * HelpDesk creates ticket #881, the answer is lost on the way back, and Alice's agent app
 * asks again. No database can fix this on its own: HelpDesk's save was correct and
 * durable, and two identical tickets break no rule of its own. The platform has to notice.
 *
 * Three layers, each tested separately, because each covers a case the others do not:
 *   1 the agent app marks the repeat with the same request id
 *   2 it does not, but the same call arrives again within a short window
 *   3 the app's own duplicate rule, via the Idempotency-Key we pass on
 *
 * And the case that must never be guessed: the request was SENT and no answer came back.
 *
 * Each test says which side it proves - OURS or THE APP'S.
 */

import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { APP_KEY, callTool, HELPDESK_PORT, hd, runtime, startHelpDesk } from "./helpers.js";

let helpdesk: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alicePass: string;

const isError = (p: Record<string, unknown> | null) => Boolean((p?.result as { isError?: boolean })?.isError);
const shown = (p: Record<string, unknown> | null) =>
  String(((p?.result as { content?: { text?: string }[] })?.content ?? [])[0]?.text ?? "");
const body = (p: Record<string, unknown> | null) => JSON.parse(shown(p)) as Record<string, unknown>;

const create = (args: Record<string, unknown>, requestId?: string) =>
  callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass: alicePass,
    tool: "create_ticket",
    args,
    requestId,
  });

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  process.env.APP_CALL_TIMEOUT_MS = "1500"; // so an unanswered call does not take 10s
  await push();
  helpdesk = await startHelpDesk();
  await seed();
  rt = runtime();
  alicePass = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
  process.env.APP_CALL_TIMEOUT_MS = undefined;
});

beforeEach(async () => {
  await hd.reset();
  await seed();
});

describe("slice 4 - a repeat does not act twice", () => {
  it("1. OURS (layer 1): the same request id returns the saved answer, and makes no second ticket", async () => {
    const first = await create({ title: "Printer broken", description: "again" }, "R-55");
    expect(isError(first.payload)).toBe(false);
    const ticketId = body(first.payload).id;
    expect(ticketId).toBeTypeOf("number");

    await hd.clearLog();
    const second = await create({ title: "Printer broken", description: "again" }, "R-55");

    // The answer is the first one, clearly flagged as not a new action.
    expect(isError(second.payload)).toBe(false);
    const repeated = body(second.payload);
    expect(repeated.alreadyDone).toBe(true);
    expect((repeated.result as { id: number }).id).toBe(ticketId);
    expect(String(repeated.note)).toMatch(/already done/i);

    // HelpDesk was not asked a second time, and holds exactly one ticket.
    expect(await hd.requests()).toHaveLength(0);
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
  });

  it("1b. OURS: the same request id with DIFFERENT inputs is refused, not called 'already done'", async () => {
    await create({ title: "Printer broken" }, "R-55");
    const second = await create({ title: "Screen broken" }, "R-55");

    expect(shown(second.payload)).not.toMatch(/already ?done/i);
    expect(shown(second.payload)).toMatch(/already used for a different request.*new request ID/i);
    expect(isError(second.payload)).toBe(true);
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
  });

  it("2. OURS (layer 1): a DIFFERENT request id with the same inputs is still only one ticket", async () => {
    // Layer 2 catches what layer 1 cannot: the agent app forgot to reuse the id.
    await create({ title: "Same text", description: "d" }, "R-1");
    const second = await create({ title: "Same text", description: "d" }, "R-2");

    expect(body(second.payload).alreadyDone).toBe(true);
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);

    const rows = await rt.sql`
      select outcome, detail from action_record
      where tool_name = 'create_ticket' order by created_at desc limit 1`;
    const row = rows[0] as { outcome: string; detail: string };
    expect(row.outcome).toBe("repeat");
    expect(row.detail).toMatch(/repeat_window/);
  });

  it("3. OURS: a genuinely different request is not mistaken for a repeat", async () => {
    await create({ title: "First thing", description: "a" }, "R-10");
    const other = await create({ title: "Second thing", description: "b" }, "R-11");

    expect(body(other.payload).alreadyDone).toBeUndefined();
    expect((await hd.tickets()) as unknown[]).toHaveLength(2);
  });

  it("4. OURS: the repeat window is per tool, and reading is never blocked", async () => {
    // list_my_tickets is safe to repeat, so asking twice must give a fresh answer both
    // times - silently returning a stale list would be its own bug.
    await create({ title: "One", description: "a" }, "R-20");
    const firstList = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "list_my_tickets",
      args: {},
      requestId: "R-21",
    });
    await create({ title: "Two", description: "b" }, "R-22");
    const secondList = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "list_my_tickets",
      args: {},
      requestId: "R-21", // the SAME id as before
    });

    expect(JSON.parse(shown(firstList.payload))).toHaveLength(1);
    expect(JSON.parse(shown(secondList.payload))).toHaveLength(2); // fresh, not the saved one
  });

  it("5. OURS: a request that was SENT and never answered is not called 'nothing happened'", async () => {
    await hd.hang(true);
    const res = await create({ title: "Sent but unanswered", description: "x" }, "R-30");
    await hd.hang(false);

    expect(isError(res.payload)).toBe(true);
    // The honest message: we do not know, so nothing was retried.
    expect(shown(res.payload)).toMatch(/never learned whether it completed/i);
    expect(shown(res.payload)).not.toMatch(/nothing was changed/i);

    // It DID happen at the app - which is exactly why guessing would be wrong.
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);

    const rows = await rt.sql`
      select outcome, app_called, request_id from action_record
      where tool_name = 'create_ticket' order by created_at desc limit 1`;
    const row = rows[0] as { outcome: string; app_called: boolean; request_id: string };
    expect(row.outcome).toBe("outcome_unknown");
    expect(row.app_called).toBe(true); // it was sent
    expect(row.request_id).toBe("R-30");
  });

  it("6. OURS: after an unknown outcome, a repeat is refused rather than sent again", async () => {
    await hd.hang(true);
    await create({ title: "Unknown", description: "x" }, "R-40");
    await hd.hang(false);
    await hd.clearLog();

    // The app does not promise to dedupe (app_honours_request_id is false by default),
    // so the only safe answer is to say we cannot tell.
    const again = await create({ title: "Unknown", description: "x" }, "R-40");
    expect(isError(again.payload)).toBe(true);
    expect(shown(again.payload)).toMatch(/never learned whether it completed/i);
    expect(await hd.requests()).toHaveLength(0); // not sent again
    expect((await hd.tickets()) as unknown[]).toHaveLength(1); // still one
  });

  it("6b. OURS: a retry with a DIFFERENT request id is refused after an unknown outcome too", async () => {
    await hd.hang(true);
    await create({ title: "Unknown", description: "x" }, "R-41");
    await hd.hang(false);
    await hd.clearLog();

    const again = await create({ title: "Unknown", description: "x" }, "R-42");
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
    expect(await hd.requests()).toHaveLength(0);
    expect(isError(again.payload)).toBe(true);
  });

  it("7. OURS+APP'S (layer 3): where the app dedupes, the repeat IS sent and still makes one ticket", async () => {
    await rt.sql`
      update capability_record set app_honours_request_id = true, idempotency_window_seconds = 3600
      where tool_name = 'create_ticket'`;

    await hd.hang(true);
    await create({ title: "Dedupe", description: "x" }, "R-50");
    await hd.hang(false);
    await hd.clearLog();

    const again = await create({ title: "Dedupe", description: "x" }, "R-50");

    // This time it was safe to ask again, because HelpDesk itself refuses the duplicate.
    expect(isError(again.payload)).toBe(false);
    expect(await hd.requests()).not.toHaveLength(0); // it WAS sent
    expect((await hd.tickets()) as unknown[]).toHaveLength(1); // and still one ticket
  });

  it("8. APP'S rule: HelpDesk is sent our own Idempotency-Key, one per action", async () => {
    await create({ title: "Keyed", description: "x" }, "R-60");
    const log = (await hd.requests()) as { method: string; path: string }[];
    expect(log.some((r) => r.method === "POST" && r.path === "/tickets")).toBe(true);

    // Ours, not the client's: two customers may both call their request "R-60".
    const [claim] = await rt.sql`select idempotency_key as key from action_claim where request_id = 'R-60'`;
    const key = (claim as { key: string }).key;
    expect(key).not.toBe("R-60");

    // Proven at the app, not just asserted of ourselves: a second call with that key,
    // made directly, returns the same ticket instead of making another.
    const direct = await fetch(`http://localhost:${HELPDESK_PORT}/tickets`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${APP_KEY}`,
        "content-type": "application/json",
        "idempotency-key": key,
        ...(await import("./helpers.js").then((m) => m.asCustomer("alice"))),
      },
      body: JSON.stringify({ title: "Keyed", description: "x" }),
    });
    expect(direct.status).toBe(200);
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
  });

  it("9. OURS: every attempt is written down, repeats included", async () => {
    await create({ title: "Audited", description: "x" }, "R-70");
    await create({ title: "Audited", description: "x" }, "R-70");

    const rows = await rt.sql`
      select outcome, app_called, request_id from action_record
      where tool_name = 'create_ticket' order by created_at asc`;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ outcome: "success", app_called: true, request_id: "R-70" });
    expect(rows[1]).toMatchObject({ outcome: "repeat", app_called: false, request_id: "R-70" });
  });

  it("10. OURS: two repeats sent back to back still make one ticket", async () => {
    await hd.ignoreRequestIds(true); // the app's own rule is OFF, so this is ours alone

    const [a, b] = await Promise.all([
      create({ title: "At once", description: "x" }, "R-90"),
      create({ title: "At once", description: "x" }, "R-90"),
    ]);

    const tickets = (await hd.tickets()) as { id: number }[];
    expect(tickets).toHaveLength(1);
    const onlyTicket = tickets[0] as { id: number };

    // One real action, one recognised repeat.
    const rows = await rt.sql`
      select outcome from action_record where request_id = 'R-90' order by created_at asc`;
    expect(rows.map((r) => (r as { outcome: string }).outcome)).toEqual(["success", "repeat"]);

    for (const res of [a, b]) {
      if (!isError(res.payload)) {
        const shownBody = body(res.payload);
        const id = (shownBody.result as { id?: number } | undefined)?.id ?? shownBody.id;
        expect(id).toBe(onlyTicket.id);
      }
    }
  });

  it("10b. OURS: the database refuses a second SUCCESS for one request id", async () => {
    // Test 10 does NOT prove this. Those two calls were serialised ~14ms apart, so the
    // second simply read the first's record - the index was never reached. A genuine
    // simultaneous double-send is what the index is for, so it is tested here directly,
    // against the database, rather than claimed from a path that does not race.
    const base = {
      projectSlug: "helpdesk",
      customerId: "alice",
      toolName: "create_ticket",
      checks: JSON.stringify([]),
      outcome: "success",
      appCalled: true,
      safeToRepeat: false,
      requestId: "R-RACE",
    };
    const insert = (id: string) => rt.sql`
      insert into action_record
        (id, project_slug, customer_id, tool_name, checks, outcome, app_called,
         safe_to_repeat, request_id)
      values (${id}, ${base.projectSlug}, ${base.customerId}, ${base.toolName},
              ${base.checks}::jsonb, ${base.outcome}, ${base.appCalled},
              ${base.safeToRepeat}, ${base.requestId})`;

    await insert("race-1");
    await expect(insert("race-2")).rejects.toThrow(/duplicate key|unique/i);

    // A tool that IS safe to repeat is deliberately not constrained: asking twice for your
    // own tickets with one id must not be blocked.
    const safe = (id: string) => rt.sql`
      insert into action_record
        (id, project_slug, customer_id, tool_name, checks, outcome, app_called,
         safe_to_repeat, request_id)
      values (${id}, 'helpdesk', 'alice', 'list_my_tickets', '[]'::jsonb, 'success', true,
              true, 'R-RACE-SAFE')`;
    await safe("safe-1");
    await expect(safe("safe-2")).resolves.toBeDefined();
  });

  it("11. OURS: an attempt refused by the five checks never counts as the action having happened", async () => {
    const bobPass = await mintPass("bob", "helpdesk");
    // Bob may not create. His refusal must not become a saved answer that blocks or
    // satisfies anyone's later request.
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: bobPass,
      tool: "create_ticket",
      args: { title: "Refused", description: "x" },
      requestId: "R-80",
    });
    const mine = await create({ title: "Refused", description: "x" }, "R-80");

    expect(isError(mine.payload)).toBe(false);
    expect(body(mine.payload).alreadyDone).toBeUndefined();
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
  });
});
