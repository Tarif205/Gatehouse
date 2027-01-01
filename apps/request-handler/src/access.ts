/**
 * Setting who may use which tool - the developer's side of check 3.
 *
 * Framework-free on purpose: these are plain functions over Storage, so the HTTP surface
 * (and the NestJS request handler when it is built) is only a thin edge on top.
 *
 * Two rules shape everything here:
 *  - Removing access takes effect on the customer's NEXT request (CLAUDE.md). We only
 *    write the setting; the runtime re-reads it on every call, so nothing needs pushing.
 *  - Every change is written down. The setting says what is true now; the access_change
 *    record says who changed it, from what, and why.
 *
 * Nothing here knows what any tool does. Tool names arrive as data.
 */
import { randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { lockAccess } from "./access-choices.js";
import type { Sql } from "./db.js";

export const accessChangeRequestSchema = z.object({
  customerId: z.string().min(1),
  toolName: z.string().min(1),
  allowed: z.boolean(),
  /** Who is making the change. Recorded, never guessed. */
  changedBy: z.string().min(1),
  reason: z.string().max(500).optional(),
});
export type AccessChangeRequest = z.infer<typeof accessChangeRequestSchema>;

export type AccessChangeResult =
  { ok: true; changed: boolean; previous: boolean | null; versionId: string } | { ok: false; reason: string };

/** The project's live version. Access is set against a version, never a project. */
async function liveVersionId(
  sql: Sql | TransactionSql<{ utc: Date }>,
  projectSlug: string,
): Promise<string | undefined> {
  const rows = await sql<{ id: string }[]>`
    select id from version where project_slug = ${projectSlug} and status = 'live' limit 1`;
  return rows[0]?.id;
}

export async function setAccess(
  sql: Sql,
  projectSlug: string,
  req: AccessChangeRequest,
  /** A draft's id, when the developer is editing pre-filled access before publishing. */
  onVersionId?: string,
): Promise<AccessChangeResult> {
  // One transaction: the setting and the record of the change land together or not at all.
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug);
    const versionId = onVersionId ?? (await liveVersionId(tx, projectSlug));
    if (!versionId) return { ok: false as const, reason: "that app has no live version" };
    // The number of a version is in the address, so it can be one of somebody else's project.
    const [own] = await tx`select 1 from version where id = ${versionId} and project_slug = ${projectSlug}`;
    if (!own) return { ok: false as const, reason: "no such version for this app" };

    // Access may only be set for a tool the live version actually has, so a typo cannot
    // silently create a setting that never matches anything.
    const tool = await tx<{ tool_name: string }[]>`
    select tool_name from capability_record
    where version_id = ${versionId} and tool_name = ${req.toolName} limit 1`;
    if (tool.length === 0) return { ok: false as const, reason: "that version has no such tool" };
    const before = await tx<{ allowed: boolean }[]>`
      select allowed from access_setting
      where version_id = ${versionId} and customer_id = ${req.customerId}
        and tool_name = ${req.toolName}
      for update`;
    const previous = before[0]?.allowed ?? null;

    if (previous === req.allowed) {
      // Nothing to change. Say so rather than write a record that claims a change.
      return { ok: true as const, changed: false, previous, versionId };
    }

    // Beside "groups" and "everyone", one customer can only be denied. Taking that back leaves the
    // customer to the rule again, and an extra "allowed" would say something that does not hold.
    const [rule] = await tx`
      select choice from access_rule where version_id = ${versionId} and tool_name = ${req.toolName}`;
    if (rule && req.allowed) {
      if (previous !== false) {
        return {
          ok: false as const,
          reason: "that tool is not for named customers. Choose who may use it on the Access control page",
        };
      }
      await tx`delete from access_setting where version_id = ${versionId}
        and customer_id = ${req.customerId} and tool_name = ${req.toolName}`;
    } else
      await tx`
      insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      values (${randomUUID()}, ${versionId}, ${req.customerId}, ${req.toolName}, ${req.allowed})
      on conflict (version_id, customer_id, tool_name)
      do update set allowed = excluded.allowed`;

    await tx`
      insert into access_change
        (id, version_id, customer_id, tool_name, allowed, previous, changed_by, reason)
      values (${randomUUID()}, ${versionId}, ${req.customerId}, ${req.toolName},
              ${req.allowed}, ${previous}, ${req.changedBy}, ${req.reason ?? null})`;

    return { ok: true as const, changed: true, previous, versionId };
  });
}

/** What is true now, for the dashboard's access screen. */
export async function listAccess(sql: Sql, projectSlug: string, onVersionId?: string) {
  const versionId = onVersionId ?? (await liveVersionId(sql, projectSlug));
  if (!versionId) return [];
  return await sql`
    select a.customer_id, a.tool_name, a.allowed from access_setting a join version v on v.id = a.version_id
    where a.version_id = ${versionId} and v.project_slug = ${projectSlug} order by a.customer_id, a.tool_name`;
}

/** The history: who changed what, newest first. */
export async function listAccessChanges(sql: Sql, projectSlug: string, customerId?: string) {
  const versionId = await liveVersionId(sql, projectSlug);
  if (!versionId) return [];
  return await sql`
    select customer_id, tool_name, allowed, previous, changed_by, reason, created_at
    from access_change
    where version_id = ${versionId}
      ${customerId ? sql`and customer_id = ${customerId}` : sql``}
    order by created_at desc`;
}
