/**
 * A request ID names ONE request: one customer, one tool, one set of inputs.
 *
 * The first attempt to get past the five checks takes the ID, in the database, and it stays
 * taken whatever became of that attempt. Anything else arriving under it is refused: handing
 * back the first request's answer would say something was done when it was not, and running it
 * would be guessing which of two requests the client meant.
 *
 * An ID belongs to a customer of an app. The same ID from anybody else is a different row, so
 * it has no effect on them and tells them nothing.
 *
 * It is stored readably, so only a plain format is accepted: letters, digits, dashes and
 * underscores. That keeps out sentences, addresses and the like. A short name would still fit, so it is a guard
 * against accidents and not a promise that an ID says nothing about anybody.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "./db/client.js";
import { requestIds } from "./db/schema.js";

export type RequestIdUse = {
  projectSlug: string;
  customerId: string;
  requestId: string;
  toolName: string;
  inputsFingerprint: string;
  inputsFingerprintKeyId: string;
};

/** `cannot_tell`: the inputs were hashed under another key, so nobody can compare them. */
export type RequestIdCheck = "same_request" | "different_request" | "cannot_tell";

export type RequestIdRefusal = Exclude<RequestIdCheck, "same_request"> | "bad_format";

const ACCEPTED = /^[A-Za-z0-9_-]{1,64}$/;

/** Reads what the client sent. Nothing is trimmed or coerced into shape: it fits or it does not. */
export function readRequestId(value: unknown): { sent?: string; badFormat: boolean } {
  if (value === undefined) return { badFormat: false };
  return typeof value === "string" && ACCEPTED.test(value)
    ? { sent: value, badFormat: false }
    : { badFormat: true };
}

/** What this ID already means, without taking it. */
export async function lookUpRequestId(db: Db, use: RequestIdUse): Promise<RequestIdCheck> {
  const [taken] = await db
    .select()
    .from(requestIds)
    .where(
      and(
        eq(requestIds.projectSlug, use.projectSlug),
        eq(requestIds.customerId, use.customerId),
        eq(requestIds.requestId, use.requestId),
      ),
    );
  if (!taken) return "same_request";
  if (taken.toolName !== use.toolName) return "different_request";
  if (taken.inputsFingerprintKeyId !== use.inputsFingerprintKeyId) return "cannot_tell";
  return taken.inputsFingerprint === use.inputsFingerprint ? "same_request" : "different_request";
}

/** Takes the ID if it is free. The primary key decides which of two simultaneous uses is first. */
export async function takeRequestId(db: Db, use: RequestIdUse): Promise<RequestIdCheck> {
  await db.insert(requestIds).values(use).onConflictDoNothing();
  return await lookUpRequestId(db, use);
}

/** For the action record. The ID itself is never quoted: a refused one could say anything. */
export const REQUEST_ID_DETAIL: Record<RequestIdRefusal, string> = {
  different_request: "that request id was already used for a different request",
  cannot_tell: "that request id was used under another fingerprint key, so it cannot be compared",
  bad_format: "the request id was not in the accepted format, so it was not kept",
};

export function requestIdRefusal(why: RequestIdRefusal, appName: string): string {
  if (why === "bad_format") {
    return (
      "That request ID is not in the accepted format, so nothing was sent. " +
      "Use only letters (A-Z, a-z), digits, dashes and underscores, 64 characters at most."
    );
  }
  return why === "different_request"
    ? "That request ID was already used for a different request, so nothing was sent. " +
        "Send this again with a new request ID."
    : "That request ID was used before, and we cannot tell whether this is the same request, " +
        `so nothing was sent. Please check in ${appName} whether it was done. To send this as a ` +
        "new request, use a new request ID.";
}
