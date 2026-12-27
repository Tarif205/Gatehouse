/**
 * Failure F1: the answer is lost and the request is sent again (blueprint 13.1).
 *
 * The problem is not inside any one database. HelpDesk really did create ticket #881 and
 * really did keep it; the answer was lost on the way back, so the agent app asks again and
 * Alice ends up with two tickets. For "cancel order" the same mistake refunds twice.
 *
 * The rule: NEVER repeat an action that may already have happened. To follow it we have to
 * know that something was sent even if we died before the answer, so every action is CLAIMED
 * in the database before the app is called, and the claim is settled afterwards:
 *
 *   the app answered yes or no  -> done, or failed
 *   it never left us            -> released
 *   anything else               -> unknown, which blocks the same action until an answer or
 *                                  a PERSON settles it. There is no time limit on that.
 *
 * Repeats are recognised three ways, because each covers a case the others do not:
 *
 *   1  Request ID      - the agent app marks a repeat with the same id. That the id really
 *                        means the same request is settled before this (request-id.ts).
 *   2  Repeat window   - it does not, but an identical call follows within a short window.
 *   3  The app's rules - where the app documents how long it remembers an Idempotency-Key,
 *                        an unknown action is re-sent with its ORIGINAL key inside that time.
 *
 * Every decision for one customer and one tool is made under one database lock, so two
 * requests can never both conclude that nothing was sent. The unique index on open claims
 * says the same thing again, in case a later change to this file gets it wrong.
 *
 * Nothing here knows what a ticket is. It compares ids, fingerprints and timestamps.
 */
