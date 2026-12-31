/**
 * Publishing a version, rolling one back, and deciding what happens to access.
 *
 * Blueprint 8.2 (round 9) settled what publishing IS: nothing is generated and nothing is
 * deployed. A draft is marked live and the tool runtime serves it from the same link.
 * Blueprint 8.8 settled the part that was open until 19 Dec - what happens to the access
 * the developer already set on the version being replaced.
 *
 * The rule, and the reason for it:
 *
 *   unchanged tool  -> copy its access forward
 *   changed tool    -> NO access, flagged, until the developer confirms. Who was denied stays denied
 *   new tool        -> no access. Who was denied before a rollback took it away stays denied
 *   removed tool    -> its access ends with its version
 *
 * A tool can keep its name while its operation changes from "read one ticket" to "delete
 * one ticket". Copying by name alone would hand every existing customer a permission
 * nobody granted them. So the comparison is of the operation and the risk, never the name.
 * The safe direction is losing access, never gaining it.
 *
 * Nothing here knows what any tool does. It compares fields.
 */
import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { copyRule, lockAccess } from "./access-choices.js";
import { accessRelevantChange, type ComparedTool } from "./comparing.js";
import type { Sql } from "./db.js";
import { whyNotServable } from "./reviewing.js";

export type ToolReview = {
  toolName: string;
  comparison: "unchanged" | "changed" | "new";
  accessReview: "not_required" | "pending" | "confirmed";
  /** Who may use it in the DRAFT, as it stands - pre-filled for an unchanged tool. */
  access: { customerId: string; allowed: boolean }[];
  /** Customers who stay denied although the tool changed. They must not get in with a wider choice later. */
  stillDenied?: string[];
};

const COMPARED_COLUMNS = `tool_name, api_method, api_path, effect, needs_confirmation,
  safe_to_repeat, connection_type`;

type Tx = TransactionSql<{ utc: Date }>;

async function versionById(sql: Sql | Tx, projectSlug: string, versionId: string) {
  const rows = await sql<{ id: string; number: number; status: string }[]>`
    select id, number, status from version
    where id = ${versionId} and project_slug = ${projectSlug} limit 1`;
  return rows[0];
}

async function liveVersion(sql: Sql | Tx, projectSlug: string) {
  const rows = await sql<{ id: string; number: number }[]>`
    select id, number from version
    where project_slug = ${projectSlug} and status = 'live' limit 1`;
  return rows[0];
}

/**
 * Works out what publishing this draft would do to access, and writes the pre-filled
 * copies so the developer can see and change them BEFORE publishing (blueprint 8.8).
 *
 * Safe to run more than once: it recomputes from the records each time.
 */
export async function prepareAccess(
  sql: Sql,
  projectSlug: string,
  draftVersionId: string,
  preparedBy: string,
): Promise<Prepared> {
  return await sql.begin((tx) => prepareIn(tx, projectSlug, draftVersionId, preparedBy));
}
type Prepared = { ok: true; copiedFrom: string | null; tools: ToolReview[] } | { ok: false; reason: string };

