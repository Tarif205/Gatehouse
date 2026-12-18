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
