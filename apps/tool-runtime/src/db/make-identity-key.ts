/**
 * Local setup helper: prints a fresh identity signing key for `.env`.
 *
 * Run `pnpm --filter @apps/tool-runtime keygen` and paste the line it prints. In the real
 * deployment the key lives in the managed vault (open item B2) and this is never used.
 */
import { pathToFileURL } from "node:url";
import { generateIdentityKeyPair } from "../identity-token.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { privateJwk, publicJwk } = await generateIdentityKeyPair();
  console.log(`IDENTITY_SIGNING_JWK=${JSON.stringify(privateJwk)}`);
  console.log(`\n# The public half, which apps verify against (also served at /.well-known/jwks.json):`);
  console.log(`# ${JSON.stringify(publicJwk)}`);
}
