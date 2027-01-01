/**
 * The records slice 1 needs, from blueprint section 11.
 * Five of the eleven kinds; the rest arrive with the slices that need them.
 * Every table carries its project, so one developer's data never mixes with another's
 * (blueprint section 12, "Keeping developers' projects apart").
 */
import type { InputPlaces } from "@packages/shared";
import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** One connected app. The MCP link is the main address + this slug. */
export const projects = pgTable("project", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  /** Where the app's API lives. */
  apiBaseUrl: text("api_base_url").notNull(),
  /** The NAME of the vault secret, never the secret itself (blueprint section 11). */
  appKeySecretName: text("app_key_secret_name").notNull(),
  /** Whom a customer asks for access: an email address or a link. Missing on older projects. */
  ownerContact: text("owner_contact"),
  /** How long data is kept (retention.ts). The database refuses anything above the default. */
  answerRetentionHours: integer("answer_retention_hours").notNull().default(24),
  recordRetentionDays: integer("record_retention_days").notNull().default(365),
});

/** A set of approved records: draft, live or old. Exactly one live per project. */
export const versions = pgTable(
  "version",
  {
    id: text("id").primaryKey(),
    projectSlug: text("project_slug")
      .notNull()
      .references(() => projects.slug),
    number: integer("number").notNull(),
    status: text("status", { enum: ["draft", "live", "old"] }).notNull(),
    publishedAt: timestamp("published_at"),
    publishedBy: text("published_by"),
    /** The version this version's access was copied forward from (blueprint 8.8). */
    accessCopiedFrom: text("access_copied_from"),
    /** False after any review decision: the comparison with the live version must be made again. */
    accessPrepared: boolean("access_prepared").notNull().default(false),
  },
  (t) => [index("version_project_status_idx").on(t.projectSlug, t.status)],
);

/** One tool. What differs per app is this DATA, never the runtime's code. */
export const capabilityRecords = pgTable(
  "capability_record",
  {
    id: text("id").primaryKey(),
    projectSlug: text("project_slug")
      .notNull()
      .references(() => projects.slug),
    versionId: text("version_id")
      .notNull()
      .references(() => versions.id),
    toolName: text("tool_name").notNull(),
    description: text("description").notNull(),
    inputSchema: jsonb("input_schema").notNull(),
    /** Phase 2 (blueprint 16.4). Default http keeps every existing record valid. */
    connectionType: text("connection_type", { enum: ["http", "adapter"] })
      .notNull()
      .default("http"),
    apiMethod: text("api_method", { enum: ["GET", "POST", "PATCH", "PUT", "DELETE"] }).notNull(),
    apiPath: text("api_path").notNull(),
    /**
     * For an address with a part to fill in: the app's other addresses it must never become.
     * Null: it was not worked out, so the tool cannot be used.
     */
    otherAddresses: jsonb("other_addresses").$type<string[]>(),
    /** Where inputs are sent that the app does not look for in the usual place. Null: there are none. */
    inputPlaces: jsonb("input_places").$type<InputPlaces>(),
    /** The part of the address that a developer lets the customer's pass fill in. Null: none. */
    customerInAddress: text("customer_in_address"),
    identityMechanism: jsonb("identity_mechanism").notNull(),
    effect: text("effect").notNull(),
    needsConfirmation: boolean("needs_confirmation").notNull().default(false),
    safeToRepeat: boolean("safe_to_repeat").notNull().default(false),
    /** Slice 4 (F1 layer 2): how long identical calls count as a likely repeat. */
    repeatWindowSeconds: integer("repeat_window_seconds").notNull().default(60),
    /** Slice 4 (F1 layer 3): whether the app dedupes on the request ID we send. */
    appHonoursRequestId: boolean("app_honours_request_id").notNull().default(false),
    /** How long the app documents that it remembers an Idempotency-Key. Null: not stated. */
    idempotencyWindowSeconds: integer("idempotency_window_seconds"),
    /** The app documents that a 503 means nothing was processed. */
    unavailableMeansNotProcessed: boolean("unavailable_means_not_processed").notNull().default(false),
    status: text("status", { enum: ["draft", "approved"] }).notNull(),
    /** Slice 5: whether the developer must still confirm this tool's access (8.8). */
    accessReview: text("access_review", { enum: ["not_required", "pending", "confirmed"] })
      .notNull()
      .default("not_required"),
  },
  (t) => [uniqueIndex("capability_version_tool_idx").on(t.versionId, t.toolName)],
);

/** Who may use a tool. Read FRESH on every request (blueprint F3). */
export const accessSettings = pgTable(
  "access_setting",
  {
    id: text("id").primaryKey(),
    versionId: text("version_id")
      .notNull()
      .references(() => versions.id),
    customerId: text("customer_id").notNull(),
    toolName: text("tool_name").notNull(),
    allowed: boolean("allowed").notNull(),
  },
  (t) => [uniqueIndex("access_unique_idx").on(t.versionId, t.customerId, t.toolName)],
);

/** Who did what, when, and the result of each of the five checks. */
/**
 * Every change to an access setting, kept for ever. The setting says what is true NOW;
 * this says who changed it, when, from what, and why - the question "who removed Alice's
 * access?" has no answer without it (slice 3).
 */
