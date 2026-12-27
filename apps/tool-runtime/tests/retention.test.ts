/**
 * Data is deleted when its time is up, and deleting it never lets an action happen twice.
 *
 * Time is moved by making rows older, by the database's own clock, so the real rule decides.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { loadRecordProtection } from "../src/record-protection.js";
import { saveActionRecord } from "../src/recorder.js";
import { deleteExpired, startRetention } from "../src/retention.js";
import { callTool, runtime } from "./helpers.js";

const OTHER = "retention-other";
let app: Server;
let mode: "ok" | "empty" | "hang" = "ok";
let sent = 0;
let rt: ReturnType<typeof runtime>;
let alice: string;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };

const create = async (title: string, requestId?: string) => {
  const r = await callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass: alice,
    tool: "create_ticket",
    args: { title },
    requestId,
  });
  return String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");
};
const sweep = () =>
  deleteExpired(rt.db, (slug, err) => {
    throw new Error(`${slug}: ${err}`);
  });
const rows = (slug = "helpdesk") =>
  rt.sql`select * from action_record where project_slug = ${slug} order by created_at`;
const age = (interval: string) =>
  rt.sql.unsafe(`update action_record set created_at = created_at - interval '${interval}',
      result_saved_at = result_saved_at - interval '${interval}';
    update action_claim set first_sent_at = first_sent_at - interval '${interval}',
      settled_at = settled_at - interval '${interval}';
    update request_id set first_used_at = first_used_at - interval '${interval}'`);
const claims = () =>
  rt.sql`select * from action_claim where project_slug = 'helpdesk' order by first_sent_at`;
const ids = async () =>
  (await rt.sql`select request_id from request_id where project_slug = 'helpdesk' order by request_id`).map(
    (r) => r.request_id,
  );

/** A finished action, written straight into the table. */
async function saved(projectSlug: string, more: object = {}) {
  const loaded = await loadRecordProtection();
  if (!loaded.ok) throw new Error(loaded.reason);
  const id = randomUUID();
  await saveActionRecord(
    rt.db,
    {
      id,
      projectSlug,
      customerId: "alice",
      toolName: "any",
      versionId: null,
      checks: [],
      outcome: "success",
      appCalled: true,
      result: { id: 1 },
      ...more,
    },
    loaded.protection,
  );
  return id;
}

const clearOther = async () => {
  await rt.sql`delete from action_record where project_slug = ${OTHER}`;
  await rt.sql`delete from project where slug = ${OTHER}`;
};

