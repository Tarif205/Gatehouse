/**
 * Turns the LIVE capability records for one app into tools, at request time.
 *
 * No tool definition lives in this image. "Starting the MCP server" is not the same as
 * "tools are live": which tools exist depends on what is live in PostgreSQL (04 section 4).
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { capabilityRecords, projects, versions } from "./db/schema.js";

export type LiveTool = typeof capabilityRecords.$inferSelect;
export type Project = typeof projects.$inferSelect;

export async function loadProject(db: Db, slug: string): Promise<Project | undefined> {
  const rows = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
  return rows[0];
}

/** The live version for this project, if it has one. The link "goes live" when this exists. */
export async function loadLiveVersion(db: Db, slug: string) {
  const rows = await db
    .select()
    .from(versions)
    .where(and(eq(versions.projectSlug, slug), eq(versions.status, "live")))
    .limit(1);
  return rows[0];
}

export async function loadLiveTools(db: Db, slug: string): Promise<LiveTool[]> {
  const version = await loadLiveVersion(db, slug);
  if (!version) return [];
  return await db
    .select()
    .from(capabilityRecords)
    .where(and(eq(capabilityRecords.versionId, version.id), eq(capabilityRecords.status, "approved")));
}

/**
 * Check 3, read FRESH every time: may this customer use this tool RIGHT NOW?
 * Removing access takes effect on the customer's very next request (blueprint F3),
 * so this is never cached. That goes for groups too: they are read here, not from the pass.
 */
export async function isAllowedNow(
  db: Db,
  versionId: string,
  customerId: string,
  toolName: string,
): Promise<boolean> {
  if (!customerId) return false; // "everyone" still means somebody
  const mine = sql`version_id = ${versionId} and tool_name = ${toolName}`;
  // One statement, so all of it is from the same moment.
  const rows = await db.execute<{ named: boolean | null; choice: string | null; in_group: boolean }>(sql`
    select
      (select allowed from access_setting where ${mine} and customer_id = ${customerId}) as named,
      (select choice from access_rule where ${mine}) as choice,
      exists (select 1 from access_rule r
        join version v on v.id = r.version_id
        join access_group g on g.id = any(r.group_ids) and g.project_slug = v.project_slug
        join access_group_member m on m.group_id = g.id
        where r.version_id = ${versionId} and r.tool_name = ${toolName}
          and m.customer_id = ${customerId}) as in_group`);
  const now = rows[0];
  if (!now || now.named === false) return false; // denied wins over every choice
  if (now.choice === "everyone") return true; // the pass was checked before this
  if (now.choice === "groups") return now.in_group;
  // No choice: only named customers, and nobody when there are none. Anything unknown is a no.
  return now.choice === null && now.named === true;
}
