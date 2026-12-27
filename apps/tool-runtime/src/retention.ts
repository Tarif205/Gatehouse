/**
 * Deletes what we no longer need to keep (blueprint section 11, "Rules for stored data").
 *
 *   the app's saved answer   24 hours after it was saved
 *   the action record        365 days after it was made
 *
 *   what prevents a repeat   365 days after the action was SETTLED, and never while it is open
 *
 * A project may choose shorter times for the first two and never longer ones; the database itself
 * refuses those. The third is the same for everyone.
 *
 * What prevents a repeat is the claim, and the row saying what a request ID was used for. They
 * outlive the action record, because an action whose record has gone was still done. Some request
 * IDs are tied to their action only by an action record - one that waited, or was told "already
 * done" - so that tie is moved to the request ID's own row in the statement that deletes the record.
 */
import { sql } from "drizzle-orm";
import { positive } from "./app-caller.js";
import type { Db } from "./db/client.js";
import { projects } from "./db/schema.js";
import { errorCode, startRepeating } from "./repeating.js";

/** Small enough that no single statement holds many rows for long. */
const BATCH = 500;

/** How long what prevents a repeat is kept after its action is settled. Not a project's choice. */
const KEEP_SETTLED = sql.raw("interval '365 days'");

/** Repeats a batch until it comes back less than full. */
async function untilDone(batch: () => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    const done = await batch();
    total += done;
    if (done < BATCH) return total;
  }
}

/** The record stays, and `result_saved_at` stays with it, to say that there was an answer. */
async function deleteAnswers(db: Db, slug: string): Promise<number> {
  const rows = await db.execute(sql`
    UPDATE action_record SET result = NULL, result_key_id = NULL,
      result_saved_at = coalesce(result_saved_at, created_at)
    WHERE id IN (
      SELECT id FROM action_record
      WHERE project_slug = ${slug} AND result IS NOT NULL
        AND coalesce(result_saved_at, created_at) <= localtimestamp
          - make_interval(hours => (SELECT answer_retention_hours FROM project WHERE slug = ${slug}))
      LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  return rows.length;
}

async function deleteRecords(db: Db, slug: string): Promise<number> {
  return await db.transaction(async (tx) => {
    // One runtime at a time, oldest records first, so the newest tie for an ID is the one kept.
    const name = JSON.stringify(["gatehouse.retention", slug]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
    const rows = await tx.execute(sql`
      WITH expired AS (
        SELECT id, customer_id, tool_name, request_id, claim_id, created_at FROM action_record
        WHERE project_slug = ${slug} AND created_at <= localtimestamp
          - make_interval(days => (SELECT record_retention_days FROM project WHERE slug = ${slug}))
        ORDER BY created_at LIMIT ${BATCH} FOR UPDATE
      ), kept AS (
        UPDATE request_id r SET claim_id = e.claim_id
        FROM (
          SELECT DISTINCT ON (customer_id, tool_name, request_id) * FROM expired
          WHERE claim_id IS NOT NULL AND request_id IS NOT NULL
          ORDER BY customer_id, tool_name, request_id, created_at DESC
        ) e
        WHERE r.project_slug = ${slug} AND r.customer_id = e.customer_id
          AND r.tool_name = e.tool_name AND r.request_id = e.request_id
      )
      DELETE FROM action_record WHERE id IN (SELECT id FROM expired) RETURNING id`);
    return rows.length;
  });
}

/** An open claim has no settled time and is never old enough, however long nobody knows. */
async function deleteClaims(db: Db, slug: string): Promise<number> {
  const rows = await db.execute(sql`
    DELETE FROM action_claim WHERE id IN (
      SELECT c.id FROM action_claim c
      WHERE c.project_slug = ${slug} AND c.status NOT IN ('in_progress', 'unknown')
        AND c.settled_at <= now() - ${KEEP_SETTLED}
        -- "Run it again" leads to the action that replaced this one, which may be much newer.
        AND NOT EXISTS (SELECT 1 FROM action_claim next WHERE next.id = c.replaced_by)
      LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  return rows.length;
}

/**
 * A request ID goes once no action it could mean is left. Sooner, and it would be free for a
 * different request, which would then be given the old action's "already done".
 */
async function deleteRequestIds(db: Db, slug: string): Promise<number> {
  const rows = await db.execute(sql`
    DELETE FROM request_id WHERE (project_slug, customer_id, request_id) IN (
      SELECT r.project_slug, r.customer_id, r.request_id FROM request_id r
      WHERE r.project_slug = ${slug} AND r.first_used_at <= now() - ${KEEP_SETTLED}
        AND NOT EXISTS (SELECT 1 FROM action_claim c WHERE c.id = r.claim_id)
        AND NOT EXISTS (
          SELECT 1 FROM action_claim c
          WHERE c.project_slug = r.project_slug AND c.customer_id = r.customer_id
            AND c.request_id = r.request_id)
        AND NOT EXISTS (
          SELECT 1 FROM action_record a JOIN action_claim c ON c.id = a.claim_id
          WHERE a.project_slug = r.project_slug AND a.customer_id = r.customer_id
            AND a.request_id = r.request_id)
      LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
    RETURNING request_id`);
  return rows.length;
}

/** One project that cannot be cleaned is reported and passed over, and tried again next time. */
export async function deleteExpired(
  db: Db,
  onFailure: (projectSlug: string, err: unknown) => void,
): Promise<{ answers: number; records: number; claims: number; requestIds: number }> {
  const deleted = { answers: 0, records: 0, claims: 0, requestIds: 0 };
  for (const { slug } of await db.select({ slug: projects.slug }).from(projects)) {
    try {
      deleted.answers += await untilDone(() => deleteAnswers(db, slug));
      deleted.records += await untilDone(() => deleteRecords(db, slug));
      deleted.claims += await untilDone(() => deleteClaims(db, slug));
      deleted.requestIds += await untilDone(() => deleteRequestIds(db, slug));
    } catch (err) {
      onFailure(slug, err);
    }
  }
  return deleted;
}

export function startRetention(
  db: Db,
  everyMs = positive(process.env.RETENTION_CHECK_MS, 300_000),
): { stop: () => void } {
  return startRepeating("retention", everyMs, async () => {
    const { answers, records, claims, requestIds } = await deleteExpired(db, (slug, err) =>
      console.error(`[tool-runtime] could not delete expired data of ${slug}: ${errorCode(err)}`),
    );
    if (answers + records + claims + requestIds > 0) {
      console.log(
        `[tool-runtime] deleted ${answers} saved answer(s), ${records} action record(s), ` +
          `${claims} settled claim(s) and ${requestIds} request ID(s)`,
      );
    }
  });
}