beforeAll(async () => {
  app = createServer(async (req, res) => {
    for await (const _ of req);
    sent++;
    if (mode === "hang") return;
    res.writeHead(201).end(mode === "empty" ? "" : JSON.stringify({ id: sent }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  process.env.APP_CALL_TIMEOUT_MS = "300";
  await push();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await clearOther();
  await rt.close();
  await rt.sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = before.url;
  if (before.timeout === undefined) delete process.env.APP_CALL_TIMEOUT_MS;
  else process.env.APP_CALL_TIMEOUT_MS = before.timeout;
});

beforeEach(async () => {
  mode = "ok";
  sent = 0;
  await seed();
  await clearOther();
  await rt.sql`insert into project (slug, name, api_base_url, app_key_secret_name)
    values (${OTHER}, 'Other', 'http://localhost:1', 'NONE')`;
});

it("1. a saved answer is deleted after 24 hours, and the action is still not repeated", async () => {
  await create("a", "R-1");
  await age("23 hours 59 minutes");
  await sweep();
  expect(JSON.parse(await create("a", "R-1"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });

  await age("1 minute");
  await sweep();
  const [first] = await rows();
  expect(first).toMatchObject({ outcome: "success", result: null, result_key_id: null });
  expect(first?.result_saved_at, "nothing says that there was an answer").not.toBeNull();

  const again = JSON.parse(await create("a", "R-1"));
  expect(again.alreadyDone).toBe(true);
  expect(again).not.toHaveProperty("result");
  expect(again.note).toMatch(/not done again/);
  expect((await rows()).at(-1)?.detail).toMatch(/deleted when its time was up/);
  expect(sent).toBe(1);
});

it("2. a repeat does not keep the answer alive", async () => {
  await create("a", "R-1");
  await age("23 hours");
  await create("a", "R-1");
  await age("1 hour");
  await sweep();
  expect(await rt.sql`select 1 from action_record where result is not null`).toHaveLength(0);
});

it("3. an app that answered with nothing is not reported as a deleted answer", async () => {
  mode = "empty";
  await create("a", "R-1");
  expect(JSON.parse(await create("a", "R-1"))).toMatchObject({ alreadyDone: true, result: null });
});

it("4. the 24 hours start when the answer is saved, however old its record is", async () => {
  const id = await saved(OTHER, { createdAt: new Date(Date.now() - 48 * 3_600_000) });
  await sweep();
  expect((await rows(OTHER)).find((r) => r.id === id)?.result).not.toBeNull();
});

it("5. an answer from before answers had a time of their own goes by its record's time", async () => {
  await saved(OTHER);
  await rt.sql`update action_record set result_saved_at = null, created_at = created_at - interval '25 hours',
    result = '{"readable": "from before encryption"}', result_key_id = null where project_slug = ${OTHER}`;
  await sweep();
  expect((await rows(OTHER))[0]).toMatchObject({ result: null });
  expect((await rows(OTHER))[0]?.result_saved_at).not.toBeNull();
});

it("6. an action record is deleted after 365 days and not before", async () => {
  await saved("helpdesk");
  await age("364 days 23 hours");
  await sweep();
  expect(await rows()).toHaveLength(1);
  await age("1 hour");
  await sweep();
  expect(await rows()).toHaveLength(0);
});

it("7. a project may choose shorter times, which apply to that project only", async () => {
  await rt.sql`update project set answer_retention_hours = 2, record_retention_days = 3 where slug = ${OTHER}`;
  await saved("helpdesk");
  await saved(OTHER);
  await age("2 hours");
  await sweep();
  expect((await rows(OTHER))[0]?.result).toBeNull();
  expect((await rows())[0]?.result).not.toBeNull();
  await age("70 hours");
  await sweep();
  expect(await rows(OTHER)).toHaveLength(0);
  expect(await rows()).toHaveLength(1);
});

it("8. the database refuses longer times, and none at all", async () => {
  for (const bad of [
    "answer_retention_hours = 25",
    "answer_retention_hours = 0",
    "answer_retention_hours = null",
    "record_retention_days = 366",
    "record_retention_days = 0",
    "record_retention_days = null",
  ]) {
    await expect(rt.sql.unsafe(`update project set ${bad} where slug = '${OTHER}'`), bad).rejects.toThrow();
  }
});

it("9. once its records are gone, no request ID that meant the action can do it again", async () => {
  await rt.sql`update project set record_retention_days = 1 where slug = 'helpdesk'`;
  await create("a", "R-did-it");
  await create("a", "R-was-told"); // recognised by its inputs: only its action record ties it
  expect(sent).toBe(1);
  // The same ID had also waited for an earlier action, which failed. The later one is what counts.
  await rt.sql`insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
      inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, first_sent_at, deadline_at)
    select 'failed-first', project_slug, customer_id, tool_name, checks, 'R-another', inputs_fingerprint,
      inputs_fingerprint_key_id, 'k', 'failed', first_sent_at - interval '1 hour', deadline_at
    from action_claim where project_slug = 'helpdesk'`;
  await rt.sql`insert into action_record (id, project_slug, customer_id, tool_name, checks, outcome,
      app_called, request_id, claim_id, created_at)
    values ('waited-first', 'helpdesk', 'alice', 'create_ticket', '[]', 'refused', false, 'R-was-told',
      'failed-first', localtimestamp - interval '1 hour')`;
  await age("364 days");
  await sweep();
  expect(await rows()).toHaveLength(0);

  for (const id of ["R-did-it", "R-was-told"]) {
    expect(JSON.parse(await create("a", id)), id).toMatchObject({ alreadyDone: true });
  }
  expect(sent).toBe(1);
  // Still a different request, too.
  expect(await create("b", "R-was-told")).toMatch(/already used for a different request/);
});

it("10. an action nobody knows the outcome of still blocks after its record is gone", async () => {
  mode = "hang";
  await create("a", "R-1");
  await age("3000 days");
  await sweep();
  expect(await rows()).toHaveLength(0);
  mode = "ok";
  expect(await create("a", "R-2")).toMatch(/never learned whether it completed/);
  expect(await create("b", "R-1"), "its ID was freed").toMatch(/already used for a different request/);
  expect(sent).toBe(1);
});

it("11. more than one batch is deleted in one go", async () => {
  await rt.sql`insert into action_record
      (id, project_slug, tool_name, checks, outcome, app_called, result, created_at)
    select 'bulk-' || n, ${OTHER}, 'any', '[]', 'success', true, '{}',
      localtimestamp - case when n <= 1001 then interval '400 days' else interval '2 days' end
    from generate_series(1, 2002) n`;
  expect(await sweep()).toEqual({ answers: 2002, records: 1001, claims: 0, requestIds: 0 });
});

it("12. a project that cannot be cleaned does not stop the others, and is tried again", async () => {
  // 'helpdesk' is made to fail; both orders of the two projects are covered by failing each.
  await rt.sql.unsafe(`create or replace function retention_test_refuse() returns trigger language plpgsql
    as $$ begin raise exception 'private words'; end $$`);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [bad, good] of [
      ["helpdesk", OTHER],
      [OTHER, "helpdesk"],
    ] as const) {
      // First, because a check begun in the round before may still be running.
      await rt.sql.unsafe(`create trigger retention_test before delete on action_record for each row
        when (old.project_slug = '${bad}') execute function retention_test_refuse()`);
      await saved(bad);
      await saved(good);
      await age("400 days");
      const running = startRetention(rt.db, 50);
      try {
        await vi.waitFor(async () => expect(await rows(good)).toHaveLength(0), 5000);
        // Not at once: the good one may have been cleaned before the bad one was tried.
        const logged = () => log.mock.calls.flat().join("\n");
        await vi.waitFor(() => expect(logged()).toContain(`could not delete expired data of ${bad}`), 5000);
        expect(await rows(bad)).toHaveLength(1);
        await rt.sql.unsafe("drop trigger retention_test on action_record");
        await vi.waitFor(async () => expect(await rows(bad)).toHaveLength(0), 5000);
      } finally {
        running.stop();
      }
      expect(log.mock.calls.flat().join("\n")).not.toContain("private words");
    }
  } finally {
    log.mockRestore();
    await rt.sql.unsafe("drop function retention_test_refuse() cascade");
  }
});

it("13. the real runtime does this by itself when it starts", async () => {
  await saved("helpdesk");
  await age("400 days");
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, PORT: undefined, TOOL_RUNTIME_PORT: "4104" },
    stdio: "ignore",
  });
  try {
    const end = Date.now() + 15_000;
    while ((await rows()).length > 0 && Date.now() < end) await sleep(100);
    expect(await rows()).toHaveLength(0);
  } finally {
    const died = once(child, "exit");
    child.kill("SIGKILL");
    await died;
  }
});

