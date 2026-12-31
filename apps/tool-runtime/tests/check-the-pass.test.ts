/**
 * The code on the website's "Check the pass" page, run as a developer would run it.
 *
 * What these tests prove:
 *   - the very lines shown accept the pass the runtime sends, and give the app the customer's ID
 *   - they refuse a missing, forged or expired pass, and one for another app or from another sender
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { importJWK, SignJWT } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import { checkThePass } from "../../dashboard/src/pass-example.js";
import { generateIdentityKeyPair, mintIdentityToken } from "../src/identity-token.js";
import { IDENTITY_KEYS, runtime } from "./helpers.js";

type Request = { headers: Record<string, string | undefined>; customerId?: string };
type Check = (req: Request, res: object, next: () => void) => Promise<unknown>;
const AUDIENCE = 'my-"shop"'; // a name with quotes must not break the code
let rt: ReturnType<typeof runtime>;
let keys: Server;
let folder: string;
let requireCustomer: Check;

beforeAll(async () => {
  rt = runtime();
  keys = createServer(async (_req, res) => {
    const answer = await rt.fetchHandler(new Request("http://localhost/.well-known/jwks.json"));
    res.setHeader("content-type", "application/json");
    res.end(await answer.text());
  }).listen(0, "127.0.0.1");
  await new Promise((r) => keys.once("listening", r));
  const code = checkThePass({
    header: "X-Platform-Identity",
    audience: AUDIENCE,
    issuer: "https://platform.local",
    keys: `http://127.0.0.1:${(keys.address() as AddressInfo).port}/.well-known/jwks.json`,
  });
  folder = await mkdtemp(join(tmpdir(), "gatehouse-pass-"));
  const file = join(folder, "check.mjs");
  const jose = pathToFileURL(createRequire(import.meta.url).resolve("jose")).href;
  expect(code).toContain('from "jose"');
  await writeFile(file, code.replace('from "jose"', `from ${JSON.stringify(jose)}`));
  ({ requireCustomer } = await import(/* @vite-ignore */ pathToFileURL(file).href));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await new Promise((r) => keys.close(r));
  await rt.close();
  await rt.sql.end();
});

async function check(pass?: string) {
  const req: Request = { headers: { "x-platform-identity": pass } };
  let status = 0;
  let passed = false;
  const res = { status: (n: number) => ({ json: () => (status = n) }) };
  await requireCustomer(req, res, () => {
    passed = true;
  });
  return { passed, status, customer: req.customerId };
}
const REFUSED = { passed: false, status: 401, customer: undefined };
const mint = (over: object = {}) =>
  mintIdentityToken({ customerId: "alice", audience: AUDIENCE, ttlSeconds: 60, ...over });

it("accepts the pass the runtime sends, and knows the customer", async () => {
  expect(await check(await mint())).toEqual({ passed: true, status: 0, customer: "alice" });
});
it.each([
  ["for another app", { audience: "other" }],
  ["from another sender", { issuer: "https://evil.example" }],
  ["that is over", { ttlSeconds: -5 }],
])("refuses a pass %s", async (_name, over) => {
  expect(await check(await mint(over))).toEqual(REFUSED);
});
it("refuses a call without a pass, or with anything else", async () => {
  for (const pass of [undefined, "", "alice", `${await mint()}x`]) expect(await check(pass)).toEqual(REFUSED);
});
it("refuses a pass somebody else signed, under the same key name", async () => {
  const { privateJwk } = await generateIdentityKeyPair(IDENTITY_KEYS.publicJwk.kid);
  const forged = await sign(await importJWK(privateJwk, "EdDSA"), (t) =>
    t.setSubject("alice").setExpirationTime("1m"),
  );
  expect(await check(forged)).toEqual(REFUSED);
});
it("refuses a pass that names nobody, or never ends", async () => {
  const key = await importJWK(IDENTITY_KEYS.privateJwk, "EdDSA");
  expect(await check(await sign(key, (t) => t.setExpirationTime("1m")))).toEqual(REFUSED);
  expect(await check(await sign(key, (t) => t.setSubject("alice")))).toEqual(REFUSED);
  const both = await sign(key, (t) => t.setSubject("alice").setExpirationTime("1m"));
  expect((await check(both)).passed).toBe(true); // so it was those, and not the way it is made here
});

function sign(key: Parameters<SignJWT["sign"]>[0], more: (t: SignJWT) => SignJWT) {
  const token = new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: IDENTITY_KEYS.publicJwk.kid as string })
    .setAudience(AUDIENCE)
    .setIssuer("https://platform.local");
  return more(token).sign(key);
}
