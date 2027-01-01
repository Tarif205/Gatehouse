/**
 * Signing in at the developers' own list of accounts (OpenID Connect, with PKCE).
 *
 * The password is typed there and never reaches Gatehouse. What comes back is checked by a
 * maintained library: who signed it, that it is for this website, and that it answers the question
 * this browser asked. An account from any other list, such as an app's customers, fails all three.
 */
import * as oidc from "openid-client";

const CLIENT_ID = "gatehouse-website";
const ON_THIS_COMPUTER = new Set(["localhost", "127.0.0.1", "[::1]"]);

export type Account = { issuer: string; subject: string; username: string; name: string };
/** `idToken` is needed once more, to sign out there too. */
export type SignedIn = { account: Account; idToken: string };
export type SignIn = {
  /** The website's own address, without a slash at the end. */
  website: string;
  /** Where to send the browser, and what it must bring back. */
  begin(): Promise<{ url: string; remember: string }>;
  finish(pathAndQuery: string, remembered: string): Promise<SignedIn>;
  signOutUrl(idToken: string): Promise<string>;
};
/** The list of accounts does not answer. Nothing is wrong with the person's own attempt. */
export class SignInUnavailable extends Error {}

/** Only https, except on this computer: what passes here decides who somebody is. */
function address(env: NodeJS.ProcessEnv, name: string): URL {
  const value = env[name];
  if (!value) throw new Error(`${name} is empty in .env. Run: pnpm accounts:setup`);
  const url = new URL(value);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ON_THIS_COMPUTER.has(url.hostname))) {
    throw new Error(`${name} must start with https://. Only an address on this computer may use http://.`);
  }
  return url;
}

export function signInFromEnv(env: NodeJS.ProcessEnv = process.env): SignIn {
  const website = address(env, "GATEHOUSE_URL").origin;
  const issuer = address(env, "DEVELOPER_SIGN_IN_URL");
  const secret = env.DEVELOPER_SIGN_IN_SECRET;
  if (!secret) throw new Error("DEVELOPER_SIGN_IN_SECRET is empty in .env. Run: pnpm accounts:setup");

  let known: oidc.Configuration | undefined;
  /** Asked when first needed, and again after a failure: Keycloak may start later than we do. */
  async function config() {
    if (known) return known;
    try {
      known = await oidc.discovery(issuer, CLIENT_ID, secret, undefined, {
        execute: [
          oidc.enableNonRepudiationChecks, // check the signature too, not only where it came from
          ...(issuer.protocol === "http:" ? [oidc.allowInsecureRequests] : []),
        ],
        timeout: 10,
      });
    } catch (err) {
      throw new SignInUnavailable("The sign-in service does not answer.", { cause: err });
    }
    return known;
  }

  return {
    website,
    async begin() {
      const to = await config();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(to, {
        redirect_uri: `${website}/auth/callback`,
        scope: "openid profile",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      return { url: url.href, remember: [state, nonce, verifier].join(".") };
    },
    async finish(pathAndQuery, remembered) {
      const [expectedState, expectedNonce, pkceCodeVerifier] = remembered.split(".");
      if (!expectedState || !expectedNonce || !pkceCodeVerifier) {
        throw new Error("This sign-in was not started in this browser.");
      }
      const tokens = await oidc.authorizationCodeGrant(await config(), new URL(pathAndQuery, website), {
        expectedState,
        expectedNonce,
        pkceCodeVerifier,
      });
      const claims = tokens.claims();
      const username = claims?.preferred_username;
      if (
        !claims ||
        !tokens.id_token ||
        typeof username !== "string" ||
        !/^[^\p{Cc}]{1,100}$/u.test(username)
      ) {
        throw new Error("The sign-in service did not say whose account it is.");
      }
      const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : username;
      return {
        account: { issuer: claims.iss, subject: claims.sub, username, name },
        idToken: tokens.id_token,
      };
    },
    async signOutUrl(idToken) {
      return oidc.buildEndSessionUrl(await config(), {
        id_token_hint: idToken,
        post_logout_redirect_uri: `${website}/login`,
      }).href;
    },
  };
}
