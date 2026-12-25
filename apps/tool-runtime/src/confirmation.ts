/**
 * Check 5: confirmation before a risky action (blueprint section 12, check 5).
 *
 * The flow, which is the SDK's multi-round-trip:
 *
 *   round 1  the customer asks for a risky action. We do NOT act. We mint a sealed
 *            confirmation naming the exact action and inputs, and return it as an
 *            elicitation the client must put to the person.
 *   round 2  the client retries the same call, carrying the person's answer and echoing
 *            our sealed state. We verify it, spend it, and only then act.
 *
 * Four properties, and where each comes from:
 *
 *   it cannot be forged      the state is HMAC-sealed by the SDK's request-state codec
 *   it expires               the codec's ttlSeconds, checked on the way back in
 *   it belongs to ONE person the codec's `bind`, so another customer's state is rejected
 *   it names ONE action      a fingerprint of tool + inputs sealed INSIDE the payload,
 *                            compared on re-entry - so changing a single input invalidates it
 *   it works once            the nonce is recorded when spent and refused afterwards
 *
 * The honest limit: the protocol asks the CLIENT to ask the person. A client that answers
 * its own elicitation is indistinguishable from one that asked a human, and no server can
 * tell the difference. What is enforced here is that the assistant cannot confirm by
 * calling the tool differently - confirmation is never a tool input, exactly as identity
 * is never a tool input - and that a confirmation cannot be stretched to cover a different
 * action, a different person, a later moment, or a second use.
 */

import { randomUUID } from "node:crypto";
import { createRequestStateCodec } from "@modelcontextprotocol/server";
import type { Db } from "./db/client.js";
import { confirmationsUsed } from "./db/schema.js";
import { getConfirmationSigningKey } from "./vault.js";

/**
 * What is sealed inside a confirmation.
 *
 * The seal is SIGNED, NOT ENCRYPTED: the client can decode and read this. Nothing secret
 * belongs here. The fingerprint is a keyed hash, so it does not reveal the inputs, and the
 * nonce is a one-time identifier that is useless without a valid signature.
 */
export type ConfirmationPayload = {
  /** Makes each confirmation single-use. */
  nonce: string;
  projectSlug: string;
  toolName: string;
  /** A keyed hash of the exact inputs this confirmation was shown for. */
  fingerprint: string;
  /**
   * Present only when the question was about earlier attempts whose outcome nobody knows:
   * the claims the answer decides. An ordinary confirmation has none, so it can never be
   * read as "run it again".
   */
  decides?: string[];
};

/** How long a confirmation stays good. Short: it is an answer to "right now?". */
export const CONFIRMATION_TTL_SECONDS = 300;

/**
 * Read per connection rather than at module load, so a test can shorten it and watch a
 * real confirmation expire through the real flow instead of trusting the codec's docs.
 * Capped at the default: this knob can only ever make the window shorter.
 */
