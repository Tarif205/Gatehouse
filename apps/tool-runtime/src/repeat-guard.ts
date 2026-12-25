/**
 * Failure F1: the answer is lost and the request is sent again (blueprint 13.1).
 *
 * The problem is not inside any one database. HelpDesk really did create ticket #881 and
 * really did keep it; the answer was lost on the way back, so the agent app asks again and
 * Alice ends up with two tickets. For "cancel order" the same mistake refunds twice.
 *
 * The blueprint closes it in three layers, and all three are here:
 *
 *   1  Request ID      - the agent app marks a repeat with the same id, and we return the
 *                        answer we saved the first time.
 *   2  Repeat window   - when it does NOT mark it, an identical call from the same
 *                        customer to the same tool within a short window counts as a
 *                        likely repeat. Only for tools that are not safe to repeat.
 *   3  The app's rules - we pass the request ID on as `Idempotency-Key`, so an app with
 *                        its own duplicate rules can apply them.
 *
 * The rule underneath all of it: NEVER blindly repeat an action that may already have
 * happened. When we cannot tell, we say we cannot tell.
 *
 * Nothing here knows what a ticket is. It compares ids, fingerprints and timestamps.
 */
import { and, desc, eq, gte, isNotNull } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { actionRecords } from "./db/schema.js";
import type { LiveTool } from "./tool-loader.js";

/** An earlier attempt that decides what happens to this one. */
export type EarlierAttempt = {
  id: string;
  projectSlug: string;
  customerId: string | null;
  toolName: string;
  outcome: string;
  /** Encrypted. Only record-protection.ts can open it. */
  result: unknown;
  resultKeyId: string | null;
  requestId: string | null;
  createdAt: Date;
};

export type RepeatDecision =
  /** Nothing matching; go ahead and call the app. */
  | { kind: "proceed" }
  /** We already have the answer. Return it; do not call the app. */
  | { kind: "return_saved"; earlier: EarlierAttempt; because: "request_id" | "repeat_window" }
  /** It was sent once and we never learned the outcome, and the app cannot dedupe. */
  | { kind: "unresolved"; earlier: EarlierAttempt }
  /** Sent once, outcome unknown, but the app dedupes on the request ID: safe to re-send. */
  | { kind: "resend_to_app"; earlier: EarlierAttempt };

async function findByRequestId(
  db: Db,
  a: { projectSlug: string; customerId: string; toolName: string; requestId: string },
): Promise<EarlierAttempt | undefined> {
  const rows = await db
    .select()
    .from(actionRecords)
    .where(
      and(
        eq(actionRecords.projectSlug, a.projectSlug),
        eq(actionRecords.customerId, a.customerId),
        eq(actionRecords.toolName, a.toolName),
        eq(actionRecords.requestId, a.requestId),
        eq(actionRecords.appCalled, true),
      ),
    )
    .orderBy(desc(actionRecords.createdAt))
    .limit(1);
  return rows[0] as EarlierAttempt | undefined;
}

async function findInWindow(
  db: Db,
  a: {
    projectSlug: string;
    customerId: string;
    toolName: string;
    fingerprint: string;
    windowSeconds: number;
  },
): Promise<EarlierAttempt | undefined> {
  const since = new Date(Date.now() - a.windowSeconds * 1000);
  const rows = await db
    .select()
    .from(actionRecords)
    .where(
      and(
        eq(actionRecords.projectSlug, a.projectSlug),
        eq(actionRecords.customerId, a.customerId),
        eq(actionRecords.toolName, a.toolName),
        eq(actionRecords.inputsFingerprint, a.fingerprint),
        eq(actionRecords.appCalled, true),
        isNotNull(actionRecords.result),
        gte(actionRecords.createdAt, since),
      ),
    )
    .orderBy(desc(actionRecords.createdAt))
    .limit(1);
  return rows[0] as EarlierAttempt | undefined;
}

/**
 * Decides what to do with this attempt, BEFORE the app is called.
 *
 * Reading tools are left alone: asking twice for your own tickets is not a problem, and
 * silently returning a stale answer would be one.
 */
export async function checkForRepeat(
  db: Db,
  a: {
    record: LiveTool;
    projectSlug: string;
    customerId: string;
    requestId: string;
    fingerprint: string;
  },
): Promise<RepeatDecision> {
  if (a.record.safeToRepeat) return { kind: "proceed" };

  // Layer 1: the agent app marked this as the same request.
  const sameId = await findByRequestId(db, {
    projectSlug: a.projectSlug,
    customerId: a.customerId,
    toolName: a.record.toolName,
    requestId: a.requestId,
  });
  if (sameId) return decideFrom(sameId, a.record, "request_id");

  // Layer 2: it did not, but this looks like the same call a moment ago.
  const inWindow =
    a.record.repeatWindowSeconds > 0
      ? await findInWindow(db, {
          projectSlug: a.projectSlug,
          customerId: a.customerId,
          toolName: a.record.toolName,
          fingerprint: a.fingerprint,
          windowSeconds: a.record.repeatWindowSeconds,
        })
      : undefined;
  if (inWindow) return decideFrom(inWindow, a.record, "repeat_window");

  return { kind: "proceed" };
}

function decideFrom(
  earlier: EarlierAttempt,
  record: LiveTool,
  because: "request_id" | "repeat_window",
): RepeatDecision {
  if (earlier.outcome === "outcome_unknown") {
    // Layer 3 decides this one. Re-sending is only safe where the app dedupes on the id.
    return record.appHonoursRequestId ? { kind: "resend_to_app", earlier } : { kind: "unresolved", earlier };
  }
  if (earlier.outcome === "success") return { kind: "return_saved", earlier, because };
  // A failed attempt is not an action that happened, so it does not block another try.
  return { kind: "proceed" };
}

/** What the customer is told when an action may or may not have happened. */
export function unresolvedMessage(appName: string): string {
  return (
    `That request was sent to ${appName} once and we never learned whether it completed, ` +
    `so it has not been sent again. Nothing further was done. Please check in ${appName} ` +
    `whether it took effect before trying once more.`
  );
}
