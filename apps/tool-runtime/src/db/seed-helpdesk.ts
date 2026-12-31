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
    /** What an analysis reads: the fixture's own folder, at the commit checked out now. */
    sourceRef: "HEAD",
    sourceSubpath: "fixtures/helpdesk",
    sourcePolicy: "Customers may create tickets and see only their own.",
  },
  version: { id: "ver_helpdesk_1", number: 1, status: "live" as const },
  records: [
    {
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
      identityMechanism: {
        // Mode A, the default: a signed, short-lived token HelpDesk verifies against our
        // public key. A header alone would be forgeable by anything on the path.
        type: "signed_token" as const,
        header: "X-Platform-Identity",
        audience: "helpdesk",
        ttlSeconds: 60,
      },
      effect: "Creates a support ticket owned by the signed-in customer.",
      needsConfirmation: false,
      safeToRepeat: false,
      // Creating a ticket twice is a real problem, so repeat protection is on (F1 layer 2).
      repeatWindowSeconds: 60,
      // HelpDesk DOES honour Idempotency-Key, but the platform must not rely on that
      // unless the record says so - this stays false so the safe path is the default one.
      appHonoursRequestId: false,
      status: "approved" as const,
    },
    {
      // Slice 2. Reading is where a mistake leaks another customer's data, so the
      // record names ONE operation and takes no inputs that could widen it.
      id: "cap_helpdesk_list_my_tickets",
      toolName: "list_my_tickets",
      description: "List the support tickets you own in HelpDesk.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      connectionType: "http" as const,
      apiMethod: "GET" as const,
      apiPath: "/tickets",
      identityMechanism: {
        // Mode A, the default: a signed, short-lived token HelpDesk verifies against our
        // public key. A header alone would be forgeable by anything on the path.
        type: "signed_token" as const,
        header: "X-Platform-Identity",
        audience: "helpdesk",
        ttlSeconds: 60,
      },
      effect: "Reads only the signed-in customer's own tickets. Changes nothing.",
      needsConfirmation: false,
      safeToRepeat: true,
      // Reading is harmless to repeat, so no window and nothing to deduplicate.
      repeatWindowSeconds: 0,
      appHonoursRequestId: false,
      status: "approved" as const,
    },
    {
      id: "cap_helpdesk_close_my_ticket",
      toolName: "close_my_ticket",
      description: "Close one of your own HelpDesk tickets. This cannot be undone.",
      inputSchema: {
        type: "object",
        properties: {
          ticketId: { type: "integer", description: "Which of your tickets to close" },
        },
        required: ["ticketId"],
        additionalProperties: false,
      },
      connectionType: "http" as const,
      apiMethod: "POST" as const,
      apiPath: "/tickets/close",
      identityMechanism: {
        type: "signed_token" as const,
        header: "X-Platform-Identity",
        audience: "helpdesk",
        ttlSeconds: 60,
      },
      effect: "Closes one of your HelpDesk tickets. This cannot be undone.",
      // The reason slice 6 exists: a person should see this one before it happens.
      needsConfirmation: true,
      safeToRepeat: false,
      repeatWindowSeconds: 60,
      appHonoursRequestId: false,
      status: "approved" as const,
    },
  ],
  /** Alice may create tickets. Bob is deliberately NOT allowed (acceptance criterion 2). */
  access: [
    { id: "acc_alice_close", customerId: "alice", toolName: "close_my_ticket", allowed: true },
    { id: "acc_bob_close", customerId: "bob", toolName: "close_my_ticket", allowed: false },
    { id: "acc_alice_create", customerId: "alice", toolName: "create_ticket", allowed: true },
    { id: "acc_bob_create", customerId: "bob", toolName: "create_ticket", allowed: false },
    // Both may LIST: that is how we prove each sees only their own, not that one is blocked.
    { id: "acc_alice_list", customerId: "alice", toolName: "list_my_tickets", allowed: true },
    { id: "acc_bob_list", customerId: "bob", toolName: "list_my_tickets", allowed: true },
  ],
};

export async function seed(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { max: 1 });
  const s = HELPDESK_SEED;
  // Resolved here, not at module load: a module-level process.env read made the seed
  // depend on import order and silently pinned the wrong port once already.
  const apiBaseUrl = process.env.HELPDESK_BASE_URL ?? "http://localhost:4001";
  // Clear the whole PROJECT, not just this version: once publishing exists a project can
  // have several versions, and leaving another version's rows behind blocks the delete
  // below with a foreign key error.
  await sql`DELETE FROM action_record WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM request_id WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM action_claim WHERE project_slug = ${s.project.slug}`;
  await sql`
    DELETE FROM access_change
    WHERE version_id IN (SELECT id FROM version WHERE project_slug = ${s.project.slug})`;
  await sql`
    DELETE FROM access_setting
    WHERE version_id IN (SELECT id FROM version WHERE project_slug = ${s.project.slug})`;
  await sql`DELETE FROM capability_record WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM version WHERE project_slug = ${s.project.slug}`;
  // Takes its proposals and findings with it. A job left behind would block the next line.
  await sql`DELETE FROM job WHERE project_slug = ${s.project.slug}`;
  await sql`DELETE FROM project WHERE slug = ${s.project.slug}`;

  await sql`INSERT INTO project ${sql({
    slug: s.project.slug,
    name: s.project.name,
    api_base_url: apiBaseUrl,
    app_key_secret_name: s.project.appKeySecretName,
    owner_contact: "support@example.com",
    source_ref: s.project.sourceRef,
    source_subpath: s.project.sourceSubpath,
    source_policy: s.project.sourcePolicy,
    identity_mechanism: JSON.stringify(s.records[0]?.identityMechanism),
  })}`;
  await sql`INSERT INTO version ${sql({
    id: s.version.id,
    project_slug: s.project.slug,
    number: s.version.number,
    status: s.version.status,
    published_at: new Date(),
  })}`;
  for (const r of s.records) {
    await sql`INSERT INTO capability_record ${sql({
      id: r.id,
      project_slug: s.project.slug,
      version_id: s.version.id,
      tool_name: r.toolName,
      description: r.description,
      input_schema: JSON.stringify(r.inputSchema),
      connection_type: r.connectionType,
      api_method: r.apiMethod,
      api_path: r.apiPath,
      identity_mechanism: JSON.stringify(r.identityMechanism),
      effect: r.effect,
      needs_confirmation: r.needsConfirmation,
      safe_to_repeat: r.safeToRepeat,
      repeat_window_seconds: r.repeatWindowSeconds,
      app_honours_request_id: r.appHonoursRequestId,
      status: r.status,
    })}`;
  }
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
  seed().then(() =>
    console.log(
      `[db] HelpDesk seeded: 1 project, 1 live version, ${HELPDESK_SEED.records.length} tools, ` +
        `${HELPDESK_SEED.access.length} access rows`,
    ),
  );
}
