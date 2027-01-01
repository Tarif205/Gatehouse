/**
 * Signing in at the app's OWN login page (OpenID Connect, with PKCE).
 *
 * The password is typed there and never reaches Gatehouse. Only one thing is taken from the answer:
 * the customer's ID, from the field that the developer chose. The app's passes are not kept.
 */
import { type CustomerLogin, isSafeAddress } from "@packages/shared";
import * as oidc from "openid-client";

/** The app's login does not answer, or not as a login does. Nothing is wrong with the customer. */
export class LoginUnavailable extends Error {}

export type Started = { url: string; state: string; remember: string };
const KNOWN_MINUTES = 10;
const known = new Map<string, { config: oidc.Configuration; until: number }>();

async function configOf(login: CustomerLogin, secret: string | undefined): Promise<oidc.Configuration> {
  const key = JSON.stringify([login.issuer, login.clientId, secret]);
  const have = known.get(key);
  if (have && have.until > Date.now()) return have.config;
  try {
    const issuer = new URL(login.issuer);
    if (!isSafeAddress(issuer)) throw new Error("not a safe address");
    const config = await oidc.discovery(
      issuer,
      login.clientId,
      secret,
      secret ? undefined : oidc.None(), // a login without a secret: PKCE alone ties the answer to us
      {
        execute: [
          oidc.enableNonRepudiationChecks, // check the signature too, not only where it came from
          ...(issuer.protocol === "http:" ? [oidc.allowInsecureRequests] : []),
        ],
        timeout: 10,
      },
    );
    const page = config.serverMetadata().authorization_endpoint;
    if (!page || !isSafeAddress(new URL(page))) throw new Error("no safe login page");
    known.set(key, { config, until: Date.now() + KNOWN_MINUTES * 60_000 });
    return config;
  } catch (err) {
    throw new LoginUnavailable("The app's login does not answer.", { cause: err });
  }
}

/** Where the login page is, so that our page may lead there and nowhere else. */
export async function loginPageOrigin(login: CustomerLogin, secret?: string): Promise<string> {
  const config = await configOf(login, secret);
  return new URL(config.serverMetadata().authorization_endpoint as string).origin;
}

/** `attempt` comes back in the answer, and says which of our pages it belongs to. */
export async function beginLogin(
  login: CustomerLogin,
  secret: string | undefined,
  o: { returnTo: string; attempt: string },
): Promise<Started> {
  const config = await configOf(login, secret);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = `${o.attempt}.${oidc.randomState()}`;
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: o.returnTo,
    scope: "openid",
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
    prompt: "login", // whoever sits at this computer now, not whoever signed in there last
  });
  return { url: url.href, state, remember: [state, nonce, verifier].join("~") };
}

/** Who signed in. Throws when anything about the answer is not right. */
export async function finishLogin(
  login: CustomerLogin,
  secret: string | undefined,
  o: { answer: URL; remembered: string },
): Promise<string> {
  const [expectedState, expectedNonce, pkceCodeVerifier] = o.remembered.split("~");
  if (!expectedState || !expectedNonce || !pkceCodeVerifier) {
    throw new Error("this login was not started in this browser");
  }
  const config = await configOf(login, secret);
  const tokens = await oidc.authorizationCodeGrant(config, o.answer, {
    expectedState,
    expectedNonce,
    pkceCodeVerifier,
  });
  const claims = tokens.claims();
  if (!claims) throw new Error("the app's login did not say who signed in");
  let id: unknown = claims[login.idField];
  if (id === undefined && config.serverMetadata().userinfo_endpoint) {
    // Some logins put it here only. It has to be about the same person.
    id = (await oidc.fetchUserInfo(config, tokens.access_token, claims.sub))[login.idField];
  }
  if (typeof id === "number" && Number.isSafeInteger(id)) id = String(id);
  if (typeof id !== "string" || !/^[^\p{Cc}]{1,200}$/u.test(id) || id !== id.trim()) {
    throw new Error(`the app's login gave no usable customer ID in the field "${login.idField}"`);
  }
  return id;
}
