/**
 * Slice 1's one hand-written capability record.
 *
 * A legitimate scope cut, NOT a mock: the runtime reads this row from PostgreSQL exactly
 * as it will read a record the discovery agent proposed and Sara approved (slices 5 and 7).
 * What is skipped is who WROTE the row, not how it is read.
 *
 * Everything app-specific about HelpDesk lives here, in data - never in the runtime.
 */
import { pathToFileURL } from "node:url";
import postgres from "postgres";

export const HELPDESK_SEED = {
  project: {
    slug: "helpdesk",
    name: "HelpDesk",
    /** Read at call time, never at import time - see seed() below. */
    appKeySecretName: "APP_KEY_HELPDESK",
  },
  version: { id: "ver_helpdesk_1", number: 1, status: "live" as const },
  record: {
    id: "cap_helpdesk_create_ticket",
    toolName: "create_ticket",
    description: "Create a support ticket in HelpDesk on your own behalf.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 200, description: "Short summary" },
        description: { type: "string", maxLength: 5000, description: "What happened" },
      },
      required: ["title"],
      additionalProperties: false,
    },
    connectionType: "http" as const,
    apiMethod: "POST" as const,
    apiPath: "/tickets",
    identityMechanism: { type: "header" as const, name: "X-Customer-Id" },
    effect: "Creates a support ticket owned by the signed-in customer.",
    needsConfirmation: false,
    safeToRepeat: false,
    status: "approved" as const,
  },
  /** Alice may create tickets. Bob is deliberately NOT allowed (acceptance criterion 2). */
  access: [
    { id: "acc_alice_create", customerId: "alice", toolName: "create_ticket", allowed: true },
    { id: "acc_bob_create", customerId: "bob", toolName: "create_ticket", allowed: false },
  ],
};

export async function seed(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { max: 1 });
  const s = HELPDESK_SEED;
  // Resolved here, not at module load: a module-level process.env read made the seed
  // depend on import order and silently pinned the wrong port once already.
  const apiBaseUrl = process.env.HELPDESK_BASE_URL ?? "http://localhost:4001";
  await sql`DELETE FROM action_record WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM access_setting WHERE version_id = ${s.version.id}`;
  await sql`DELETE FROM capability_record WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM version WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM project WHERE slug = ${s.project.slug}`;

  await sql`INSERT INTO project ${sql({
    slug: s.project.slug,
    name: s.project.name,
    api_base_url: apiBaseUrl,
    app_key_secret_name: s.project.appKeySecretName,
  })}`;
  await sql`INSERT INTO version ${sql({
    id: s.version.id,
    project_slug: s.project.slug,
    number: s.version.number,
    status: s.version.status,
    published_at: new Date(),
  })}`;
  await sql`INSERT INTO capability_record ${sql({
    id: s.record.id,
    project_slug: s.project.slug,
    version_id: s.version.id,
    tool_name: s.record.toolName,
    description: s.record.description,
    input_schema: s.record.inputSchema as never,
    connection_type: s.record.connectionType,
    api_method: s.record.apiMethod,
    api_path: s.record.apiPath,
    identity_mechanism: s.record.identityMechanism as never,
    effect: s.record.effect,
    needs_confirmation: s.record.needsConfirmation,
    safe_to_repeat: s.record.safeToRepeat,
    status: s.record.status,
  })}`;
  for (const a of s.access) {
    await sql`INSERT INTO access_setting ${sql({
      id: a.id,
      version_id: s.version.id,
      customer_id: a.customerId,
      tool_name: a.toolName,
      allowed: a.allowed,
    })}`;
  }
  await sql.end();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seed().then(() => console.log("[db] HelpDesk seeded: 1 project, 1 live version, 1 tool, 2 access rows"));
}
