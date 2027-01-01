/**
 * DEV-ONLY. How the demo's assistants get their passes: the way any AI assistant does.
 *
 * It starts from the MCP link alone, learns from it where to sign in, introduces itself, and sends
 * the person there. It never sees a password, and it knows who signed in only from what it is given
 * back. The passes are kept in memory, so they are gone when this program stops.
 */
import { createHash, randomBytes } from "node:crypto";
import { Refused } from "./refused.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("The demo assistant must never run in production.");
}

export type SignedIn = { pass: string; customerId: string };
export type Passes = {
  /** Who is signed in there, or null. Renews the pass when it is about to run out. */
  of: (app: string, slot: string) => Promise<SignedIn | null>;
  /** Where to send the person. */
  begin: (app: string, slot: string) => Promise<string>;
  /** For which app and customer somebody came back. Undefined for an answer nobody waits for. */
  waiting: (state: string) => { app: string; slot: string } | undefined;
  finish: (answer: URLSearchParams) => Promise<void>;
  forget: (app: string, slot: string) => Promise<void>;
};

type Service = { issuer: string; authorize: string; token: string; register: string; revoke: string };
type Kept = { service: Service; clientId: string; pass: string; renewal: string; until: number };
type Attempt = {
  app: string;
  slot: string;
  service: Service;
  clientId: string;
  verifier: string;
  since: number;
};

const ATTEMPT_MS = 20 * 60_000;
const SOON_MS = 30_000;
const text = () => randomBytes(32).toString("base64url");

async function read(res: Response): Promise<Record<string, string>> {
  return (await res.json().catch(() => ({}))) as Record<string, string>;
}

export function makePasses(o: {
  /** The MCP link of an app, as a customer would copy it. */
  linkOf: (app: string) => string;
  returnTo: string;
}): Passes {
  const kept = new Map<string, Kept>();
  const attempts = new Map<string, Attempt>();
  const renewing = new Map<string, Promise<Kept | undefined>>();
  const key = (app: string, slot: string) => `${app}/${slot}`;

  /** Asks the link without a pass. The refusal says where a pass comes from. */
  async function discover(link: string): Promise<{ service: Service; resource: string }> {
    const refused = await fetch(link, { method: "POST" });
    const where = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate") ?? "")?.[1];
    if (!where) throw new Refused(502, "The MCP link does not say where to sign in.");
    const about = (await read(await fetch(where))) as unknown as {
      resource: string;
      authorization_servers: string[];
    };
    const issuer = about.authorization_servers[0] ?? "";
    const how = await fetch(`${issuer}/.well-known/oauth-authorization-server`).catch(() => {
      throw new Refused(502, "The customers’ sign-in does not run. Start everything with: pnpm start:demo");
    });
    const said = await read(how);
    if (said.issuer !== issuer) throw new Refused(502, "The customers’ sign-in did not say who it is.");
    return {
      resource: about.resource,
      service: {
        issuer,
        authorize: said.authorization_endpoint ?? "",
        token: said.token_endpoint ?? "",
        register: said.registration_endpoint ?? "",
        revoke: said.revocation_endpoint ?? "",
      },
    };
  }
  async function ask(service: Service, clientId: string, body: Record<string, string>) {
    const res = await fetch(service.token, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...body }),
    });
    const said = await read(res);
    if (!res.ok || !said.access_token) return undefined;
    return {
      service,
      clientId,
      pass: said.access_token,
      renewal: said.refresh_token ?? "",
      until: Date.now() + Number(said.expires_in) * 1000,
    };
  }

  return {
    async of(app, slot) {
      const at = key(app, slot);
      let now = kept.get(at);
      if (now && now.until - Date.now() < SOON_MS) {
        // The page asks several things at once. One renewal is enough, and a second would look like theft.
        const old = now;
        const going =
          renewing.get(at) ??
          ask(old.service, old.clientId, { grant_type: "refresh_token", refresh_token: old.renewal }).finally(
            () => renewing.delete(at),
          );
        renewing.set(at, going);
        now = await going;
        if (kept.get(at) === old) {
          if (now) kept.set(at, now);
          else kept.delete(at);
        }
      }
      if (!now) return null;
      const claims = JSON.parse(Buffer.from(now.pass.split(".")[1] ?? "", "base64url").toString());
      return { pass: now.pass, customerId: String(claims.customer_id) };
    },

    async begin(app, slot) {
      for (const [state, a] of attempts) if (Date.now() - a.since > ATTEMPT_MS) attempts.delete(state);
      const { service, resource } = await discover(o.linkOf(app));
      const made = await read(
        await fetch(service.register, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Customer demo page",
            redirect_uris: [o.returnTo],
            token_endpoint_auth_method: "none",
          }),
        }),
      );
      if (!made.client_id) throw new Refused(502, "The customers’ sign-in did not accept the demo page.");
      const [state, verifier] = [text(), text()];
      attempts.set(state, { app, slot, service, clientId: made.client_id, verifier, since: Date.now() });
      const to = new URL(service.authorize);
      to.search = new URLSearchParams({
        response_type: "code",
        client_id: made.client_id,
        redirect_uri: o.returnTo,
        scope: "tools offline_access",
        resource,
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return to.href;
    },

    waiting: (state) => attempts.get(state),

    async finish(answer) {
      const state = answer.get("state") ?? "";
      const attempt = attempts.get(state);
      attempts.delete(state);
      if (!attempt || answer.get("iss") !== attempt.service.issuer) {
        throw new Refused(400, "That sign-in is not valid any more. Please try again.");
      }
      const code = answer.get("code");
      if (!code) throw new Refused(400, "Nobody was signed in.");
      const now = await ask(attempt.service, attempt.clientId, {
        grant_type: "authorization_code",
        code,
        redirect_uri: o.returnTo,
        code_verifier: attempt.verifier,
      });
      if (!now) throw new Refused(400, "That sign-in is not valid any more. Please try again.");
      await this.forget(attempt.app, attempt.slot);
      kept.set(key(attempt.app, attempt.slot), now);
    },

    async forget(app, slot) {
      const was = kept.get(key(app, slot));
      kept.delete(key(app, slot));
      if (!was) return;
      // Ends the connection at Gatehouse too. Without an answer it runs out by itself.
      await fetch(was.service.revoke, {
        method: "POST",
        body: new URLSearchParams({ client_id: was.clientId, token: was.renewal }),
      }).catch(() => {});
    },
  };
}
