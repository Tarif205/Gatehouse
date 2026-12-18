/**
 * ============================================================================
 *  DEV-ONLY - NOT PART OF THE PRODUCT
 * ============================================================================
 * Mints a test pass so slice 1 can be built before the sign-in service exists.
 *
 * This is a deliberate, recorded scope cut (slice map, slice 1): the real pass
 * is issued by the sign-in service after the customer signs in at the app's OWN
 * login. The tool runtime only ever CHECKS passes - blueprint/04 section 4:
 * "The tool runtime only checks passes; the sign-in service issues them."
 * So replacing the issuer later changes nothing in the runtime.
 *
 * What this does NOT prove: that a customer really signed in, or that the app's
 * login confirmed who they are. Slice 1's report must say so.
 * ============================================================================
 */
import { pathToFileURL } from "node:url";
import { SignJWT } from "jose";

if (process.env.NODE_ENV === "production") {
  throw new Error("The dev pass minter must never run in production.");
}

const SECRET = process.env.DEV_PASS_SIGNING_SECRET ?? "dev-only-signing-secret-not-for-real-use";

/**
 * @param customerId who the pass says the customer is (e.g. "alice")
 * @param appSlug    which app's MCP link the pass is valid for (e.g. "helpdesk").
 *                   Check 1 refuses a pass issued for a different app's link.
 */
export async function mintPass(
  customerId: string,
  appSlug: string,
  opts: { expiresIn?: string; secret?: string } = {},
): Promise<string> {
  return await new SignJWT({ customer_id: customerId })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(customerId)
    .setAudience(`mcp:${appSlug}`) // resource binding (RFC 8707 in the real service)
    .setIssuer("dev-pass-fixture")
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? "1h")
    .sign(new TextEncoder().encode(opts.secret ?? SECRET));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [customer = "alice", app = "helpdesk"] = process.argv.slice(2);
  mintPass(customer, app).then((t) => {
    console.log(`\npass for "${customer}" at /${app}:\n\n${t}\n`);
  });
}
