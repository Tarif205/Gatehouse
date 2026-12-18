/**
 * Check 1: is the pass real, unexpired, and issued for THIS app's link?
 *
 * The runtime only checks passes; the sign-in service issues them (04 section 4).
 * Slice 1 verifies a pass signed by the dev minter; swapping in the real sign-in
 * service changes this file only.
 *
 * The pass says only WHO the customer is. It never carries permissions - those are
 * read fresh from storage on every request (blueprint F3).
 */
import { jwtVerify } from "jose";

export type Customer = { id: string };

export async function checkPass(
  token: string | undefined,
  appSlug: string,
  secret = process.env.DEV_PASS_SIGNING_SECRET,
): Promise<{ ok: true; customer: Customer } | { ok: false; reason: string }> {
  if (!token) return { ok: false, reason: "no pass presented" };
  if (!secret) return { ok: false, reason: "pass signing key unavailable" };
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      audience: `mcp:${appSlug}`, // a pass for another app's link does not work here
    });
    const id = typeof payload.customer_id === "string" ? payload.customer_id : payload.sub;
    if (!id) return { ok: false, reason: "pass names no customer" };
    return { ok: true, customer: { id } };
  } catch (err) {
    // Classify by jose's error code and claim name. Never by substring: "unexpected
    // \"aud\" claim value" contains "exp", which once reported an expired pass.
    const e = err as { code?: string; claim?: string };
    if (e.code === "ERR_JWT_EXPIRED") return { ok: false, reason: "pass has expired" };
    if (e.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" && e.claim === "aud") {
      return { ok: false, reason: "pass was issued for a different app" };
    }
    return { ok: false, reason: "pass is not valid" };
  }
}