import { randomUUID } from "node:crypto";
import type { CheckOutcome } from "@packages/shared";
import { and, desc, eq, getTableColumns, gt, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import type { EarlierChoice } from "./confirmation.js";
import type { Db } from "./db/client.js";
import { actionClaims, actionRecords, requestIds } from "./db/schema.js";
import type { RecordProtection } from "./record-protection.js";
import { type ActionOutcome, saveActionRecord } from "./recorder.js";
import type { LiveTool } from "./tool-loader.js";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Scope = { projectSlug: string; customerId: string; toolName: string };

/**
 * Added to the app's time limit before a silent claim counts as abandoned. The deadline is
 * stored with the claim, by the database's clock, so it is judged by the limit the sender had.
 * Being wrong is not dangerous: a slow sender that is still alive can settle its claim anyway.
 */
const DEADLINE_MARGIN_MS = 5_000;

const claimColumns = {
  ...getTableColumns(actionClaims),
  // The database's clock, so instances with different clocks agree.
  ageSeconds: sql<number>`extract(epoch from clock_timestamp() - ${actionClaims.firstSentAt})`.mapWith(
    Number,
  ),
};
export type Claim = typeof actionClaims.$inferSelect & { ageSeconds: number };
export type SavedAnswer = typeof actionRecords.$inferSelect;

/** What the caller needs in order to send, and to settle afterwards. */
export type HeldClaim = Scope & { id: string; attempt: number; idempotencyKey: string; requestId: string };

export type RepeatDecision =
  /** Claimed. Call the app, then settle the claim. */
  | { kind: "send"; claim: HeldClaim; because: "new" | "resend" | "run_again" }
  /** It was done. `answer` is missing only if its record has been removed. */
  | { kind: "already_done"; claimId: string; because: string; answer: SavedAnswer | undefined }
  /** A person said it had happened, so there is no answer to give back. */
  | { kind: "already_happened"; claimId: string }
  | { kind: "in_progress"; claimId: string }
  /** Nobody knows, and only a person may say what to do. */
  | { kind: "ask"; earlier: { id: string; firstSentAt: Date; sameInputs: boolean }[] }
  /** "Run it again" was already used. */
  | { kind: "decision_used" };

const inScope = (s: Scope) =>
  and(
    eq(actionClaims.projectSlug, s.projectSlug),
    eq(actionClaims.customerId, s.customerId),
    eq(actionClaims.toolName, s.toolName),
  );
const isOpen = inArray(actionClaims.status, ["in_progress", "unknown"]);

/** One at a time per customer and tool. Released when the transaction ends. */
async function lock(tx: Tx, s: Scope) {
  const name = JSON.stringify(["gatehouse.action", s.projectSlug, s.customerId, s.toolName]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
}

/**
 * Decides what to do with this attempt BEFORE the app is called, and claims it if the answer
 * is to send. Only for tools that are not safe to repeat.
 */
export async function beginAction(
  db: Db,
  a: Scope & {
    record: LiveTool;
    versionId: string | null;
    checks: CheckOutcome[];
    requestId: string;
    fingerprint: string;
    fingerprintKeyId: string;
    answerLimitMs: number;
    decision?: { claimIds: string[]; choice: EarlierChoice };
    /** The claim this request has been waiting for, so it gets that one's answer. */
    waitedFor?: string;
  },
): Promise<RepeatDecision> {
  const scope: Scope = { projectSlug: a.projectSlug, customerId: a.customerId, toolName: a.toolName };
  const deadline = sql`clock_timestamp() + ${a.answerLimitMs + DEADLINE_MARGIN_MS} * interval '1 millisecond'`;

  return await db.transaction(async (tx) => {
    await lock(tx, scope);
    await markAbandoned(tx, scope);

    const byId = async (id: string): Promise<Claim | undefined> =>
      (
        await tx
          .select(claimColumns)
          .from(actionClaims)
          .where(and(inScope(scope), eq(actionClaims.id, id)))
      )[0];

    /** Where an action ended up, through any "run it again". */
    const follow = async (from: Claim): Promise<Claim> => {
      let at = from;
      while (at.status === "run_again" && at.replacedBy) {
        const next = await byId(at.replacedBy);
        if (!next) break;
        at = next;
      }
      return at;
    };

    const ifItHappened = async (
      claim: Claim | undefined,
      because: string,
    ): Promise<RepeatDecision | undefined> => {
      if (claim?.status === "already_happened") return { kind: "already_happened", claimId: claim.id };
      if (claim?.status !== "done") return undefined;
      const [answer] = claim.answerRecordId
        ? await tx.select().from(actionRecords).where(eq(actionRecords.id, claim.answerRecordId))
        : [];
      return { kind: "already_done", claimId: claim.id, because, answer };
    };

    const claimNew = async (because: "new" | "run_again"): Promise<RepeatDecision> => {
      const held = { ...scope, id: randomUUID(), attempt: 1, idempotencyKey: randomUUID() };
      await tx.insert(actionClaims).values({
        ...held,
        versionId: a.versionId,
        checks: a.checks,
        requestId: a.requestId,
        inputsFingerprint: a.fingerprint,
        inputsFingerprintKeyId: a.fingerprintKeyId,
        status: "in_progress",
        deadlineAt: deadline,
      });
      return { kind: "send", claim: { ...held, requestId: a.requestId }, because };
    };

    // Everything open that is, or might be, this same action. A claim made under another
    // fingerprint key cannot be compared, so it counts: letting it through would make the
    // block expire on the day the key changes.
    const blocking: Claim[] = await tx
      .select(claimColumns)
      .from(actionClaims)
      .where(
        and(
          inScope(scope),
          isOpen,
          or(
            eq(actionClaims.inputsFingerprint, a.fingerprint),
            ne(actionClaims.inputsFingerprintKeyId, a.fingerprintKeyId),
          ),
        ),
      )
      .orderBy(actionClaims.firstSentAt);
    const ask = (): RepeatDecision => ({
      kind: "ask",
      earlier: blocking.map((c) => ({
        id: c.id,
        firstSentAt: c.firstSentAt,
        sameInputs: c.inputsFingerprint === a.fingerprint,
      })),
    });
    const busy = blocking.find((c) => c.status === "in_progress");

    if (a.decision) {
      const { claimIds, choice } = a.decision;
      const chosen = claimIds.length
        ? await tx
            .select(claimColumns)
            .from(actionClaims)
            .where(and(inScope(scope), inArray(actionClaims.id, claimIds)))
        : [];
      // Something settled one of them first: another person, or a late answer. This decision
      // is spent. It may report how that went, but it can never start anything.
      const settled = chosen.find((c) => c.status !== "unknown");
      if (settled || chosen.length === 0) {
        const end = settled && (await follow(settled));
        const happened = await ifItHappened(end, "an earlier decision");
        if (happened) return happened;
        if (end?.status === "in_progress") return { kind: "in_progress", claimId: end.id };
        return blocking.length > 0 && !busy ? ask() : { kind: "decision_used" };
      }
      if (busy) return { kind: "in_progress", claimId: busy.id };
      // The person was asked about these claims and no others.
      if (blocking.some((c) => !claimIds.includes(c.id))) return ask();

      const settle = { status: choice, settledAt: sql`clock_timestamp()`, settledBy: "customer" as const };
      const mine = and(inScope(scope), inArray(actionClaims.id, claimIds));
      await tx.update(actionClaims).set(settle).where(mine);
      if (choice === "already_happened") return { kind: "already_happened", claimId: chosen[0]!.id };
      const next = await claimNew("run_again");
      if (next.kind === "send") await tx.update(actionClaims).set({ replacedBy: next.claim.id }).where(mine);
      return next;
    }

    if (a.waitedFor) {
      const ended = await byId(a.waitedFor);
      const happened = await ifItHappened(ended && (await follow(ended)), "waiting for it");
      if (happened) return happened;
    }

    // Layer 1: the agent app marked this as the same request.
    const [marked] = await tx
      .select(claimColumns)
      .from(actionClaims)
      .where(
        and(
          inScope(scope),
          or(
            eq(actionClaims.requestId, a.requestId),
            // An id that was only ever answered on another request's behalf - it waited, or
            // re-sent, or was told "already done" - still means that same action.
            inArray(
              actionClaims.id,
              tx
                .select({ id: actionRecords.claimId })
                .from(actionRecords)
                .where(
                  and(
                    eq(actionRecords.projectSlug, a.projectSlug),
                    eq(actionRecords.customerId, a.customerId),
                    eq(actionRecords.toolName, a.toolName),
                    eq(actionRecords.requestId, a.requestId),
                    isNotNull(actionRecords.claimId),
                  ),
                ) as never,
            ),
            // The same, for an id whose action record has been deleted (retention.ts).
            inArray(
              actionClaims.id,
              tx
                .select({ id: requestIds.claimId })
                .from(requestIds)
                .where(
                  and(
                    eq(requestIds.projectSlug, a.projectSlug),
                    eq(requestIds.customerId, a.customerId),
                    eq(requestIds.toolName, a.toolName),
                    eq(requestIds.requestId, a.requestId),
                    isNotNull(requestIds.claimId),
                  ),
                ) as never,
            ),
          ),
        ),
      )
      .orderBy(desc(actionClaims.firstSentAt))
      .limit(1);
    const markedDone = await ifItHappened(marked && (await follow(marked)), "request_id");
    if (markedDone) return markedDone;

    if (busy) return { kind: "in_progress", claimId: busy.id };

    if (blocking.length > 0) {
      // Layer 3. Only for exactly this action, and only while the app is documented to
      // remember the key - including when the answer to this re-send would arrive.
      const only = blocking.length === 1 ? blocking[0] : undefined;
      const remembers = a.record.appHonoursRequestId ? a.record.idempotencyWindowSeconds : null;
      if (
        only &&
        remembers !== null &&
        only.inputsFingerprint === a.fingerprint &&
        only.ageSeconds + a.answerLimitMs / 1000 < remembers
      ) {
        const attempt = only.attempt + 1;
        await tx
          .update(actionClaims)
          // The ID this send carries. The one before it is on that send's own record.
          .set({ status: "in_progress", attempt, deadlineAt: deadline, requestId: a.requestId })
          .where(eq(actionClaims.id, only.id));
        const { id, idempotencyKey } = only;
        const { requestId } = a;
        return {
          kind: "send",
          claim: { ...scope, id, attempt, idempotencyKey, requestId },
          because: "resend",
        };
      }
      return ask();
    }

    // Layer 2: nobody marked it, but this looks like the same call a moment ago.
    if (a.record.repeatWindowSeconds > 0) {
      const [recent] = await tx
        .select(claimColumns)
        .from(actionClaims)
        .where(
          and(
            inScope(scope),
            eq(actionClaims.inputsFingerprint, a.fingerprint),
            inArray(actionClaims.status, ["done", "already_happened"]),
            sql`${actionClaims.settledAt} >= clock_timestamp() - ${a.record.repeatWindowSeconds} * interval '1 second'`,
          ),
        )
        .orderBy(desc(actionClaims.settledAt))
        .limit(1);
      const happened = await ifItHappened(recent, "repeat_window");
      if (happened) return happened;
    }

    return await claimNew("new");
  });
}

/**
 * Whoever was sending these has gone: a crash, most likely. It was claimed, so it may have
 * been sent, so nobody knows. Marks them unknown and writes the record the sender never did.
 *
 * Call it holding the lock. Only one caller can move a claim out of "in progress", and the
 * record is saved with that move or not at all, so each send is written down exactly once.
 */
async function markAbandoned(tx: Tx, scope: Scope, onlyId?: string): Promise<number> {
  const gone = await tx
    .update(actionClaims)
    .set({ status: "unknown" })
    .where(and(inScope(scope), isAbandoned, onlyId ? eq(actionClaims.id, onlyId) : undefined))
    .returning();
  for (const c of gone) {
    await saveActionRecord(
      tx,
      {
        ...scope,
        versionId: c.versionId,
        checks: c.checks as CheckOutcome[],
        outcome: "outcome_unknown",
        detail: "the runtime stopped before it recorded an answer",
        appCalled: true, // it may not have been, and that is the point
        requestId: c.requestId,
        claimId: c.id,
        sendNumber: c.attempt,
        inputsFingerprint: c.inputsFingerprint,
        inputsFingerprintKeyId: c.inputsFingerprintKeyId,
        safeToRepeat: false,
      },
      null,
    );
  }
  return gone.length;
}

const isAbandoned = and(
  eq(actionClaims.status, "in_progress"),
  lt(actionClaims.deadlineAt, sql`clock_timestamp()`),
);
const PAGE = 100;

/**
 * Records every abandoned send, without waiting for its customer to come back. It never calls
 * an app and never lifts a block: all it knows is that nobody knows.
 *
 * Each claim is its own transaction, so one that cannot be saved is reported and passed over,
 * and tried again next time. Safe to run in any number of runtimes at once.
 */
export async function recordAbandoned(
  db: Db,
  onFailure: (claimId: string, err: unknown) => void,
): Promise<number> {
  let recorded = 0;
  let after = "";
  for (;;) {
    const page = await db
      .select({
        id: actionClaims.id,
        projectSlug: actionClaims.projectSlug,
        customerId: actionClaims.customerId,
        toolName: actionClaims.toolName,
      })
      .from(actionClaims)
      .where(and(isAbandoned, gt(actionClaims.id, after)))
      .orderBy(actionClaims.id)
      .limit(PAGE);
    for (const claim of page) {
      after = claim.id; // whatever happens to it, so a bad one is not met again this time round
      try {
        recorded += await db.transaction(async (tx) => {
          await lock(tx, claim);
          return await markAbandoned(tx, claim, claim.id);
        });
      } catch (err) {
        onFailure(claim.id, err);
      }
    }
    if (page.length < PAGE) return recorded;
  }
}

/** What an answer, or the lack of one, says about the ACTION rather than about the call. */
export function settlementFor(
  outcome: ActionOutcome | "not_sent",
  attempt: number,
): "done" | "failed" | "released" | "unknown" {
  if (outcome === "success") return "done";
  // A refused RE-SEND says nothing about the send before it. "Too many requests" does not
  // mean the ticket was not made the first time.
  if (attempt > 1) return "unknown";
  if (outcome === "app_error") return "failed";
  if (outcome === "not_sent") return "released";
  return "unknown";
}

/**
 * Writes the result down: the claim and the action record together, or neither.
 *
 * Returns false when the claim was no longer this attempt's to settle - a person has decided,
 * or it has been re-sent since. Their decision stands, and the record says what arrived.
 */
export async function settleAction(
  db: Db,
  claim: HeldClaim,
  status: ReturnType<typeof settlementFor>,
  record: Omit<Parameters<typeof saveActionRecord>[1], "id">,
  protection: RecordProtection,
): Promise<boolean> {
  return await db.transaction(async (tx) => {
    await lock(tx, claim);
    const thisSend = and(eq(actionRecords.claimId, claim.id), eq(actionRecords.sendNumber, claim.attempt));
    // Already there if this send was given up on: by us at the time limit, or by a check that
    // took us for dead. One send, one record, so that one is brought up to date.
    const [written] = await tx.select().from(actionRecords).where(thisSend);
    const id = written?.id ?? randomUUID();
    const settled = await tx
      .update(actionClaims)
      .set(
        status === "unknown"
          ? { status }
          : {
              status,
              settledAt: sql`clock_timestamp()`,
              settledBy: "app",
              answerRecordId: status === "done" ? id : null,
            },
      )
      .where(and(eq(actionClaims.id, claim.id), eq(actionClaims.attempt, claim.attempt), isOpen))
      .returning({ id: actionClaims.id });
    const mine = settled.length > 0;
    const tooLate = `an answer arrived too late to count (${record.outcome}: ${record.detail ?? ""})`;

    if (written && !mine) {
      await tx
        .update(actionRecords)
        .set({ detail: `${written.detail ?? ""}; ${tooLate}` })
        .where(thisSend);
      return false;
    }
    if (written) await tx.delete(actionRecords).where(thisSend);
    await saveActionRecord(
      tx,
      {
        ...record,
        ...(mine
          ? { detail: written ? `${record.detail ?? ""}; first recorded as unknown` : record.detail }
          : { outcome: "outcome_unknown" as const, detail: tooLate, result: null }),
        id,
        claimId: claim.id,
        sendNumber: claim.attempt,
        createdAt: written?.createdAt,
      },
      protection,
    );
    return mine;
  });
}

/** What the customer is told when an action may or may not have happened. */
export function unresolvedMessage(appName: string): string {
  return (
    `That request was sent to ${appName} once and we never learned whether it completed, ` +
    `so it has not been sent again. Nothing further was done. Please check in ${appName} ` +
    `whether it took effect. It stays on hold until an answer arrives, or until you tell us ` +
    `what you found, through an assistant that can ask you questions.`
  );
}
