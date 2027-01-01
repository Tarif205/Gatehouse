/**
 * Check 1: is the pass real, unexpired, and issued for THIS app's link?
 *
 * The runtime only checks passes; the customers' sign-in service issues them (04 section 4). It is
 * asked for its public key, and the connection that a pass belongs to is looked up on every call, so
 * one that was ended stops working at once.
 *
 * The pass says only WHO the customer is. It never carries permissions - those are
 * read fresh from storage on every request (blueprint F3).
 */
import { customerSignInUrl, mcpLink } from "@packages/shared";
import { sql } from "drizzle-orm";
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Db } from "./db/client.js";

export type Customer = { id: string };
export type PassCheck = (
  token: string | undefined,
  appSlug: string,
) => Promise<
  | {
      ok: true;
      customer: Customer;
      /** A token of the app itself, to pass on (identity mode B). Never the pass: that is for us only. */
      appToken?: string;
    }
  | { ok: false; reason: string }
>;

/** Why a pass was refused. By jose's error code and claim name, never by a part of its sentence. */
export function refusal(err: unknown): string {
  const e = err as { code?: string; claim?: string };
  if (e.code === "ERR_JWT_EXPIRED") return "pass has expired";
  if (e.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" && e.claim === "aud") {
    return "pass was issued for a different app";
  }
  return "pass is not valid";
}

/** The only check the product has. There is no other kind of pass, and no setting for one. */
export function signedInPass(
  db: Db,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${customerSignInUrl()}/jwks`)),
): PassCheck {
  return async (token, appSlug) => {
    if (!token) return { ok: false, reason: "no pass presented" };
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: customerSignInUrl(),
        audience: mcpLink(appSlug), // a pass for another app's link does not work here
        typ: "at+jwt", // not another paper that the same service signs
        algorithms: ["RS256"],
        requiredClaims: ["exp"],
      });
      const { customer_id: id, connection } = payload;
      if (typeof id !== "string" || !id) return { ok: false, reason: "pass names no customer" };
      if (typeof connection !== "string") return { ok: false, reason: "pass is not valid" };
      const open = await db.execute(sql`
        select 1 from assistant_connection where id = ${connection} and project_slug = ${appSlug}
          and customer_id = ${id} and ended_at is null and expires_at > now()`);
      if (open.length === 0) return { ok: false, reason: "this connection was ended" };
      return { ok: true, customer: { id } };
    } catch (err) {
      return { ok: false, reason: refusal(err) };
    }
  };
}
