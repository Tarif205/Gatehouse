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

export function requestIdRefusal(why: Exclude<RequestIdCheck, "same_request">, appName: string): string {
  return why === "different_request"
    ? "That request ID was already used for a different request, so nothing was sent. " +
        "Send this again with a new request ID."
    : "That request ID was used before, and we cannot tell whether this is the same request, " +
        `so nothing was sent. Please check in ${appName} whether it was done. To send this as a ` +
        "new request, use a new request ID.";
}
