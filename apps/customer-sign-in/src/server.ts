/**
 * Where a customer lets their AI assistant use an app, and where the assistant gets its pass.
 *
 *   1  the assistant sends the customer here, for one link
 *   2  "Allow?": our page, for this assistant and this app. No password is asked here, ever
 *   3  the app's OWN login page says who the customer is
 *   4  the assistant gets a short pass for that one link, and renews it by itself
 *
 * The protocol is done by a maintained library (oidc-provider). What is ours is the question, the
 * app's login, and the list of connections, which the tool runtime looks at on every call.
 *
 * A pass says who the customer is. It gives no tool: that is decided in Gatehouse, on each call.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BlockList, isIP } from "node:net";
import { pathToFileURL } from "node:url";
import {
  appOfLink,
  type CustomerLogin,
  customerLoginSchema,
  customerSignInUrl,
  loginReturnUrl,
  loginSecretName,
  resolvePort,
  startListening,
} from "@packages/shared";
import Provider, { type Configuration, errors, type JWK } from "oidc-provider";
import postgres from "postgres";
import { beginLogin, finishLogin, LoginUnavailable, loginPageOrigin } from "./app-login.js";
import { askPage, sendPage, shownName, sorryPage } from "./pages.js";
import { cleanUp, makeStore, type Sql } from "./store.js";

const PASS_SECONDS = 10 * 60;
const ATTEMPT_SECONDS = 20 * 60;
/** After this the customer signs in again, however often the pass was renewed. */
const CONNECTION_SECONDS = 30 * 24 * 3600;
const LOGIN_COOKIE = "gatehouse_login";

type Project = { slug: string; name: string; contact: string | null; login: CustomerLogin | null };

/** Addresses inside a network. An assistant's description must not make us look there. */
const inside = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  inside.addSubnet(net, bits, "ipv4");
}
/** An address on the open internet. Of IPv6 only the part that is given out for that. */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !inside.check(ip, "ipv4");
  return isIP(ip) === 6 && /^[23]/.test(ip) && !/^(2001:0?:|2001::|2002:|2001:db8:)/i.test(ip);
}
const isThisComputer = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
/** Where an assistant may describe itself: on the open internet, at the usual port. */
export async function isPublicSite(
  address: string,
  find: (name: string) => Promise<{ address: string }[]> = (name) => lookup(name, { all: true }),
): Promise<boolean> {
  const url = new URL(address);
  if (url.port || isIP(url.hostname.replace(/^\[|\]$/g, ""))) return false;
  const found = await find(url.hostname).catch(() => []);
  return found.length > 0 && found.every((a) => isPublicAddress(a.address));
}

