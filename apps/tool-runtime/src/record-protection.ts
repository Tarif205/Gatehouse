/**
 * Keeps a customer's own words out of the action records.
 *
 * Two columns need something derived from what the customer sent, and each gets the weakest
 * thing that still does its job:
 *
 *   inputs_fingerprint   only ever compared for equality, so it is a KEYED HASH
 *                        (HMAC-SHA256). A plain hash would not do: inputs are often short
 *                        and guessable, and anyone holding the table could hash guesses.
 *   result               has to be read back to answer a repeat, so it is ENCRYPTED
 *                        (AES-256-GCM). It is the app's answer, and apps echo inputs.
 *
 * The keys are separate, so holding one never gives you the other. Each row stores the ID of
 * the key it was written with. An ID is derived from its key rather than configured beside
 * it, so the two can never be mismatched.
 *
 * ROTATION, as it stands: only the current key is loaded. After a change, answers saved under
 * the old key cannot be opened. They are still recognised as "already done", so nothing acts
 * twice, but the answer itself is not shown. Unmarked repeats are not matched across the
 * change, and confirmations waiting for a yes are asked again. Loading old keys by their ID is
 * what would remove those limits, and the stored ID is what makes that possible.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { canonicalInputs } from "@packages/shared";
import { getInputFingerprintKey, getSavedAnswerKey } from "./vault.js";

/** Who and what a fingerprint is for. Part of the hash, so equal inputs do not match across it. */
export type FingerprintScope = { projectSlug: string; customerId: string; toolName: string };

/** The row an answer belongs to. Authenticated, so an answer cannot be moved to another row. */
export type AnswerRow = {
  id: string;
  projectSlug: string;
  customerId: string | null;
  toolName: string;
};

/** What is stored in `result`. Everything here is safe to read without the key. */
export type SealedAnswer = { v: 1; iv: string; tag: string; data: string };

export type OpenedAnswer = { ok: true; value: unknown } | { ok: false; reason: string };

export type RecordProtection = {
  fingerprintKeyId: string;
  answerKeyId: string;
  fingerprint: (scope: FingerprintScope, inputs: Record<string, unknown>) => string;
  seal: (row: AnswerRow, answer: unknown) => SealedAnswer;
  open: (row: AnswerRow, sealed: unknown, keyId: string | null) => OpenedAnswer;
};

/** Names a key without revealing it: a one-way function of 32 random bytes. */
function keyIdOf(key: Buffer): string {
  return createHmac("sha256", key).update("gatehouse.key-id.v1").digest("hex").slice(0, 16);
}

/**
 * Loads both keys, or says why it could not. There is no fallback: the caller must refuse
 * the call BEFORE the app is reached, because once the app has acted it is too late to find
 * out that the action cannot be recorded safely.
 */
export async function loadRecordProtection(): Promise<
  { ok: true; protection: RecordProtection } | { ok: false; reason: string }
> {
  let fingerprintKey: Buffer;
  let answerKey: Buffer;
  try {
    fingerprintKey = await getInputFingerprintKey();
    answerKey = await getSavedAnswerKey();
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  if (fingerprintKey.equals(answerKey)) {
    return { ok: false, reason: "INPUT_FINGERPRINT_KEY and SAVED_ANSWER_KEY must be different keys" };
  }

  const fingerprintKeyId = keyIdOf(fingerprintKey);
  const answerKeyId = keyIdOf(answerKey);
  const boundTo = (row: AnswerRow) =>
    Buffer.from(
      JSON.stringify([
        "gatehouse.saved-answer.v1",
        answerKeyId,
        row.id,
        row.projectSlug,
        row.customerId,
        row.toolName,
      ]),
    );

  return {
    ok: true,
    protection: {
      fingerprintKeyId,
      answerKeyId,

      fingerprint: (scope, inputs) =>
        createHmac("sha256", fingerprintKey)
          .update(
            JSON.stringify([
              "gatehouse.input-fingerprint.v1",
              scope.projectSlug,
              scope.customerId,
              scope.toolName,
              canonicalInputs(inputs),
            ]),
          )
          .digest("base64url"),

      seal: (row, answer) => {
        const iv = randomBytes(12); // fresh every time: GCM is broken by a reused one
        const cipher = createCipheriv("aes-256-gcm", answerKey, iv);
        cipher.setAAD(boundTo(row));
        const data = Buffer.concat([cipher.update(JSON.stringify(answer), "utf8"), cipher.final()]);
        return {
          v: 1,
          iv: iv.toString("base64url"),
          tag: cipher.getAuthTag().toString("base64url"),
          data: data.toString("base64url"),
        };
      },

      open: (row, sealed, keyId) => {
        // Nothing was saved, because the app answered with an empty body.
        if (sealed === null || sealed === undefined) return { ok: true, value: null };
        if (keyId !== answerKeyId) {
          return { ok: false, reason: `saved under key ${keyId ?? "(none)"}, which is not loaded` };
        }
        try {
          const s = sealed as SealedAnswer;
          if (s.v !== 1) return { ok: false, reason: "saved in an unknown format" };
          const decipher = createDecipheriv("aes-256-gcm", answerKey, Buffer.from(s.iv, "base64url"), {
            authTagLength: 16, // without this, Node accepts a shortened and easier-to-forge tag
          });
          decipher.setAAD(boundTo(row));
          decipher.setAuthTag(Buffer.from(s.tag, "base64url"));
          const text = Buffer.concat([decipher.update(Buffer.from(s.data, "base64url")), decipher.final()]);
          return { ok: true, value: JSON.parse(text.toString("utf8")) };
        } catch {
          return { ok: false, reason: "it failed authentication, so it was changed or moved" };
        }
      },
    },
  };
}
