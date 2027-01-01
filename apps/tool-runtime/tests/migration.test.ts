/**
 * The database upgrade on tables that already have rows in them.
 *
 * Runs in a schema of its own inside the local database, taken back to the shape it had before
 * claims existed. An upgrade that keeps every row but forgets what the rows MEAN would let
 * each earlier action happen a second time, so what is tested is what a customer gets.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { checkDevPass } from "../../../fixtures/dev-pass/src/check.js";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { makeDb } from "../src/db/client.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { loadRecordProtection } from "../src/record-protection.js";
import { saveActionRecord } from "../src/recorder.js";
import { createRuntime } from "../src/server.js";
import { callTool } from "./helpers.js";

const SCHEMA = "migration_test";
const url = `${process.env.DATABASE_URL}?search_path=${SCHEMA}`;
const beforeUrl = process.env.HELPDESK_BASE_URL;
let app: Server;
let sent = 0;
let alice: string;
const { db, sql } = makeDb(url);
const rt = createRuntime({ db, checkPass: checkDevPass });

const create = async (title: string, requestId: string) => {
  const r = await callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass: alice,
    tool: "create_ticket",
    args: { title },
    requestId,
  });
  return String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");
};

/** A send, written the way the version before claims wrote it. */
async function oldRecord(
  title: string,
  requestId: string,
  outcome: "success" | "outcome_unknown" | "repeat" | "refused",
  passed = true,
) {
  const loaded = await loadRecordProtection();
  if (!loaded.ok) throw new Error(loaded.reason);
  const scope = { projectSlug: "helpdesk", customerId: "alice", toolName: "create_ticket" };
  const id = randomUUID();
  const { protection } = loaded;
  const inputsFingerprint = protection.fingerprint(scope, { title });
  const appCalled = outcome === "success" || outcome === "outcome_unknown";
  const result = outcome === "success" ? { id: 99, was: title } : null;
  const row = {
    ...scope,
    id,
    versionId: null,
    checks: [{ check: "confirmation" as const, passed }],
    outcome,
    appCalled,
    requestId,
    result,
  };
  await saveActionRecord(db, { ...row, inputsFingerprint, safeToRepeat: false }, protection);
  return id;
}