export function createCustomerSignIn(o: {
  sql: Sql;
  /** Signs the passes. A private RSA key. */
  key: JWK;
  env?: NodeJS.ProcessEnv;
  /** For tests, where an assistant describes itself on this computer. */
  mayLookAt?: (address: string) => Promise<boolean>;
}) {
  const { sql, env = process.env } = o;
  const issuer = customerSignInUrl(env);
  const isSecure = issuer.startsWith("https:");

  async function readProject(slug: string): Promise<Project | undefined> {
    const [p] = await sql`
      select slug, name, owner_contact, customer_login from project where slug = ${slug}`;
    if (!p) return undefined;
    const login = customerLoginSchema.safeParse(p.customer_login);
    return { slug: p.slug, name: p.name, contact: p.owner_contact, login: login.success ? login.data : null };
  }
  const secretOf = (slug: string) => env[loginSecretName(slug)]?.trim() || undefined;

  const configuration: Configuration = {
    adapter: makeStore(sql) as never,
    jwks: { keys: [o.key] },
    cookies: {
      keys: [createHash("sha256").update(`cookies ${o.key.d}`).digest("base64url")],
      short: { httpOnly: true, sameSite: "lax", signed: true, path: "/" },
    },
    features: {
      devInteractions: { enabled: false },
      // How an assistant introduces itself: with an address that describes it, or by asking for a number.
      clientIdMetadataDocument: {
        enabled: true,
        ack: "draft-03",
        allowFetch: (_ctx: unknown, id: string) => (o.mayLookAt ? o.mayLookAt(id) : isPublicSite(id)),
      },
      registration: { enabled: true },
      revocation: { enabled: true },
      rpInitiatedLogout: { enabled: false },
      userinfo: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => undefined as never,
        useGrantedResource: () => true,
        async getResourceServerInfo(_ctx, link) {
          const slug = appOfLink(link, env);
          if (!slug || !(await readProject(slug))) throw new errors.InvalidTarget();
          return {
            scope: "tools",
            audience: link,
            accessTokenFormat: "jwt",
            accessTokenTTL: PASS_SECONDS,
            jwt: { sign: { alg: "RS256" } },
          };
        },
      },
    } as Configuration["features"],
    scopes: ["openid", "offline_access"], // "tools" belongs to the link, above
    responseTypes: ["code"],
    pkce: { required: () => true },
    // A code sent over plain http can be read on the way. On this computer there is no way to read.
    extraClientMetadata: {
      properties: ["redirect_uris"],
      validator(_ctx, _name, value) {
        for (const address of Array.isArray(value) ? value : []) {
          const url = URL.canParse(address) ? new URL(address) : undefined;
          if (url?.protocol === "http:" && !isThisComputer(url))
            throw new errors.InvalidRedirectUri("use https, or an address on this computer");
        }
      },
    },
    clientAuthMethods: ["none"],
    clientDefaults: {
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    // Renewed every time. The whole still ends when the first one would have.
    issueRefreshToken: async () => true,
    rotateRefreshToken: true,
    expiresWithSession: async () => false,
    ttl: {
      AccessToken: PASS_SECONDS,
      AuthorizationCode: 60,
      Interaction: ATTEMPT_SECONDS,
      Session: ATTEMPT_SECONDS,
      Grant: CONNECTION_SECONDS,
      IdToken: PASS_SECONDS,
      RefreshToken: (ctx) => {
        const before = ctx.oidc.entities.RotatedRefreshToken;
        return before ? before.remainingTTL : CONNECTION_SECONDS;
      },
    },
    interactions: { url: (_ctx, i) => `/interaction/${i.uid}` },
    /** Asked before every renewal too, so a connection that was ended is not renewed. */
    async findAccount(_ctx, sub, token) {
      const grantId = (token as { grantId?: string } | undefined)?.grantId;
      if (grantId) {
        const [open] = await sql`
          update assistant_connection set last_used_at = now()
          where id = ${grantId} and ended_at is null and expires_at > now() returning id`;
        if (!open) return undefined;
      }
      return { accountId: sub, claims: async () => ({ sub }) };
    },
    async extraTokenClaims(_ctx, token) {
      const { grantId, accountId } = token as { grantId?: string; accountId?: string };
      return { connection: grantId, customer_id: accountId?.slice(accountId.indexOf(":") + 1) };
    },
    renderError(ctx, out) {
      sendPage(ctx.res, ctx.status, {
        title: "This did not work",
        body: sorryPage("This did not work", "Go back to your assistant and connect again."),
      });
      ctx.respond = false;
      if (out.error === "server_error") console.error("[customer-sign-in] server_error");
    },
  };
  const provider = new Provider(issuer, configuration);
  provider.proxy = isSecure; // online, a proxy in front of it speaks https
  provider.on("server_error", (_ctx, err) => console.error(`[customer-sign-in] ${err.message}`));
  provider.on("grant.revoked", (ctx: { oidc?: { route?: string } }, grantId: string) => {
    const by =
      ctx.oidc?.route === "revocation" ? "the assistant" : "Gatehouse, because a used pass came back";
    sql`update assistant_connection set ended_at = now(), ended_by = ${by}
      where id = ${grantId} and ended_at is null`.catch((err) =>
      console.error(`[customer-sign-in] ${err.code}`),
    );
  });
  const library = provider.callback();

  const sorry = (res: ServerResponse, status: number, title: string, text: string) =>
    sendPage(res, status, { title, body: sorryPage(title, text) });
  const expired = (res: ServerResponse) =>
    sorry(res, 400, "This page is not valid any more", "Go back to your assistant and connect again.");

  /** What the assistant asked for. Undefined when it is not one link of ours. */
  async function attemptOf(req: IncomingMessage, res: ServerResponse, uid: string) {
    const details = await provider.interactionDetails(req, res).catch(() => undefined);
    if (!details || details.uid !== uid) return undefined;
    const link = details.params.resource;
    const slug = typeof link === "string" ? appOfLink(link, env) : undefined;
    const project = slug ? await readProject(slug) : undefined;
    const client = await provider.Client.find(String(details.params.client_id));
    const goesTo = new URL(String(details.params.redirect_uri));
    return { details, link, project, client, goesTo };
  }
  const finish = (req: IncomingMessage, res: ServerResponse, result: object) =>
    provider.interactionFinished(req, res, result as never, { mergeWithLastSubmission: false });
  const loginCookie = (uid: string, value: string, seconds: number) =>
    `${LOGIN_COOKIE}=${value}; Path=/interaction/${uid}; Max-Age=${seconds}; HttpOnly; SameSite=Lax${isSecure ? "; Secure" : ""}`;

  async function pages(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    // The app's login sends everybody to this one address. The page it belongs to is in the answer.
    if (url.pathname === "/signed-in" && req.method === "GET") {
      const uid = /^([\w-]{10,60})\./.exec(url.searchParams.get("state") ?? "")?.[1];
      if (!uid) {
        expired(res);
        return true;
      }
      res.writeHead(303, {
        location: `/interaction/${uid}/signed-in${url.search}`,
        "cache-control": "no-store",
      });
      res.end();
      return true;
    }
    const at = /^\/interaction\/([\w-]{10,60})(?:\/(answer|signed-in))?$/.exec(url.pathname);
    if (!at) return false;
    const uid = at[1] as string;
    const attempt = await attemptOf(req, res, uid);
    if (!attempt?.client) {
      expired(res);
      return true;
    }
    const { details, link, project, client, goesTo } = attempt;
    if (!project) {
      await finish(req, res, { error: "invalid_target", error_description: "ask for one MCP link" });
      return true;
    }
    if (!project.login) {
      sorry(
        res,
        409,
        `${project.name} is not ready yet`,
        `Customers of ${project.name} cannot connect an assistant yet.${project.contact ? ` You can ask ${project.contact}.` : ""}`,
      );
      return true;
    }
    const { login } = project;
    const secret = secretOf(project.slug);
    const noLogin = () =>
      sorry(
        res,
        503,
        `${project.name}’s login does not answer`,
        "Nothing was connected. Please try again later.",
      );

    if (!at[2] && req.method === "GET") {
      const page = await loginPageOrigin(login, secret).catch((err) => {
        console.error(
          `[customer-sign-in] ${project.slug}: ${err.message} ${(err.cause as Error)?.message ?? ""}`,
        );
      });
      if (!page) {
        noLogin();
        return true;
      }
      const vouched = /^https:/.test(client.clientId) ? new URL(client.clientId).hostname : null;
      const isHere = isThisComputer(goesTo);
      const isWeb = goesTo.protocol === "https:" || goesTo.protocol === "http:";
      sendPage(res, 200, {
        title: `Use ${project.name} with your assistant?`,
        to: [page, isWeb ? goesTo.origin : goesTo.protocol],
        body: askPage({
          appName: project.name,
          assistant: shownName(client.clientName) || "An assistant without a name",
          vouched,
          goesTo: isHere ? "a program on this computer" : isWeb ? goesTo.host : "an app on this device",
          uid,
        }),
      });
      return true;
    }

    if (at[2] === "answer" && req.method === "POST") {
      // Only our own page may answer for the customer.
      if (req.headers.origin !== issuer) {
        expired(res);
        return true;
      }
      let raw = "";
      for await (const part of req) {
        raw += part;
        if (raw.length > 1000) break;
      }
      if (new URLSearchParams(raw).get("answer") !== "yes") {
        await finish(req, res, {
          error: "access_denied",
          error_description: "the customer did not allow it",
        });
        return true;
      }
      try {
        const { url: to, remember } = await beginLogin(login, secret, {
          returnTo: loginReturnUrl(env),
          attempt: uid,
        });
        res.writeHead(303, {
          location: to,
          "cache-control": "no-store",
          "set-cookie": loginCookie(uid, remember, ATTEMPT_SECONDS),
        });
        res.end();
      } catch (err) {
        if (!(err instanceof LoginUnavailable)) throw err;
        noLogin();
      }
      return true;
    }

    if (at[2] === "signed-in" && req.method === "GET") {
      const remembered =
        new RegExp(`(?:^|; )${LOGIN_COOKIE}=([^;]+)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
      // No cookie: nobody said yes on our page in this browser.
      if (!remembered) {
        expired(res);
        return true;
      }
      res.setHeader("set-cookie", loginCookie(uid, "", 0)); // an answer is looked at once
      let customerId: string;
      try {
        const answer = new URL(loginReturnUrl(env) + url.search);
        customerId = await finishLogin(login, secret, { answer, remembered });
      } catch (err) {
        console.error(`[customer-sign-in] ${project.slug}: a login was refused: ${(err as Error).message}`);
        await finish(req, res, { error: "access_denied", error_description: "the login did not work" });
        return true;
      }
      const accountId = `${project.slug}:${customerId}`;
      const grant = new provider.Grant({ accountId, clientId: client.clientId });
      const scope = String(details.params.scope ?? "");
      const ours = scope.split(" ").filter((s) => s === "openid" || s === "offline_access");
      if (ours.length > 0) grant.addOIDCScope(ours.join(" "));
      grant.addResourceScope(String(link), "tools");
      const grantId = await grant.save();
      // Not when the developer pointed the project at another login meanwhile.
      const [made] = await sql`
        insert into assistant_connection
          (id, project_slug, customer_id, client_id, client_name, vouched_by, expires_at)
        select ${grantId}, slug, ${customerId}, ${client.clientId}, ${shownName(client.clientName)},
          ${/^https:/.test(client.clientId) ? new URL(client.clientId).hostname : null},
          now() + make_interval(secs => ${CONNECTION_SECONDS})
        from project where slug = ${project.slug} and customer_login = ${sql.json(login)}
        returning id`;
      if (!made) {
        await finish(req, res, { error: "access_denied", error_description: "the login was changed" });
        return true;
      }
      await finish(req, res, { login: { accountId, remember: false }, consent: { grantId } });
      return true;
    }
    res.writeHead(405).end();
    return true;
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", issuer);
      if (url.pathname === "/health") return void res.end("ok");
      // Another name for this computer, which somebody else may control.
      if (req.headers.host !== new URL(issuer).host) return void res.writeHead(421).end();
      // Nobody stays signed in here. Otherwise the next person at this computer, or the next app,
      // would be taken for the customer who signed in last.
      req.headers.cookie = (req.headers.cookie ?? "")
        .split("; ")
        .filter((c) => !c.startsWith("_session"))
        .join("; ");
      if (await pages(req, res, url)) return;
      // An assistant that does not say what it wants, wants the tools: there is nothing else here.
      if (url.pathname === "/auth" && req.method === "GET" && !url.searchParams.get("scope")) {
        url.searchParams.set("scope", "tools");
        req.url = url.pathname + url.search;
      }
      await library(req, res);
    } catch (err) {
      console.error(`[customer-sign-in] ${(err as Error).message}`);
      if (!res.headersSent)
        sorry(res, 500, "This did not work", "Go back to your assistant and connect again.");
      else res.end();
    }
  });
}

export function signingKey(env: NodeJS.ProcessEnv = process.env): JWK {
  if (!env.CUSTOMER_SIGN_IN_KEY) {
    throw new Error("CUSTOMER_SIGN_IN_KEY is empty in .env. Run: pnpm accounts:setup");
  }
  try {
    const key = JSON.parse(Buffer.from(env.CUSTOMER_SIGN_IN_KEY, "base64url").toString()) as JWK;
    if (key.kty === "RSA" && key.d && key.n && key.n.length >= 340) return key;
  } catch {
    // said below, without repeating it
  }
  throw new Error("CUSTOMER_SIGN_IN_KEY in .env cannot be read. Empty it, and run: pnpm accounts:setup");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { port, from } = resolvePort({ fallbackEnvName: "CUSTOMER_SIGN_IN_PORT", default: 8423 });
    console.log(`[customer-sign-in] port ${port} (from ${from})`);
    const sql = postgres(process.env.DATABASE_URL ?? "", { max: 5, onnotice: () => {} });
    const clean = () =>
      cleanUp(sql).catch((err) => console.error(`[customer-sign-in] could not clean up: ${err.code}`));
    void clean();
    setInterval(clean, 3600_000).unref();
    await startListening(createCustomerSignIn({ sql, key: signingKey() }), {
      port,
      envName: "CUSTOMER_SIGN_IN_PORT",
      label: "customer-sign-in",
      onReady: (p) => console.log(`[customer-sign-in] for customers: http://localhost:${p}`),
    });
  } catch (err) {
    console.error(`\n${(err as Error).message}\n`);
    process.exit(1);
  }
}
