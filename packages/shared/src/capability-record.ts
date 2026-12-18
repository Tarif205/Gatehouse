/**
 * The capability record: one tool.
 *
 * Blueprint section 11 ("Capability record (one tool)") defines the fields; section 16.4
 * adds `connectionType`. This is the ONLY place the shape is defined, so the tool runtime
 * and any seed or test agree about it.
 *
 * Nothing here is specific to any app or industry. What differs per app is the DATA in a
 * record, never the code that reads it (blueprint section 3.1, the flexibility rule).
 */
import { z } from "zod";

/** How the customer's identity reaches the developer's app. Per app (open item B1). */
export const identityMechanismSchema = z.object({
  /** Slice 1 supports a header; other mechanisms are added per app without runtime changes. */
  type: z.literal("header"),
  name: z.string().min(1),
});
export type IdentityMechanism = z.infer<typeof identityMechanismSchema>;

/**
 * How the app is reached. `http` is version 1 (blueprint section 14, API-first).
 * `adapter` is Phase 2 (blueprint section 16) and is NOT implemented.
 * A record stored without the field is read as `http`, so existing records stay valid.
 */
export const connectionTypeSchema = z.enum(["http", "adapter"]).default("http");
export type ConnectionType = z.infer<typeof connectionTypeSchema>;

export const capabilityRecordSchema = z.object({
  id: z.string(),
  projectSlug: z.string(),
  versionId: z.string(),

  /** The tool as the assistant sees it. */
  toolName: z.string().min(1),
  description: z.string().min(1),
  /** JSON Schema, copied from the app's OpenAPI description. */
  inputSchema: z.record(z.string(), z.unknown()),

  /** The app operation this tool performs. */
  connectionType: connectionTypeSchema,
  apiMethod: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
  apiPath: z.string().startsWith("/"),

  /** Identity comes from the pass and is passed on this way. Never a tool input. */
  identityMechanism: identityMechanismSchema,

  /** Risk handling (blueprint section 3.1). */
  effect: z.string(),
  needsConfirmation: z.boolean(),
  safeToRepeat: z.boolean(),

  status: z.enum(["draft", "approved"]),
});
export type CapabilityRecord = z.infer<typeof capabilityRecordSchema>;

/**
 * Field names a tool's inputs may never contain. Identity is never a tool input
 * (CLAUDE.md, "Rules that must never be broken"); it comes only from the pass.
 */
export const FORBIDDEN_INPUT_FIELDS = [
  "customer_id",
  "customerId",
  "user_id",
  "userId",
  "owner",
  "subject",
  "sub",
  "on_behalf_of",
  "onBehalfOf",
] as const;

/** The five checks, in the order blueprint section 12 fixes them. */
export const CHECK_ORDER = [
  "pass_valid",
  "tool_live",
  "customer_allowed",
  "inputs_correct",
  "confirmation",
] as const;
export type CheckName = (typeof CHECK_ORDER)[number];

export type CheckOutcome = { check: CheckName; passed: boolean; reason?: string };