/** The same inside a larger change (publish-ticked.ts). */
export async function prepareIn(
  tx: Tx,
  projectSlug: string,
  draftVersionId: string,
  preparedBy: string,
): Promise<Prepared> {
  await lockAccess(tx, projectSlug);
  const draft = await versionById(tx, projectSlug, draftVersionId);
  if (!draft) return { ok: false, reason: "no such version for this app" };
  if (draft.status !== "draft") return { ok: false, reason: "that version is not a draft" };

  const previous = await liveVersion(tx, projectSlug);

  // Locked and read again: a decision about one of its tools must not land in between.
  const [still] = await tx`select status from version where id = ${draftVersionId} for update`;
  if (still?.status !== "draft") return { ok: false as const, reason: "that version is not a draft" };
  const draftTools = await tx<ComparedTool[]>`
      select ${tx.unsafe(COMPARED_COLUMNS)} from capability_record
      where version_id = ${draftVersionId} and status = 'approved'`;
  const previousTools = previous
    ? await tx<ComparedTool[]>`
          select ${tx.unsafe(COMPARED_COLUMNS)} from capability_record
          where version_id = ${previous.id} and status = 'approved'`
    : [];
  const before = new Map(previousTools.map((t) => [t.tool_name, t]));

  // Start from nothing. Everything that ends up granted is granted by this function on
  // purpose, so a bug here removes access rather than inventing it.
  await tx`delete from access_change where version_id = ${draftVersionId}`;
  await tx`delete from access_setting where version_id = ${draftVersionId}`;
  await tx`delete from access_rule where version_id = ${draftVersionId}`;
  await tx`delete from access_rule_change where version_id = ${draftVersionId}`;

  const tools: ToolReview[] = [];
  for (const tool of draftTools) {
    const old = before.get(tool.tool_name);
    const comparison: ToolReview["comparison"] = !old
      ? "new"
      : accessRelevantChange(old, tool)
        ? "changed"
        : "unchanged";

    let access: ToolReview["access"] = [];
    let stillDenied: string[] | undefined;
    if (previous) {
      const unchanged = comparison === "unchanged";
      const carried = await tx<{ customer_id: string; allowed: boolean }[]>`
          select customer_id, allowed from access_setting
          where version_id = ${previous.id} and tool_name = ${tool.tool_name}
            and (${unchanged} or not allowed)`;
      for (const row of carried) {
        await tx`
            insert into access_setting (id, version_id, customer_id, tool_name, allowed)
            values (${randomUUID()}, ${draftVersionId}, ${row.customer_id}, ${tool.tool_name},
                    ${row.allowed})`;
        // Written down like any other change: "who gave this customer access?" must never
        // answer "nobody knows, it was carried over".
        await tx`
            insert into access_change
              (id, version_id, customer_id, tool_name, allowed, previous, changed_by, reason)
            values (${randomUUID()}, ${draftVersionId}, ${row.customer_id}, ${tool.tool_name},
                    ${row.allowed}, null, ${preparedBy}, ${`copied from v${previous.number}`})`;
      }
      if (unchanged) {
        access = carried.map((r) => ({ customerId: r.customer_id, allowed: r.allowed }));
        await copyRule(tx, previous, draftVersionId, tool.tool_name, preparedBy);
      } else if (carried.length > 0) stillDenied = carried.map((r) => r.customer_id);
    }

    // A changed tool blocks publishing until the developer says it is right.
    const accessReview = comparison === "changed" ? "pending" : "not_required";
    await tx`
        update capability_record set access_review = ${accessReview}
        where version_id = ${draftVersionId} and tool_name = ${tool.tool_name}`;

    tools.push({
      toolName: tool.tool_name,
      comparison,
      accessReview,
      access,
      ...(stillDenied && { stillDenied }),
    });
  }

  await tx`
      update version set access_copied_from = ${previous?.id ?? null}, access_prepared = true
      where id = ${draftVersionId}`;

  return { ok: true as const, copiedFrom: previous?.id ?? null, tools };
}

/** What review shows: each tool, how it compares, and the access as it currently stands. */
export async function reviewVersion(
  sql: Sql,
  projectSlug: string,
  versionId: string,
): Promise<ToolReview[] | undefined> {
  const version = await versionById(sql, projectSlug, versionId);
  if (!version) return undefined;
  const tools = await sql<{ tool_name: string; access_review: ToolReview["accessReview"] }[]>`
    select tool_name, access_review from capability_record
    where version_id = ${versionId} and status = 'approved' order by tool_name`;
  const access = await sql<{ customer_id: string; tool_name: string; allowed: boolean }[]>`
    select customer_id, tool_name, allowed from access_setting where version_id = ${versionId}`;

  return tools.map((t) => ({
    toolName: t.tool_name,
    // Review reports the stored flag; `prepareAccess` is what decides it.
    comparison: t.access_review === "not_required" ? "unchanged" : "changed",
    accessReview: t.access_review,
    access: access
      .filter((a) => a.tool_name === t.tool_name)
      .map((a) => ({ customerId: a.customer_id, allowed: a.allowed })),
  }));
}

export const confirmToolSchema = z.object({
  toolName: z.string().min(1),
  changedBy: z.string().min(1),
});

/** The developer saying "yes, I have looked at this changed tool's access". */
export async function confirmTool(
  sql: Sql,
  projectSlug: string,
  versionId: string,
  toolName: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const version = await versionById(sql, projectSlug, versionId);
  if (!version) return { ok: false, reason: "no such version for this app" };
  const updated = await sql`
    update capability_record set access_review = 'confirmed'
    where version_id = ${versionId} and tool_name = ${toolName} and access_review = 'pending'
    returning tool_name`;
  if (updated.length === 0) return { ok: false, reason: "that tool is not awaiting confirmation" };
  return { ok: true };
}

/**
 * Draft -> live, in ONE change.
 *
 * The previous live version becomes old and the draft becomes live inside a single
 * transaction, and a unique index allows only one live version per project - so there is
 * no instant at which customers see two versions, or none.
 */
export async function publish(
  sql: Sql,
  projectSlug: string,
  versionId: string,
  publishedBy: string,
): Promise<Published> {
  return await sql.begin((tx) => publishIn(tx, projectSlug, versionId, publishedBy));
}
type Published = { ok: true; previousVersionId: string | null } | { ok: false; reason: string };

