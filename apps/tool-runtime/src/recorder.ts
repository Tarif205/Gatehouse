/**
 * Writes the action record: who did what, when, the result of each of the five checks,
 * and the outcome (blueprint section 11, "Action record").
 *
 * Written for EVERY attempt, including refusals - that is what makes the records
 * auditable and what acceptance criterion 7 compares against the app's own data.
 * Inputs are not stored in slice 1; section 11 requires them trimmed of sensitive
 * content, which is its own piece of work.
 */
import { randomUUID } from "node:crypto";
import type { CheckOutcome } from "@packages/shared";
import type { Db } from "./db/client.js";
import { actionRecords } from "./db/schema.js";

export async function saveActionRecord(
  db: Db,
  r: {
    projectSlug: string;
    customerId: string | null;
    toolName: string;
    versionId: string | null;
    checks: CheckOutcome[];
    outcome: ActionOutcome;
    detail?: string;
    appCalled: boolean;
    /** Slice 4: the request ID this attempt carried, and what was answered. */
    requestId?: string | null;
    inputsFingerprint?: string | null;
    safeToRepeat?: boolean;
    result?: unknown;
  },
): Promise<void> {
  await db.insert(actionRecords).values({
    id: randomUUID(),
    ...r,
    detail: r.detail ?? null,
    requestId: r.requestId ?? null,
    inputsFingerprint: r.inputsFingerprint ?? null,
    safeToRepeat: r.safeToRepeat ?? true,
    result: (r.result ?? null) as never,
  });
}

export type ActionOutcome =
  | "success"
  | "refused"
  | "app_error"
  | "unavailable"
  /** This attempt was a repeat, so the saved answer was returned and nothing was done. */
  | "repeat"
  /** The request was sent and we never learned what happened. Never treated as either. */
  | "outcome_unknown";
