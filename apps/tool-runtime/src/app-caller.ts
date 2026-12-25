/**
 * Builds and sends the request to the developer's app.
 *
 * This is the ONE place that knows how an app is reached. Blueprint section 16.4 and
 * 04 section 9: the connection type decides - `http` now, `adapter` in Phase 2 - so
 * keep this file swappable and never spread calling details into the handlers.
 *
 * Nothing here knows what a ticket is. Method, path and identity all come from the record.
 */

import type { IdentityMechanism } from "@packages/shared";
import { request } from "undici";
import { mintIdentityToken } from "./identity-token.js";
import type { LiveTool, Project } from "./tool-loader.js";

/** How long we wait for the app. Read per call so a test can shorten it. */
function appCallTimeoutMs(): number {
  const raw = Number(process.env.APP_CALL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
}

export type AppCallResult =
  | { kind: "success"; status: number; body: unknown }
  | { kind: "app_error"; status: number; body: unknown }
  | { kind: "unavailable"; detail: string }
  /**
   * The request WAS sent and no answer came back. Not the same as unavailable: the action
   * may well have happened, so it must never be quietly retried (blueprint 13.1).
   */
  | { kind: "outcome_unknown"; detail: string }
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
  /** Sent on as `Idempotency-Key` so an app with its own duplicate rules can apply them. */
  requestId?: string;
  inputs: Record<string, unknown>;
}): Promise<AppCallResult> {
  const { project, record, appKey, customerId, identity, inputs } = args;

  const headers: Record<string, string> = {
    authorization: `Bearer ${appKey}`,
    "content-type": "application/json",
  };
  // Blueprint 13.1 layer 3. Sent whether or not the app honours it; the record says
  // whether we may RELY on it, and only that decides whether a re-send is safe.
  if (args.requestId) headers["idempotency-key"] = args.requestId;
  const applied = await applyIdentity(headers, identity, customerId, args.customerToken).catch(
    (err: unknown) => ({ ok: false as const, detail: String((err as Error)?.message ?? err) }),
  );
  if (!applied.ok) {
    // Nothing has been sent. Refuse rather than call the app without identity.
    return { kind: "identity_unavailable", detail: applied.detail };
  }

  const hasBody = record.apiMethod !== "GET" && record.apiMethod !== "DELETE";
  const url = new URL(record.apiPath, project.apiBaseUrl);
  if (!hasBody) for (const [k, v] of Object.entries(inputs)) url.searchParams.set(k, String(v));

  try {
    const res = await request(url, {
      method: record.apiMethod,
      headers,
      body: hasBody ? JSON.stringify(inputs) : undefined,
      headersTimeout: appCallTimeoutMs(),
      bodyTimeout: appCallTimeoutMs(),
    });
    const text = await res.body.text();
    let body: unknown = null;
    try {
      if (text) body = JSON.parse(text);
    } catch {
      // The parser's own message quotes the answer, and `detail` is stored in the action
      // record, so say what went wrong without it. The request WAS sent, so the outcome is
      // unknown, exactly as before.
      return { kind: "outcome_unknown", detail: `status ${res.statusCode} | the answer was not JSON` };
    }
    if (res.statusCode >= 200 && res.statusCode < 300) {
      return { kind: "success", status: res.statusCode, body };
    }
    return { kind: "app_error", status: res.statusCode, body };
  } catch (err) {
    // undici wraps connection errors and often leaves message empty; keep code and cause.
    const e = err as { message?: string; code?: string; cause?: unknown };
    const parts = [e.code, e.message, e.cause ? String(e.cause) : ""].filter(Boolean);
    const detail = parts.join(" | ") || String(err);
    return { kind: wasRequestSent(e) ? "outcome_unknown" : "unavailable", detail };
  }
}