/** The same inside a larger change, which has to undo everything when this refuses. */
export async function publishIn(
  tx: Tx,
  projectSlug: string,
  versionId: string,
  publishedBy: string,
): Promise<Published> {
  await lockAccess(tx, projectSlug);
  const draft = await versionById(tx, projectSlug, versionId);
  if (!draft) return { ok: false, reason: "no such version for this app" };
  if (draft.status !== "draft") return { ok: false, reason: "that version is not a draft" };

  const [still] = await tx<{ status: string; access_prepared: boolean; access_copied_from: string | null }[]>`
      select status, access_prepared, access_copied_from from version where id = ${versionId} for update`;
  if (still?.status !== "draft") return { ok: false as const, reason: "that version is not a draft" };

  const current = await tx<{ id: string }[]>`
      select id from version
      where project_slug = ${projectSlug} and status = 'live' for update`;
  // The comparison is only worth something if it was made with these tools and with the
  // version that is live now.
  if (!still.access_prepared || still.access_copied_from !== (current[0]?.id ?? null)) {
    return {
      ok: false as const,
      reason: "prepare access first: it has not been compared with the live version",
    };
  }
  const pending = await tx<{ tool_name: string }[]>`
      select tool_name from capability_record
      where version_id = ${versionId} and access_review = 'pending'`;
  if (pending.length > 0) {
    return {
      ok: false as const,
      reason: `these tools changed and their access is not confirmed yet: ${pending
        .map((t) => t.tool_name)
        .join(", ")}`,
    };
  }
  // Chosen once for the app. Written into the tools here, so a later choice never changes what is live.
  const [project] = await tx`select identity_mechanism from project where slug = ${projectSlug} for share`;
  if (!project?.identity_mechanism) {
    return {
      ok: false as const,
      reason: "choose first how your app learns who the customer is, under Project settings",
    };
  }
  await tx`
      update capability_record r set identity_mechanism = p.identity_mechanism from project p
      where p.slug = ${projectSlug} and r.version_id = ${versionId} and r.status = 'approved'`;
  const problems = await whyNotServable(tx, versionId);
  if (problems.length > 0) {
    return { ok: false as const, reason: `cannot publish: ${problems.join("; ")}` };
  }
  if (current[0]) {
    await tx`update version set status = 'old' where id = ${current[0].id}`;
  }
  await tx`
      update version set status = 'live', published_at = now(), published_by = ${publishedBy}
      where id = ${versionId}`;
  return { ok: true as const, previousVersionId: current[0]?.id ?? null };
}

/**
 * Back to the version that was live before this one.
 *
 * Access belongs to a version, so that version's own settings come back with it, as they
 * were. One thing is kept from now: a customer who is denied stays denied (owner, 31 Dec).
 * That holds for a tool the earlier version does not have, too: the row waits there, and
 * prepareIn carries it when the tool comes back.
 */
export async function rollback(
  sql: Sql,
  projectSlug: string,
  by: string,
): Promise<{ ok: true; nowLive: string; wasLive: string } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug);
    const current = await tx<{ id: string; number: number }[]>`
      select id, number from version
      where project_slug = ${projectSlug} and status = 'live' for update`;
    if (!current[0]) return { ok: false as const, reason: "that app has no live version" };

    const previous = await tx<{ id: string }[]>`
      select id from version
      where project_slug = ${projectSlug} and status = 'old' and number < ${current[0].number}
      order by number desc limit 1`;
    if (!previous[0]) return { ok: false as const, reason: "there is no earlier version to go back to" };

    const denied = await tx<{ customer_id: string; tool_name: string; previous: boolean | null }[]>`
      select a.customer_id, a.tool_name, b.allowed as previous
      from access_setting a left join access_setting b on b.version_id = ${previous[0].id}
        and b.customer_id = a.customer_id and b.tool_name = a.tool_name
      where a.version_id = ${current[0].id} and not a.allowed and b.allowed is distinct from false`;
    for (const d of denied) {
      await tx`
        insert into access_setting (id, version_id, customer_id, tool_name, allowed)
        values (${randomUUID()}, ${previous[0].id}, ${d.customer_id}, ${d.tool_name}, false)
        on conflict (version_id, customer_id, tool_name) do update set allowed = false`;
      await tx`
        insert into access_change
          (id, version_id, customer_id, tool_name, allowed, previous, changed_by, reason)
        values (${randomUUID()}, ${previous[0].id}, ${d.customer_id}, ${d.tool_name}, false,
                ${d.previous}, ${by}, ${`still denied, from v${current[0].number}`})`;
    }

    // The order matters: the one-live-version index would reject the other way round.
    await tx`update version set status = 'old' where id = ${current[0].id}`;
    await tx`
      update version set status = 'live', published_by = ${by} where id = ${previous[0].id}`;
    return { ok: true as const, nowLive: previous[0].id, wasLive: current[0].id };
  });
}
