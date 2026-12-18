/**
 * Turns the LIVE capability records for one app into tools, at request time.
 *
 * No tool definition lives in this image. "Starting the MCP server" is not the same as
 * "tools are live": which tools exist depends on what is live in PostgreSQL (04 section 4).
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { accessSettings, capabilityRecords, projects, versions } from "./db/schema.js";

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
 * so this is never cached.
 */
export async function isAllowedNow(
  db: Db,
  versionId: string,
  customerId: string,
  toolName: string,
): Promise<boolean> {
  const rows = await db
    .select()
    .from(accessSettings)
    .where(
      and(
        eq(accessSettings.versionId, versionId),
        eq(accessSettings.customerId, customerId),
        eq(accessSettings.toolName, toolName),
      ),
    )
    .limit(1);
  return rows[0]?.allowed === true; // no row at all means not allowed
}
