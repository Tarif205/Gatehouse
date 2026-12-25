/**
 * The secret vault, behind one function.
 *
 * Slice 1 reads an env var; the real managed vault arrives when the cloud is chosen
 * (open item B2). Only this file changes then - blueprint section 11: Storage keeps the
 * NAME of a secret, never the secret, so the name travels and the value is fetched here.
 */
export async function getAppKey(secretName: string): Promise<string> {
  const value = process.env[secretName];
  if (!value) throw new Error(`secret ${secretName} is not available`);
  return value;
}

/**
 * The key we sign mode A identity tokens with (03 section 13), as a private JWK.
 * Same rule as the app key: Storage never holds it, this file fetches it, and there is
 * NO fallback - a missing key means calls fail rather than go out unsigned.
 */
export async function getIdentitySigningJwk(): Promise<string> {
  const value = process.env.IDENTITY_SIGNING_JWK;
  if (!value) throw new Error("secret IDENTITY_SIGNING_JWK is not available");
  return value;
}

/**
 * The key that seals confirmations (slice 6). At least 32 bytes, and the SAME key
 * everywhere a retry may land - a per-process random key would reject a confirmation the
 * moment a second instance served the second round.
 */
export async function getConfirmationSigningKey(): Promise<string> {
  const value = process.env.CONFIRMATION_SIGNING_KEY;
  if (!value) throw new Error("secret CONFIRMATION_SIGNING_KEY is not available");
  if (value.length < 32) throw new Error("CONFIRMATION_SIGNING_KEY must be at least 32 bytes");
  return value;
}

/** Exactly 32 random bytes as base64url. Strict, so a truncated or typed-in key is refused. */
function read32ByteKey(name: string): Buffer {
  const value = process.env[name];
  if (!value) throw new Error(`secret ${name} is not available`);
  const key = Buffer.from(value, "base64url");
  if (!/^[A-Za-z0-9_-]{43}$/.test(value) || key.length !== 32) {
    throw new Error(`${name} must be 32 random bytes in base64url`);
  }
  return key;
}

/** Hashes a call's inputs for the action record (record-protection.ts). */
export async function getInputFingerprintKey(): Promise<Buffer> {
  return read32ByteKey("INPUT_FINGERPRINT_KEY");
}

/** Encrypts the app's saved answer in the action record (record-protection.ts). */
export async function getSavedAnswerKey(): Promise<Buffer> {
  return read32ByteKey("SAVED_ANSWER_KEY");
}
