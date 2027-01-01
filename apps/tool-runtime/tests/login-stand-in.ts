/**
 * DEV-ONLY. A stand-in for an app's own login, on this computer, for tests. It can be made to answer
 * wrongly. Its keys are made anew each time.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";

if (process.env.NODE_ENV === "production") throw new Error("the stand-in for a login is for tests only");

export async function standInLogin() {
  const keys = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "1", alg: "RS256", use: "sig" };
  const world = {
    issuer: "",
    clientId: "gatehouse",
    /** Who types their password there. */
    person: "alice",
    isDown: false,
    /** Where its login page is, when that is somewhere else. */
    page: undefined as undefined | string,
    /** What the next answer says, over the right one. */
    wrong: {} as { claims?: JWTPayload; key?: "other"; none?: true },
    /** What the page with more about a person says. Without it there is no such page. */
    more: undefined as undefined | Record<string, unknown>,
    /** How often somebody was asked to sign in, and what came with it. */
    asked: [] as URLSearchParams[],
    /** What came with each code. */
    sent: [] as { body: URLSearchParams; authorization?: string }[],
    close: () => new Promise((r) => server.close(r)),
  };
  const nonces = new Map<string, { nonce: string; person: string }>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", world.issuer);
    const reply = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (world.isDown) return reply({}, 503);
    if (url.pathname === "/.well-known/openid-configuration") {
      return reply({
        issuer: world.issuer,
        authorization_endpoint: world.page ?? `${world.issuer}/login`,
        token_endpoint: `${world.issuer}/token`,
        jwks_uri: `${world.issuer}/keys`,
        userinfo_endpoint: `${world.issuer}/more`,
        response_types_supported: ["code"],
        id_token_signing_alg_values_supported: ["RS256"],
      });
    }
    if (url.pathname === "/keys") return reply({ keys: [jwk] });
    if (url.pathname === "/more") return reply(world.more ?? {}, world.more ? 200 : 404);
    if (url.pathname === "/login") {
      world.asked.push(url.searchParams);
      const code = `code-${world.asked.length}`;
      nonces.set(code, { nonce: url.searchParams.get("nonce") ?? "", person: world.person });
      const back = new URL(url.searchParams.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      back.searchParams.set("iss", world.issuer);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    let raw = "";
    for await (const part of req) raw += part;
    const body = new URLSearchParams(raw);
    world.sent.push({ body, authorization: req.headers.authorization });
    const known = nonces.get(body.get("code") ?? "");
    if (!known) return reply({ error: "invalid_grant" }, 400);
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: world.issuer,
      aud: world.clientId,
      sub: `number-of-${known.person}`,
      customer_id: known.person,
      nonce: known.nonce,
      iat: now,
      exp: now + 60,
      ...world.wrong.claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "1" })
      .sign((world.wrong.key === "other" ? other : keys).privateKey);
    return reply({
      access_token: "a",
      token_type: "Bearer",
      ...(!world.wrong.none && { id_token: idToken }),
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  world.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return world;
}
export type StandInLogin = Awaited<ReturnType<typeof standInLogin>>;