export const accessChanges = pgTable(
  "access_change",
  {
    id: text("id").primaryKey(),
    versionId: text("version_id")
      .notNull()
      .references(() => versions.id),
    customerId: text("customer_id").notNull(),
    toolName: text("tool_name").notNull(),
    allowed: boolean("allowed").notNull(),
    /** What it was before. Null means there was no setting at all. */
    previous: boolean("previous"),
    changedBy: text("changed_by").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("access_change_version_idx").on(t.versionId, t.customerId)],
);

export const actionRecords = pgTable("action_record", {
  id: text("id").primaryKey(),
  projectSlug: text("project_slug").notNull(),
  customerId: text("customer_id"),
  toolName: text("tool_name").notNull(),
  versionId: text("version_id"),
  checks: jsonb("checks").notNull(),
  outcome: text("outcome", {
    enum: ["success", "refused", "app_error", "unavailable", "repeat", "outcome_unknown"],
  }).notNull(),
  detail: text("detail"),
  appCalled: boolean("app_called").notNull(),
  /** Slice 4: the request ID this attempt carried, and what was answered. */
  requestId: text("request_id"),
  /** A keyed hash, never the inputs. The ID says which key made it (record-protection.ts). */
  inputsFingerprint: text("inputs_fingerprint"),
  inputsFingerprintKeyId: text("inputs_fingerprint_key_id"),
  /** The tool's "safe to repeat" as it was at the time of this attempt. */
  safeToRepeat: boolean("safe_to_repeat").notNull().default(true),
  /** The app's answer, ENCRYPTED. The ID says which key opens it. */
  result: jsonb("result"),
  resultKeyId: text("result_key_id"),
  /** When the answer was saved. Still set once the answer is deleted, to say there was one. */
  resultSavedAt: timestamp("result_saved_at"),
  /** Which action this attempt was about (`actionClaims`). */
  claimId: text("claim_id"),
  /** Which send of that action this records. Null when nothing was sent. Unique per action. */
  sendNumber: integer("send_number"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

/**
 * One ACTION, claimed before the app is called (blueprint 13.1). See repeat-guard.ts.
 *
 *   in_progress       sent, or about to be
 *   unknown           sent, and we never learned what happened. Never expires.
 *   done              the app said yes
 *   failed            the app said no, so nothing happened
 *   released          it never left us, so nothing happened
 *   already_happened  a person checked the app and said it had
 *   run_again         a person chose to run it again; `replacedBy` is that action
 */
export const actionClaims = pgTable("action_claim", {
  id: text("id").primaryKey(),
  projectSlug: text("project_slug").notNull(),
  customerId: text("customer_id").notNull(),
  toolName: text("tool_name").notNull(),
  versionId: text("version_id"),
  /** The five checks as they passed, so a crashed attempt can still be recorded properly. */
  checks: jsonb("checks").notNull(),
  requestId: text("request_id").notNull(),
  inputsFingerprint: text("inputs_fingerprint").notNull(),
  inputsFingerprintKeyId: text("inputs_fingerprint_key_id").notNull(),
  /** Ours, one per action, and the same on every re-send of it. Never the client's own ID. */
  idempotencyKey: text("idempotency_key").notNull(),
  status: text("status", {
    enum: ["in_progress", "unknown", "done", "failed", "released", "already_happened", "run_again"],
  }).notNull(),
  /** Goes up on each re-send, so an answer to an older send cannot settle a newer one. */
  attempt: integer("attempt").notNull().default(1),
  firstSentAt: timestamp("first_sent_at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  /** After this, "in progress" means whoever was sending it has gone. */
  deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
  settledBy: text("settled_by", { enum: ["app", "customer"] }),
  /** The action record that holds the app's encrypted answer. */
  answerRecordId: text("answer_record_id"),
  replacedBy: text("replaced_by"),
});

/** What each request ID a client sent was first used for. See request-id.ts. */
export const requestIds = pgTable(
  "request_id",
  {
    projectSlug: text("project_slug").notNull(),
    customerId: text("customer_id").notNull(),
    requestId: text("request_id").notNull(),
    toolName: text("tool_name").notNull(),
    inputsFingerprint: text("inputs_fingerprint").notNull(),
    inputsFingerprintKeyId: text("inputs_fingerprint_key_id").notNull(),
    firstUsedAt: timestamp("first_used_at", { withTimezone: true }).notNull().defaultNow(),
    /** The action this ID was about. Set when the action record that said so is deleted. */
    claimId: text("claim_id"),
  },
  (t) => [primaryKey({ columns: [t.projectSlug, t.customerId, t.requestId] })],
);

/**
 * Confirmations that have already been spent (slice 6).
 *
 * The confirmation itself is HMAC-sealed and carries an expiry, so it cannot be forged or
 * used late. Neither property stops the SAME confirmation being presented twice, which is
 * what this table is for: the nonce is inserted the first time it is accepted, and the
 * primary key refuses it afterwards.
 */
export const confirmationsUsed = pgTable("confirmation_used", {
  nonce: text("nonce").primaryKey(),
  projectSlug: text("project_slug").notNull(),
  customerId: text("customer_id").notNull(),
  toolName: text("tool_name").notNull(),
  usedAt: timestamp("used_at").notNull().defaultNow(),
});
