/**
 * Mode A: the signed identity token.
 *
 * We mint a short-lived token that says "this is customer X, for app Y" and sign it with
 * OUR key. The app verifies it against our published public key
 * (`/.well-known/jwks.json`), so the app trusts the signature rather than the network.
 * A plain header can be forged by anything on the path; a signature cannot.
 *
 * Nothing here knows what any app does. Audience and lifetime come from the record.
 */
import { passIssuer } from "@packages/shared";
import { type CryptoKey, exportJWK, importJWK, type JWK, type KeyObject, SignJWT } from "jose";
import { getIdentitySigningJwk } from "./vault.js";

const ALG = "EdDSA";

/** Parsed once per process: importing a key is slow and the key does not change. */
let cached: { priv: KeyObject | CryptoKey; publicJwk: JWK & { kid: string } } | undefined;

async function loadKey() {
  if (cached) return cached;
  const jwk = JSON.parse(await getIdentitySigningJwk()) as JWK;
  if (!jwk.d) throw new Error("identity signing key is not a private key");
  const priv = (await importJWK(jwk, ALG)) as KeyObject | CryptoKey;
  // The public half is the private JWK without the private parts.
  const { d: _d, ...pub } = jwk;
  const publicJwk = { ...pub, alg: ALG, use: "sig", kid: jwk.kid ?? "identity-1" } as JWK & { kid: string };
  cached = { priv, publicJwk };
  return cached;
}

/** For tests and key rotation: forget the parsed key so the next call re-reads it. */
export function forgetIdentityKey() {
  cached = undefined;
}

/** The public key, in the shape `/.well-known/jwks.json` serves. */
export async function identityJwks(): Promise<{ keys: JWK[] }> {
  const { publicJwk } = await loadKey();
  return { keys: [publicJwk] };
}

export async function mintIdentityToken(args: {
  customerId: string;
  audience: string;
  ttlSeconds: number;
  issuer?: string;
}): Promise<string> {
  const { priv, publicJwk } = await loadKey();
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({})
    .setProtectedHeader({ alg: ALG, kid: publicJwk.kid, typ: "JWT" })
    .setSubject(args.customerId)
    .setAudience(args.audience)
    .setIssuer(args.issuer ?? passIssuer())
    .setIssuedAt(now)
    .setExpirationTime(now + args.ttlSeconds)
    .sign(priv);
}

/** Dev helper: make a fresh Ed25519 pair, used by local setup and tests. Never in product code paths. */
export async function generateIdentityKeyPair(kid = "identity-1") {
  const { generateKeyPair } = await import("jose");
  const { privateKey, publicKey } = await generateKeyPair(ALG, { extractable: true });
  const priv = { ...(await exportJWK(privateKey)), alg: ALG, kid };
  const pub = { ...(await exportJWK(publicKey)), alg: ALG, kid, use: "sig" };
  return { privateJwk: priv as JWK, publicJwk: pub as JWK };
}
