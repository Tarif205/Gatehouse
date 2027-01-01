/**
 * What the tool runtime, the customers' sign-in service and the website have to agree on.
 *
 * A pass is for ONE link. The link's full address is what the pass says it is for, so it has one
 * form, made here and nowhere else.
 */
import { z } from "zod";

const ON_THIS_COMPUTER = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Only https, except on this computer: what passes here decides who a customer is. */
export function isSafeAddress(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && ON_THIS_COMPUTER.has(url.hostname));
}

function origin(name: string, value: string): string {
  const url = new URL(value);
  if (!isSafeAddress(url)) {
    throw new Error(`${name} must start with https://. Only an address on this computer may use http://.`);
  }
  return url.origin;
}

/** Where customers say yes, and where passes come from. */
export const customerSignInUrl = (env = process.env) =>
  origin(
    "CUSTOMER_SIGN_IN_URL",
    env.CUSTOMER_SIGN_IN_URL || `http://localhost:${env.CUSTOMER_SIGN_IN_PORT || 8423}`,
  );
const mcpUrl = (env = process.env) =>
  origin("MCP_URL", env.MCP_URL || `http://localhost:${env.TOOL_RUNTIME_PORT || 8420}`);

/** The link that a customer gives to their assistant. */
export const mcpLink = (slug: string, env = process.env) => `${mcpUrl(env)}/${slug}`;
/** The app a link is for, or undefined for any other address. */
export function appOfLink(link: string, env = process.env): string | undefined {
  const slug = link.slice(mcpUrl(env).length + 1);
  return /^[a-z0-9][a-z0-9_-]*$/i.test(slug) && link === mcpLink(slug, env) ? slug : undefined;
}

/** Where an app's own login sends people back to. Developers enter it there. */
export const loginReturnUrl = (env = process.env) => `${customerSignInUrl(env)}/signed-in`;
/** The NAME of the setting in `.env` with the secret that an app's login may ask for. */
export const loginSecretName = (slug: string) => `LOGIN_SECRET_${slug.toUpperCase().replaceAll("-", "_")}`;

/** How customers sign in at the app itself (OpenID Connect). */
export const customerLoginSchema = z.object({
  /** The address of the app's login service, as it names itself. */
  issuer: z.string(),
  clientId: z.string(),
  /** Which field says who the customer is. */
  idField: z.string(),
});
export type CustomerLogin = z.infer<typeof customerLoginSchema>;