it("14. what prevents a repeat goes 365 days after the action was settled, and not before", async () => {
  await create("a", "R-1");
  await create("a", "R-2"); // told "already done"
  await age("364 days 23 hours");
  await sweep();
  expect(await claims()).toHaveLength(1);
  expect(await ids()).toEqual(["R-1", "R-2"]);

  await age("1 hour");
  await sweep();
  expect(await claims()).toHaveLength(0);
  expect(await ids()).toEqual([]);
  // Both IDs are new again, and mean nothing old.
  expect(JSON.parse(await create("b", "R-1"))).toEqual({ id: 2 });
  expect(JSON.parse(await create("c", "R-2"))).toEqual({ id: 3 });
});

it("15. the year starts when the action is settled, not when it was sent", async () => {
  await create("a", "R-1");
  await age("400 days");
  await rt.sql`update action_claim set settled_at = now() - interval '1 day'`;
  await sweep();
  expect(await claims()).toHaveLength(1);
  expect(await ids(), "its ID went first").toEqual(["R-1"]);
  expect(JSON.parse(await create("a", "R-1"))).toMatchObject({ alreadyDone: true });
  expect(sent).toBe(1);
});

it("16. an old ID stays while any action it could mean is left, whatever ties them", async () => {
  await create("a", "R-1");
  await create("a", "R-2");
  await rt.sql`update request_id set first_used_at = now() - interval '400 days'`;
  await sweep();
  expect(await ids(), "tied by its action record").toEqual(["R-1", "R-2"]);

  await rt.sql`update action_record set created_at = created_at - interval '400 days'`;
  await sweep();
  expect(await rows()).toHaveLength(0);
  await sweep();
  expect(await ids(), "tied by its own row").toEqual(["R-1", "R-2"]);
  expect(await create("b", "R-2")).toMatch(/already used for a different request/);
});

it("17. an action that was run again is kept as long as the one that replaced it", async () => {
  await create("a", "R-new");
  const [done] = await claims();
  await rt.sql`insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
      inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, first_sent_at, deadline_at,
      settled_at, replaced_by)
    select 'run-again', project_slug, customer_id, tool_name, checks, 'R-old', inputs_fingerprint,
      inputs_fingerprint_key_id, 'k', 'run_again', now() - interval '400 days', deadline_at,
      now() - interval '400 days', id
    from action_claim where id = ${done?.id}`;
  await sweep();
  expect(await claims()).toHaveLength(2);
  expect(JSON.parse(await create("a", "R-old"))).toMatchObject({ alreadyDone: true });
  expect(sent).toBe(1);

  await age("366 days");
  await sweep();
  await sweep(); // the replacement first, then the one that led to it
  expect(await claims()).toHaveLength(0);
});

it("18. an ID used for a tool with nothing to repeat goes a year after its first use", async () => {
  await callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass: alice,
    tool: "list_my_tickets",
    args: {},
    requestId: "R-read",
  });
  await age("364 days");
  await sweep();
  expect(await ids()).toEqual(["R-read"]);
  await age("1 day");
  await sweep();
  expect(await ids()).toEqual([]);
});

it.each(["in_progress", "unknown"])("19. a claim that is %s is never deleted", async (status) => {
  await create("a", "R-1");
  // Even with a settled time on it, which nothing should ever write.
  await rt.sql`update action_claim set status = ${status}`;
  // As after a crash: the claim is the only thing that says what the ID was for.
  await rt.sql`delete from action_record where project_slug = 'helpdesk'`;
  await age("3000 days");
  await sweep();
  expect(await claims()).toHaveLength(1);
  expect(await ids(), "its ID was freed").toEqual(["R-1"]);
});
