import { createPublicKey, verify } from "node:crypto";

const publicKey = createPublicKey(process.env.PLATFORM_PUBLIC_PEM ?? "");

/** The customer a signed pass is about, or undefined when the pass is not valid. */
export async function customerFromPass(pass: string | undefined): Promise<string | undefined> {
  const [head, body, signature] = (pass ?? "").split(".");
  if (!head || !body || !signature) return undefined;
  const isSigned = verify(
    null,
    Buffer.from(`${head}.${body}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
  if (!isSigned) return undefined;
  const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  if (claims.aud !== "fastify-shop" || claims.exp * 1000 < Date.now()) return undefined;
  return claims.sub;
}
