/**
 * Writes the action record: who did what, when, the result of each of the five checks,
 * and the outcome (blueprint section 11, "Action record").
 *
 * Written for EVERY attempt, including refusals - that is what makes the records
 * auditable and what acceptance criterion 7 compares against the app's own data.
 * Inputs are never stored, only a keyed hash of them, and the app's answer is encrypted
 * here, so no caller can save a readable one by accident (see record-protection.ts).
 */
import { randomUUID } from "node:crypto";
import type { CheckOutcome } from "@packages/shared";
import type { Db } from "./db/client.js";
import { actionRecords } from "./db/schema.js";
import type { RecordProtection } from "./record-protection.js";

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
    /** The app's answer in the clear. It is encrypted below and never stored like this. */
    result?: unknown;
  },
  /** Null only when the keys are missing, and then the call was refused with nothing to save. */
  protection: RecordProtection | null,
): Promise<void> {
  const id = randomUUID();
  const sealed =
    protection && r.result !== null && r.result !== undefined
      ? protection.seal(
          { id, projectSlug: r.projectSlug, customerId: r.customerId, toolName: r.toolName },
          r.result,
        )
      : null;
  await db.insert(actionRecords).values({
    ...r,
    id,
    detail: r.detail ?? null,
    requestId: r.requestId ?? null,
    inputsFingerprint: r.inputsFingerprint ?? null,
    inputsFingerprintKeyId: r.inputsFingerprint ? (protection?.fingerprintKeyId ?? null) : null,
    safeToRepeat: r.safeToRepeat ?? true,
    result: sealed,
    resultKeyId: sealed ? (protection?.answerKeyId ?? null) : null,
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