beforeAll(async () => {
  app = createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(201).end(JSON.stringify({ id: ++sent }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  alice = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${SCHEMA} cascade`);
  await rt.close();
  await sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = beforeUrl;
});

beforeEach(async () => {
  sent = 0;
  await sql.unsafe(`drop schema if exists ${SCHEMA} cascade; create schema ${SCHEMA}`);
  await push(url);
  const [here] = await sql`select current_schema() as name`;
  expect(here?.name, "this would alter the real tables").toBe(SCHEMA);
  await seed(url);
});

/** Back to the old shape. The rows stay. */
const undoClaims = () =>
  sql.unsafe(`
    drop table ${SCHEMA}.action_claim;
    drop index ${SCHEMA}.action_record_request_idx;
    alter table ${SCHEMA}.capability_record
      drop column idempotency_window_seconds, drop column unavailable_means_not_processed;`);

it("1. earlier successes, and earlier unknown outcomes, are still never repeated", async () => {
  await oldRecord("done", "R-done", "success");
  await oldRecord("lost", "R-lost-1", "outcome_unknown");
  await oldRecord("lost", "R-lost-2", "outcome_unknown"); // the bug this branch fixed: sent twice
  await oldRecord("resolved", "R-resolved", "outcome_unknown");
  await oldRecord("resolved", "R-resolved", "success");
  await undoClaims();
  await sql.unsafe(`alter table ${SCHEMA}.action_record drop column claim_id`);

  await push(url);
  const once = await sql`select * from action_claim order by id`;
  await push(url);
  expect(await sql`select * from action_claim order by id`, "not safe to run twice").toEqual(once);
  expect(await sql`select 1 from action_record`, "a row was lost").toHaveLength(5);
  expect(await sql`select 1 from action_record where claim_id is null`).toHaveLength(0);

  expect(JSON.parse(await create("done", "R-done"))).toMatchObject({ result: { id: 99, was: "done" } });
  for (const id of ["R-lost-1", "R-lost-2", "R-lost-3"]) {
    expect(await create("lost", id), id).toMatch(/never learned/);
  }
  // Under a new ID too: a matched ID is answered before any block is looked at.
  for (const id of ["R-resolved", "R-new-id"]) {
    expect(JSON.parse(await create("resolved", id)), id).toMatchObject({ result: { was: "resolved" } });
  }
  expect(sent).toBe(0);
  expect(JSON.parse(await create("new", "R-new"))).toEqual({ id: 1 });
});

it("1b. an ID used before the upgrade still means that request, by the customer who used it", async () => {
  await oldRecord("done", "R-done", "success");
  await sql.unsafe(`drop table ${SCHEMA}.request_id`);
  await push(url);
  await push(url);
  expect(await create("other", "R-done")).toMatch(/already used for a different request/);
  expect(JSON.parse(await create("done", "R-done"))).toMatchObject({ result: { was: "done" } });
  expect(sent).toBe(0);
});

it("1c. IDs that never reached the app, or crashed on the way, count as used too", async () => {
  await oldRecord("a", "R-given-saved-answer", "repeat");
  await oldRecord("b", "R-waited", "refused");
  await oldRecord("c", "R-crashed", "outcome_unknown");
  await push(url); // gives the last one its claim
  await sql`delete from action_record where request_id = 'R-crashed'`; // a crash leaves only that
  await oldRecord("d", "R-stopped-by-a-check", "refused", false);
  await sql.unsafe(`drop table ${SCHEMA}.request_id`);
  await push(url);
  for (const id of ["R-given-saved-answer", "R-waited", "R-crashed"]) {
    expect(await create("other", id), id).toMatch(/already used for a different request/);
  }
  expect(sent).toBe(0);
  expect(JSON.parse(await create("other", "R-stopped-by-a-check"))).toEqual({ id: 1 });
});

it("1d. an ID that was told 'already done' before the upgrade does not act after it", async () => {
  await oldRecord("a", "R-first", "success");
  await oldRecord("a", "R-told", "repeat");
  await push(url);
  await sql`update action_claim set settled_at = now() - interval '1 day'`; // no window to help
  expect(JSON.parse(await create("a", "R-told"))).toMatchObject({ alreadyDone: true, result: { id: 99 } });
  expect(sent).toBe(0);
  expect(JSON.parse(await create("a", "R-new"))).toEqual({ id: 1 });
});

it("2. a block that was cleared is not brought back by running the upgrade again", async () => {
  await oldRecord("lost", "R-1", "outcome_unknown");
  await oldRecord("lost", "R-2", "outcome_unknown");
  await push(url);
  await sql`update action_claim set status = 'already_happened', settled_at = now() - interval '1 day'`;
  await push(url);
  expect(await sql`select status from action_claim`).toEqual([{ status: "already_happened" }]);
});

it("3. rows from before fingerprints were hashed block too, and their text is not copied", async () => {
  await oldRecord("x", "R-1", "outcome_unknown");
  await sql`update action_record set inputs_fingerprint = '{"title":"ZebraPrivateText"}',
    inputs_fingerprint_key_id = null`;
  await sql.unsafe(`drop table ${SCHEMA}.request_id`);
  await push(url);
  expect(JSON.stringify(await sql`select * from request_id`)).not.toContain("Zebra");
  expect(await create("x", "R-1")).toMatch(/cannot tell whether this is the same/);
  const [claim] = await sql`select row_to_json(c)::text as whole from action_claim c`;
  expect(claim?.whole).not.toContain("Zebra");
  expect(await create("anything", "R-2")).toMatch(/never learned/); // nobody can compare them
  expect(sent).toBe(0);
});