export function confirmationTtlSeconds(): number {
  const raw = Number(process.env.CONFIRMATION_TTL_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return CONFIRMATION_TTL_SECONDS;
  return Math.min(Math.floor(raw), CONFIRMATION_TTL_SECONDS);
}

/**
 * A codec bound to ONE customer.
 *
 * Built per connection, because the binding has to name the signed-in customer and that is
 * only known once the pass has been checked. The key is the same everywhere, so a retry
 * that lands on another instance still verifies; only the binding differs.
 */
/**
 * What the handler sees when the client echoed back a confirmation that does not verify:
 * a forgery, a tampered copy, one that has expired, or one minted for another customer.
 *
 * Why a marker instead of letting the hook reject: if the hook throws, the SDK answers the
 * client with a protocol error before our handler is entered, so the attempt is refused but
 * never written down - and every attempt on a risky action has to be recorded. With a
 * marker the handler is entered, refuses, and records who tried what.
 */
export const INVALID_CONFIRMATION = Symbol.for("gatehouse.invalid-confirmation");
export type VerifiedConfirmation = ConfirmationPayload | typeof INVALID_CONFIRMATION;

export async function makeConfirmationCodec(customerId: string) {
  const codec = createRequestStateCodec<ConfirmationPayload>({
    key: await getConfirmationSigningKey(),
    ttlSeconds: confirmationTtlSeconds(),
    // A confirmation Alice was shown is rejected if Bob's connection echoes it back. The
    // customer id never appears in the value the client holds - the codec stores a keyed
    // tag of it, not the id.
    bind: () => customerId,
  });
  return {
    mint: codec.mint,
    verify: async (raw: string, ctx: unknown) => {
      try {
        return await codec.verify(raw, ctx as never);
      } catch {
        return INVALID_CONFIRMATION;
      }
    },
  };
}

/** The exact action, in words the person can check before saying yes. */
export function confirmationMessage(args: {
  effect: string;
  appName: string;
  inputs: Record<string, unknown>;
}): string {
  const shown = Object.entries(args.inputs);
  const detail =
    shown.length === 0 ? "with no details" : shown.map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n");
  return [
    `${args.appName} will do this, as you:`,
    "",
    args.effect,
    "",
    "With exactly these details:",
    detail,
    "",
    "This has not happened yet. Confirm only if that is what you want.",
  ].join("\n");
}

export type ConfirmationCheck =
  | { kind: "confirmed"; nonce: string }
  /** No answer yet, or the person declined, or the answer was not a yes. */
  | { kind: "not_confirmed"; reason: string }
  /** There was a confirmation, but it does not apply to THIS call. */
  | { kind: "invalid"; reason: string };

/**
 * Decides whether this call carries a confirmation that covers it.
 *
 * `verifiedState` is whatever the SDK's verify hook resolved with - already checked for
 * integrity, expiry and the customer binding. Everything left to do here is about whether
 * it describes THIS action.
 */
export function checkConfirmation(args: {
  verifiedState: VerifiedConfirmation | undefined;
  answeredYes: boolean | undefined;
  projectSlug: string;
  toolName: string;
  /** The keyed hash of THIS call's inputs. */
  fingerprint: string;
}): ConfirmationCheck {
  if (!args.verifiedState) return { kind: "not_confirmed", reason: "no confirmation yet" };

  // A confirmation that does not verify is not a missing one: somebody sent something.
  // Refuse it as invalid so it is recorded as an attempt, not as a first visit.
  if (args.verifiedState === INVALID_CONFIRMATION) {
    return { kind: "invalid", reason: "that confirmation could not be verified" };
  }

  // A confirmation for one tool must not be spendable on another, even for the same person
  // within its lifetime.
  if (args.verifiedState.projectSlug !== args.projectSlug) {
    return { kind: "invalid", reason: "that confirmation was for a different app" };
  }
  if (args.verifiedState.toolName !== args.toolName) {
    return { kind: "invalid", reason: "that confirmation was for a different action" };
  }
  if (args.verifiedState.fingerprint !== args.fingerprint) {
    return { kind: "invalid", reason: "the details changed after you confirmed" };
  }
  // This one answers a different question. checkDecision is what reads it.
  if (args.verifiedState.decides) return { kind: "not_confirmed", reason: "no confirmation yet" };
  if (args.answeredYes !== true) {
    return { kind: "not_confirmed", reason: "not confirmed" };
  }
  return { kind: "confirmed", nonce: args.verifiedState.nonce };
}

/** What a person can say about an earlier attempt whose outcome nobody knows. */
export type EarlierChoice = "already_happened" | "run_again";

export type DecisionCheck =
  | { kind: "none" }
  | { kind: "decided"; claimIds: string[]; choice: EarlierChoice }
  | { kind: "invalid"; reason: string };

/**
 * Does this call carry a person's decision about an earlier attempt?
 *
 * Bound exactly like a confirmation: one customer, one tool, the same inputs, a short life.
 * That it works only ONCE is not decided here but by the claims it names (repeat-guard.ts).
 */
export function checkDecision(args: {
  verifiedState: VerifiedConfirmation | undefined;
  choice: EarlierChoice | undefined;
  projectSlug: string;
  toolName: string;
  fingerprint: string;
}): DecisionCheck {
  const state = args.verifiedState;
  if (!state || !args.choice) return { kind: "none" };
  if (state === INVALID_CONFIRMATION) {
    return { kind: "invalid", reason: "that answer could not be verified" };
  }
  if (!state.decides) return { kind: "none" };
  if (
    state.projectSlug !== args.projectSlug ||
    state.toolName !== args.toolName ||
    state.fingerprint !== args.fingerprint
  ) {
    return { kind: "invalid", reason: "that answer was about a different action" };
  }
  return { kind: "decided", claimIds: state.decides, choice: args.choice };
}

/** Asks a person to settle what we cannot. They need to know when it was sent, and what it was. */
export function earlierAttemptMessage(args: {
  effect: string;
  appName: string;
  inputs: Record<string, unknown>;
  earlier: { firstSentAt: Date; sameInputs: boolean }[];
}): string {
  const when = (d: Date) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
  const times = args.earlier.map((e) => when(e.firstSentAt)).join(", ");
  const certain = args.earlier.every((e) => e.sameInputs);
  const details = Object.entries(args.inputs).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return [
    certain
      ? `This was already sent to ${args.appName} (${times}), and we never learned whether it worked.`
      : `Something was sent to ${args.appName} with this tool (${times}), and we never learned whether it worked. We cannot tell whether it was this same action.`,
    "",
    args.effect,
    ...details,
    "",
    `Please check in ${args.appName} first. Running it again may do it twice.`,
  ].join("\n");
}

/**
 * Spends a confirmation, or reports that it was already spent.
 *
 * The insert is the claim: the primary key is what makes "works once" true even if two
 * retries carrying the same confirmation arrive at the same instant, which a read-then-
 * write check could not promise.
 */
/** Postgres' code for "a unique index already holds that row". */
const UNIQUE_VIOLATION = "23505";

/** The driver's error code, however many layers of wrapping sit on top of it. */
export function databaseErrorCode(err: unknown): string | undefined {
  for (let at = err, depth = 0; at && depth < 5; depth++) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string") return code;
    at = (at as { cause?: unknown }).cause;
  }
  return undefined;
}

export async function spendConfirmation(
  db: Db,
  a: { nonce: string; projectSlug: string; customerId: string; toolName: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await db.insert(confirmationsUsed).values(a);
    return { ok: true };
  } catch (err) {
    // Drizzle wraps the driver's error, so the Postgres code sits on the cause, not on
    // the error we catch. Walk the chain rather than assume one particular depth.
    if (databaseErrorCode(err) === UNIQUE_VIOLATION) {
      return { ok: false, reason: "that confirmation has already been used" };
    }
    throw err;
  }
}

/** A fresh payload for an action that still needs confirming. */
export function newConfirmationPayload(a: {
  projectSlug: string;
  toolName: string;
  fingerprint: string;
  decides?: string[];
}): ConfirmationPayload {
  return {
    ...(a.decides ? { decides: a.decides } : {}),
    nonce: randomUUID(),
    projectSlug: a.projectSlug,
    toolName: a.toolName,
    fingerprint: a.fingerprint,
  };
}
