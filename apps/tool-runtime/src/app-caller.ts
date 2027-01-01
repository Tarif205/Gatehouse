/**
 * Builds and sends the request to the developer's app.
 *
 * This is the ONE place that knows how an app is reached. Blueprint section 16.4 and
 * 04 section 9: the connection type decides - `http` now, `adapter` in Phase 2 - so
 * keep this file swappable and never spread calling details into the handlers.
 *
 * Nothing here knows what a ticket is. Method, path and identity all come from the record.
 */

import { fillAddress, type IdentityMechanism, splitInputs } from "@packages/shared";
import { request } from "undici";
import { mintIdentityToken } from "./identity-token.js";
import type { LiveTool, Project } from "./tool-loader.js";

/** How long we wait for the app. Read per call so a test can shorten it. */
export function appCallTimeoutMs(): number {
  return positive(process.env.APP_CALL_TIMEOUT_MS, 10_000);
}

/**
 * How much longer we keep listening after telling the customer we do not know. An answer
 * that arrives in this time settles the question without anybody having to check.
 */
function lateAnswerWaitMs(): number {
  return positive(process.env.LATE_ANSWER_WAIT_MS, 60_000);
}

export function positive(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export type AppCallResult =
  | { kind: "success"; status: number; body: unknown }
  | { kind: "app_error"; status: number; body: unknown }
  | { kind: "unavailable"; detail: string }
  /**
   * The request WAS sent and no answer came back. Not the same as unavailable: the action
   * may well have happened, so it must never be quietly retried (blueprint 13.1).
   */
  | { kind: "outcome_unknown"; detail: string; late?: Promise<AppCallResult> }
  /** Identity could not be produced. The app was NOT called. */
  | { kind: "identity_unavailable"; detail: string };

/**
 * Puts the customer's identity on the wire the way THIS app expects (03 section 13).
 * The mechanism has already been resolved and allowed by check 2, so there is no mode
 * here that production forbids and no fallback to invent.
 */
async function applyIdentity(
  headers: Record<string, string>,
  identity: IdentityMechanism,
  customerId: string,
  customerToken: string | undefined,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  switch (identity.type) {
    // A - default. The app verifies our signature against our published public key.
    case "signed_token": {
      const token = await mintIdentityToken({
        customerId,
        audience: identity.audience,
        ttlSeconds: identity.ttlSeconds,
      });
      headers[identity.header.toLowerCase()] = token;
      return { ok: true };
    }
    // B - the app already issues user tokens, so relay the customer's own one unchanged.
    case "forwarded_token": {
      if (!customerToken) return { ok: false, detail: "no customer token to forward" };
      const prefix = identity.scheme ? `${identity.scheme} ` : "";
      headers[identity.header.toLowerCase()] = `${prefix}${customerToken}`;
      return { ok: true };
    }
    // C - plain header. Local fixtures only; check 2 refuses this in production.
    case "header": {
      headers[identity.name.toLowerCase()] = customerId;
      return { ok: true };
    }
  }
}

/**
 * Did the request leave us, or never get out of the door?
 *
 * It decides whether a failure is "nothing happened, safe to try again" or "this may have
 * happened, do not repeat it". Getting it wrong in the safe-sounding direction is what
 * creates a second ticket, so anything we cannot place as definitely-not-sent is treated
 * as possibly-sent.
 */
function wasRequestSent(e: { code?: string; cause?: unknown }): boolean {
  const code = e.code ?? (e.cause as { code?: string } | undefined)?.code ?? "";
  // The connection itself never came up, so nothing was sent.
  const neverSent = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
  ]);
  if (neverSent.has(code)) return false;
  // A timeout waiting for headers or body, a reset, a closed socket: the app may have
  // received and acted on it. Treat an unrecognised failure the same way.
  return true;
}

