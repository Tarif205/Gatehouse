/**
 * DEV-ONLY. Checks the passes of mint.ts, for automated tests of everything that comes after check 1.
 *
 * It is given to the runtime by a test. The product does not know these passes: it has its own check
 * (apps/tool-runtime/src/sign-in-check.ts), and refuses them.
 */
import { jwtVerify } from "jose";
import { type PassCheck, refusal } from "../../../apps/tool-runtime/src/sign-in-check.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("The check for dev passes must never run in production.");
}

export const checkDevPass: PassCheck = async (token, appSlug) => {
  const secret = process.env.DEV_PASS_SIGNING_SECRET ?? "dev-only-signing-secret-not-for-real-use";
  if (!token) return { ok: false, reason: "no pass presented" };
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), {
      audience: `mcp:${appSlug}`,
    });
    if (!payload.sub) return { ok: false, reason: "pass names no customer" };
    // It also plays the token of an app that issues its own (identity mode B).
    return { ok: true, customer: { id: payload.sub }, appToken: token };
  } catch (err) {
    return { ok: false, reason: refusal(err) };
  }
};