export async function callApp(args: {
  project: Project;
  record: LiveTool;
  appKey: string;
  customerId: string;
  /** The pass the customer presented to us, for mode B. */
  customerToken?: string;
  /** Already resolved and allowed by check 2 - this function never resolves it itself. */
  identity: IdentityMechanism;
  /** Ours, one per action: the same on every re-send of it, and never the client's own ID. */
  idempotencyKey: string;
  inputs: Record<string, unknown>;
}): Promise<AppCallResult> {
  const { project, record, appKey, customerId, identity, inputs } = args;

  const headers: Record<string, string> = {
    authorization: `Bearer ${appKey}`,
  };
  // Blueprint 13.1 layer 3. Sent whether or not the app honours it; the record says
  // whether we may RELY on it, and only that decides whether a re-send is safe.
  headers["idempotency-key"] = args.idempotencyKey;
  const applied = await applyIdentity(headers, identity, customerId, args.customerToken).catch(
    (err: unknown) => ({ ok: false as const, detail: String((err as Error)?.message ?? err) }),
  );
  if (!applied.ok) {
    // Nothing has been sent. Refuse rather than call the app without identity.
    return { kind: "identity_unavailable", detail: applied.detail };
  }

  // Check 4 has refused what cannot be filled in. Asked again, so that nothing is sent without it.
  const filled = fillAddress(record.apiPath, inputs, record.otherAddresses, {
    name: record.customerInAddress,
    customerId,
  });
  if (!filled.ok) return { kind: "unavailable", detail: `the address: ${filled.reason}` };
  let url: URL;
  try {
    url = new URL(filled.address, project.apiBaseUrl);
    // The app's key goes along, so it goes to the app and nowhere else.
    if (url.origin !== new URL(project.apiBaseUrl).origin) throw new Error("another server");
  } catch {
    return { kind: "unavailable", detail: "the app's address is not a valid URL" };
  }
  const { query, body } = splitInputs(record.apiMethod, filled.rest, record.inputPlaces);
  for (const [k, v] of query) url.searchParams.set(k, String(v));
  // Only with a body: some apps refuse a call that says it has JSON and has none.
  if (body) headers["content-type"] = "application/json";

  // One limit for the whole answer, not one per chunk, and the request outlives it: giving up
  // on the customer's behalf is not the same as no longer wanting to know.
  const limit = appCallTimeoutMs();
  const answer = send(url, record, headers, body && JSON.stringify(body), limit);
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<AppCallResult>((done) => {
    timer = setTimeout(
      () => done({ kind: "outcome_unknown", detail: `no answer within ${limit} ms`, late: answer }),
      limit,
    );
  });
  const first = await Promise.race([answer, gaveUp]);
  clearTimeout(timer);
  return first;
}

/** Never rejects: every way this can end is an AppCallResult. */
async function send(
  url: URL,
  record: LiveTool,
  headers: Record<string, string>,
  body: string | undefined,
  limit: number,
): Promise<AppCallResult> {
  try {
    const res = await request(url, {
      method: record.apiMethod,
      headers,
      body,
      headersTimeout: 0, // the signal below is the limit
      bodyTimeout: 0,
      signal: AbortSignal.timeout(limit + lateAnswerWaitMs()),
    });
    const text = await res.body.text();
    return readAnswer(record, res.statusCode, text);
  } catch (err) {
    // undici wraps connection errors and often leaves message empty; keep code and cause.
    const e = err as { message?: string; code?: string; cause?: unknown };
    const parts = [e.code, e.message, e.cause ? String(e.cause) : ""].filter(Boolean);
    const detail = parts.join(" | ") || String(err);
    return { kind: wasRequestSent(e) ? "outcome_unknown" : "unavailable", detail };
  }
}

/**
 * What an answer proves. A 2xx proves it happened and a 4xx proves it did not. A 5xx proves
 * neither: an app can save and then fail, and a gateway answers for an app it lost. Nor does
 * a redirect, which is how some apps answer a form that worked.
 */
function readAnswer(record: LiveTool, status: number, text: string): AppCallResult {
  const saidNo = status >= 400 && status < 500;
  const succeeded = status >= 200 && status < 300;
  const documentedNo = status === 503 && record.unavailableMeansNotProcessed;
  if (!succeeded && !saidNo && !documentedNo && !record.safeToRepeat) {
    return { kind: "outcome_unknown", detail: `status ${status}, which does not say whether it happened` };
  }

  let body: unknown = null;
  try {
    if (text) body = JSON.parse(text);
  } catch {
    // The parser's own message quotes the answer, and `detail` is stored in the action
    // record, so say what went wrong without it.
    if (succeeded) {
      return { kind: "outcome_unknown", detail: `status ${status} | the answer was not JSON` };
    }
    return { kind: "app_error", status, body: { error: `the app refused with status ${status}` } };
  }
  return { kind: succeeded ? "success" : "app_error", status, body };
}
