/**
 * Slice 18. Who may open the website's API, and whose project it is.
 *
 * Two parts. First the rules of the API, with sessions made straight in the database. Then signing
 * in itself, against a stand-in for the sign-in service that can be made to answer wrongly.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { giveProjects } from "../../request-handler/src/give-projects.js";
import { mayUseGithub } from "../../request-handler/src/github-source.js";
import { makeSql, type Sql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { SESSION_COOKIE, SIGN_IN_COOKIE } from "../../request-handler/src/sessions.js";
import { signInFromEnv } from "../../request-handler/src/sign-in.js";
import { noSignIn, signedInAs } from "../../request-handler/tests/signed-in.js";
import { missingValues } from "../../../fixtures/assistant/src/setup-accounts.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";

const WEBSITE = "http://127.0.0.1:5173";
const ISSUER = "http://tests";
const JSON_TYPE = { "content-type": "application/json" };
const NEW = {
  name: "Omar's Shop",
  address: "https://api.example.com",
  contact: "support@example.com",
  policy: "Customers see only their own orders.",
};
let sql: Sql;
let api: Server;
let base: string;
let sara: string;
let omar: string;
let asked = 0; // how often GitHub would have been asked

const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
async function clear() {
  await sql`update project set owner_id = null`;
  await sql`delete from project_change where project_slug = 'omars-shop'`;
  await sql`delete from access_group_change where project_slug = 'omars-shop'`;
  await sql`delete from access_group where project_slug = 'omars-shop'`;
  await sql`delete from version where project_slug = 'omars-shop'`;
  await sql`delete from project where slug = 'omars-shop'`;
  await sql`delete from developer where issuer = ${ISSUER}`;
}
beforeAll(async () => {
  await push();
  await seed();
  sql = makeSql();
  api = createAccessApi(sql, noSignIn, () => {
    asked++;
    return undefined;
  });
  base = await listen(api);
});
beforeEach(async () => {
  await clear();
  sara = await signedInAs(sql, "sara", ISSUER);
  omar = await signedInAs(sql, "omar", ISSUER);
  await sql`update project set owner_id = (select id from developer where username = 'sara' and issuer = ${ISSUER})
    where slug = 'helpdesk'`;
});
afterAll(async () => {
  await clear();
  api.close();
  await sql.end();
});

async function call(path: string, o: { as?: string; body?: object } = {}) {
  const res = await fetch(base + path, {
    method: o.body ? "POST" : "GET",
    headers: { ...(o.body && JSON_TYPE), ...(o.as && { cookie: o.as }) },
    body: o.body && JSON.stringify(o.body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
}

/** Every address of a project, as [address, and a body when it changes something]. */
const V = "ver_helpdesk_1";
const ADDRESSES: [path: string, body?: object][] = [
  ["settings"],
  ["settings", { ...NEW }],
  ["identity", { type: "signed_token", header: "X-Who", audience: "a", appChecks: true }],
  ["github"],
  ["github/connect", { repositoryId: "1", branch: "main" }],
  ["github/disconnect", {}],
  ["dashboard"],
  ["analyses"],
  ["analyses", {}],
  ["analyses/1/review"],
  ["analyses/1/retry", {}],
  ["analyses/1/not-secrets", { ids: [0], reason: "x" }],
  ["analyses/1/publish", { ticked: [], comparedWith: null, confirmedChanges: [], takenAway: [] }],
  ["proposals/x/keep-wording", { comparedWith: V }],
  ["proposals/x/decision", { decision: "reject" }],
  [`versions/${V}/review`],
  [`versions/${V}/choices`],
  [`versions/${V}/access`],
  [`versions/${V}/access`, { customerId: "omar", toolName: "create_ticket", allowed: true }],
  [`versions/${V}/prepare`, {}],
  [`versions/${V}/confirm`, { toolName: "create_ticket" }],
  [`versions/${V}/publish`, {}],
  ["rollback", {}],
  ["access"],
  ["access", { customerId: "omar", toolName: "create_ticket", allowed: true }],
  ["access/choices"],
  ["access/choices", { toolName: "create_ticket", to: {}, was: {} }],
  ["access/history"],
  ["access/changes"],
  ["access/groups", { kind: "plan", name: "Pro", members: [] }],
  ["access/groups/x/delete", {}],
  ["anything-else"],
];
/** Everything that one of these could have changed. */
const everything = async () => ({
  project: await sql`select * from project where slug = 'helpdesk'`,
  access: await sql`select * from access_setting order by id`,
  rules: await sql`select * from access_rule order by version_id, tool_name`,
  groups: await sql`select * from access_group order by id`,
  versions: await sql`select * from version order by id`,
  changes: await sql`select count(*) from project_change`,
  jobs: await sql`select count(*) from job`,
});

describe("without signing in", () => {
  it.each(ADDRESSES)("nothing is shown or changed at %s %j", async (path, body) => {
    const before = await everything();
    for (const as of [undefined, `${SESSION_COOKIE}=`, `${SESSION_COOKIE}=made-up`, "other=1"]) {
      expect(await call(`/projects/helpdesk/${path}`, { as, body })).toMatchObject({
        status: 401,
        body: { error: "Sign in first." },
      });
    }
    expect(await everything()).toEqual(before);
  });

  it("there is no list of projects, no new project, and no name", async () => {
    expect((await call("/projects/")).status).toBe(401);
    expect((await call("/projects/", { body: { ...NEW, slug: "omars-shop" } })).status).toBe(401);
    expect((await call("/auth/me")).status).toBe(401);
    expect((await call("/something")).status).toBe(401);
    expect(await sql`select 1 from project where slug = 'omars-shop'`).toHaveLength(0);
  });

  it("a session that ended or ran out is worth nothing", async () => {
    expect((await call("/auth/me", { as: sara })).body).toEqual({ username: "sara", name: "sara" });
    await sql`update developer_session set expires_at = now() - interval '1 second'`;
    expect((await call("/auth/me", { as: sara })).status).toBe(401);
    expect((await call("/projects/helpdesk/settings", { as: sara })).status).toBe(401);
  });

  it("the database does not hold what the browser holds", async () => {
    const token = sara.split("=")[1] as string;
    expect(token.length).toBeGreaterThan(40);
    const rows = await sql`select * from developer_session`;
    expect(JSON.stringify(rows)).not.toContain(token);
    const [s] = await sql`select token_hash from developer_session limit 1`;
    expect((await call("/auth/me", { as: `${SESSION_COOKIE}=${s?.token_hash}` })).status).toBe(401);
  });

  it("answers are not kept by the browser for the next person", async () => {
    const { headers } = await call("/projects/helpdesk/settings", { as: sara });
    expect(headers.get("cache-control")).toBe("no-store");
  });
});

describe("somebody else's project", () => {
  it.each(ADDRESSES)("looks as if it does not exist at %s %j", async (path, body) => {
    const before = await everything();
    const theirs = await call(`/projects/helpdesk/${path}`, { as: omar, body });
    const missing = await call(`/projects/no-such-project/${path}`, { as: omar, body });
    expect(theirs).toMatchObject({ status: 404, body: { error: "Project not found" } });
    expect(theirs.body).toEqual(missing.body);
    expect(missing.status).toBe(404);
    expect(await everything()).toEqual(before);
  });

  it("is in nobody's list but the owner's, and one without an owner is in no list", async () => {
    const slugs = async (as: string) =>
      (await call("/projects/", { as })).body.projects.map((p: { slug: string }) => p.slug);
    expect(await slugs(sara)).toEqual(["helpdesk"]);
    expect(await slugs(omar)).toEqual([]);
    await sql`update project set owner_id = null where slug = 'helpdesk'`;
    expect(await slugs(sara)).toEqual([]);
    expect((await call("/projects/helpdesk/settings", { as: sara })).status).toBe(404);
  });

  it("a new project belongs to whoever made it", async () => {
    const made = await call("/projects/", { as: omar, body: { ...NEW, slug: "omars-shop", by: "sara" } });
    expect(made.status).toBe(201);
    const settings = await call("/projects/omars-shop/settings", { as: omar });
    expect(settings.body.changed.by).toBe("omar");
    expect((await call("/projects/omars-shop/settings", { as: sara })).status).toBe(404);
  });

  it("the number of its version or group does not work through one's own project either", async () => {
    await call("/projects/", { as: omar, body: { ...NEW, slug: "omars-shop" } });
    const made = await call("/projects/helpdesk/access/groups", {
      as: sara,
      body: { kind: "plan", name: "Sign-in test", members: ["carol"] },
    });
    expect(made.status).toBe(200);
    const before = await everything();
    const mine = (path: string, body?: object) => call(`/projects/omars-shop/${path}`, { as: omar, body });
    expect((await mine(`versions/${V}/access`)).body).toEqual({ access: [] });
    expect((await mine(`versions/${V}/review`)).status).toBe(404);
    expect((await mine(`versions/${V}/choices`)).body.tools).toEqual([]);
    const set = { customerId: "omar", toolName: "create_ticket", allowed: true };
    expect((await mine(`versions/${V}/access`, set)).body.error).toBe("no such version for this app");
    expect((await mine(`versions/${V}/prepare`, {})).status).toBe(409);
    expect((await mine(`versions/${V}/confirm`, { toolName: "create_ticket" })).status).toBe(409);
    expect((await mine(`versions/${V}/publish`, {})).status).toBe(409);
    expect((await mine(`access/groups/${made.body.id}/delete`, {})).status).toBe(409);
    expect(await everything()).toEqual(before);
    await sql`delete from access_group where id = ${made.body.id}`;
  });

  it("the owner sees the customers of that same version", async () => {
    const { body } = await call(`/projects/helpdesk/versions/${V}/access`, { as: sara });
    expect(body.access.length).toBeGreaterThan(0);
  });
});

it("records keep the account, also where no screen shows the name right away", async () => {
  await call("/projects/", { as: omar, body: { ...NEW, slug: "omars-shop" } });
  await sql`update project set source_kind = 'github', source_repo = 'omar/shop', source_repo_id = '1',
    source_ref = 'main' where slug = 'omars-shop'`;
  const mine = (path: string, body: object) => call(`/projects/omars-shop/${path}`, { as: omar, body });
  expect((await mine("github/disconnect", { by: "sara" })).status).toBe(200);
  const made = await mine("access/groups", { kind: "plan", name: "Pro", members: ["x"], by: "sara" });
  expect((await mine(`access/groups/${made.body.id}/delete`, { by: "sara" })).status).toBe(200);
  const people = await sql`
    select changed_by from project_change where project_slug = 'omars-shop' union all
    select changed_by from access_group_change where project_slug = 'omars-shop'`;
  expect(people.map((p) => p.changed_by)).toEqual(["omar", "omar", "omar", "omar"]);

  const set = { customerId: "sign-in-test", toolName: "create_ticket", allowed: true, changedBy: "omar" };
  const path = `/projects/helpdesk/versions/${V}/access`;
  expect((await call(path, { as: sara, body: set })).status).toBe(200);
  const rows = await sql`select changed_by from access_change where customer_id = 'sign-in-test'`;
  expect(rows.map((r) => r.changed_by)).toEqual(["sara"]);
  await sql`delete from access_change where customer_id = 'sign-in-test'`;
  await sql`delete from access_setting where customer_id = 'sign-in-test'`;
});

describe("the one GitHub App", () => {
  it("is only for the developer it belongs to, and for nobody until a name is set", async () => {
    expect(mayUseGithub("sara", "sara")).toBe(true);
    for (const owner of ["", "Sara", "omar", undefined]) {
      delete process.env.GITHUB_APP_DEVELOPER;
      expect(mayUseGithub("sara", owner)).toBe(false);
    }
  });

  it("GitHub is not even asked for anybody else", async () => {
    process.env.GITHUB_APP_DEVELOPER = "sara";
    try {
      await call("/projects/", { as: omar, body: { ...NEW, slug: "omars-shop" } });
      asked = 0;
      expect((await call("/projects/omars-shop/github", { as: omar })).body).toEqual({ state: "not-yours" });
      const connect = { repositoryId: "1", branch: "main" };
      const tried = await call("/projects/omars-shop/github/connect", { as: omar, body: connect });
      expect(tried).toMatchObject({
        status: 409,
        body: { error: expect.stringContaining("another developer") },
      });
      expect(asked).toBe(0);
      expect((await call("/projects/helpdesk/github", { as: sara })).body).toEqual({ state: "none" });
      expect(asked).toBe(1);
    } finally {
      delete process.env.GITHUB_APP_DEVELOPER;
    }
  });
});

describe("the command that gives projects away", () => {
  const owner = async () =>
    (
      await sql`select d.username from project p left join developer d on d.id = p.owner_id
      where p.slug = 'helpdesk'`
    )[0]?.username;

  it("gives the ones without an owner, writes it down, and never takes one from somebody", async () => {
    expect(await giveProjects(sql, ISSUER, "omar")).not.toContain("helpdesk");
    expect(await owner()).toBe("sara");
    await sql`update project set owner_id = null where slug = 'helpdesk'`;
    expect(await giveProjects(sql, ISSUER, "omar")).toEqual(["helpdesk"]);
    expect(await owner()).toBe("omar");
    const [change] = await sql`select changed_by, changes from project_change order by id desc limit 1`;
    expect(change).toEqual({
      changed_by: "the command projects:give",
      changes: { owner: { from: null, to: "omar" } },
    });
    await sql`delete from project_change where changed_by = 'the command projects:give'`;
  });

  it("needs somebody who signed in, at the sign-in service that is used now", async () => {
    await sql`update project set owner_id = null where slug = 'helpdesk'`;
    await expect(giveProjects(sql, ISSUER, "alice")).rejects.toThrow("has not signed in");
    await expect(giveProjects(sql, "http://elsewhere", "sara")).rejects.toThrow("has not signed in");
    expect(await owner()).toBeNull();
  });
});

it("the setup fills what is empty, each time with another value, and never what is there", () => {
  const first = missingValues({});
  const passwords = Object.entries(first).filter(([name]) => /PASSWORD|SECRET/.test(name));
  expect(passwords).toHaveLength(7);
  expect(new Set(passwords.map(([, v]) => v)).size).toBe(7);
  for (const [name, v] of passwords) expect(v.length, name).toBeGreaterThanOrEqual(12);
  expect(missingValues(first)).toEqual({});
  const { SARA_PASSWORD, ...others } = first;
  expect(Object.keys(missingValues({ ...others, SARA_PASSWORD: "" }))).toEqual(["SARA_PASSWORD"]);
  expect(SARA_PASSWORD).toBeTruthy();
});

// --- signing in itself -----------------------------------------------------------------------------

describe("signing in", () => {
  let service: Server; // the stand-in for Keycloak
  let at: string;
  let website: Server;
  let here: string;
  let keys: Awaited<ReturnType<typeof generateKeyPair>>;
  let other: typeof keys;
  /** What the next answer says, over the right one. */
  let wrong: { claims?: JWTPayload; key?: "other"; none?: true } = {};
  let nonce = "";
  let sent = new URLSearchParams();
  let isDown = false;

  beforeAll(async () => {
    keys = await generateKeyPair("RS256");
    other = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(keys.publicKey)), kid: "1", alg: "RS256", use: "sig" };
    service = createServer(async (req, res) => {
      const reply = (body: unknown, status = 200) => {
        res.writeHead(status, JSON_TYPE);
        res.end(JSON.stringify(body));
      };
      if (isDown) return reply({}, 503);
      if (req.url?.endsWith("/.well-known/openid-configuration")) {
        return reply({
          issuer: `${at}/realms/gatehouse`,
          authorization_endpoint: `${at}/authorize`,
          token_endpoint: `${at}/token`,
          jwks_uri: `${at}/keys`,
          end_session_endpoint: `${at}/logout`,
          response_types_supported: ["code"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (req.url === "/keys") return reply({ keys: [jwk] });
      let raw = "";
      for await (const part of req) raw += part;
      sent = new URLSearchParams(raw);
      const claims: JWTPayload = {
        iss: `${at}/realms/gatehouse`,
        aud: "gatehouse-website",
        sub: "number-of-sara",
        nonce,
        preferred_username: "sara",
        name: "Sara Chen",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60,
        ...wrong.claims,
      };
      const idToken = await new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "1" })
        .sign((wrong.key === "other" ? other : keys).privateKey);
      return reply({ access_token: "a", token_type: "Bearer", ...(!wrong.none && { id_token: idToken }) });
    });
    at = await listen(service);
  });
  beforeEach(async () => {
    wrong = {};
    isDown = false;
    website?.close();
    website = createAccessApi(
      sql,
      signInFromEnv({
        GATEHOUSE_URL: WEBSITE,
        DEVELOPER_SIGN_IN_URL: `${at}/realms/gatehouse`,
        DEVELOPER_SIGN_IN_SECRET: "the secret of the website",
      }),
    );
    here = await listen(website);
  });
  afterAll(async () => {
    await sql`delete from developer where issuer like 'http://127.0.0.1:%'`;
    service.close();
    website.close();
  });

  const visit = (path: string, cookie = "", init: RequestInit = {}) =>
    fetch(here + path, {
      redirect: "manual",
      ...init,
      headers: { cookie, ...(init.headers as object) },
    });
  const cookieFrom = (res: Response, name: string) =>
    res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? "";
  const value = (setCookie: string) => setCookie.split(";")[0] as string;
  /** The first half: leaves for the sign-in page, with what the browser remembers meanwhile. */
  async function leave() {
    const res = await visit("/auth/sign-in?moved=1");
    const to = new URL(res.headers.get("location") as string);
    nonce = to.searchParams.get("nonce") ?? "";
    return { res, to, remembered: value(cookieFrom(res, SIGN_IN_COOKIE)) };
  }
  const back = (state: string | null, cookie: string) =>
    visit(`/auth/callback?code=c&state=${state}&iss=${encodeURIComponent(`${at}/realms/gatehouse`)}`, cookie);
  async function signIn() {
    const { to, remembered } = await leave();
    return back(to.searchParams.get("state"), remembered);
  }
  /** Sent back with a sentence, and nobody is signed in. */
  const refused = (res: Response, problem = "failed") => {
    expect(res.headers.get("location")).toBe(`${WEBSITE}/login?problem=${problem}`);
    expect(cookieFrom(res, SESSION_COOKIE)).toBe("");
  };

  it("leaves with everything that makes the answer checkable", async () => {
    const { res, to, remembered } = await leave();
    expect(res.status).toBe(302);
    expect(to.origin + to.pathname).toBe(`${at}/authorize`);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({
      client_id: "gatehouse-website",
      response_type: "code",
      redirect_uri: `${WEBSITE}/auth/callback`,
      code_challenge_method: "S256",
    });
    for (const p of ["state", "nonce", "code_challenge"]) {
      expect(to.searchParams.get(p)?.length, p).toBeGreaterThan(30);
    }
    const cookie = cookieFrom(res, SIGN_IN_COOKIE);
    expect(cookie).toContain("HttpOnly; SameSite=Lax");
    expect(cookie).toContain("Path=/auth;");
    const verifier = remembered.split(".")[2] as string;
    expect(verifier.length).toBeGreaterThan(30);
    expect(to.href).not.toContain(verifier); // only its hash leaves
  });

  it("comes back signed in, with a cookie that scripts cannot read", async () => {
    const res = await signIn();
    expect(res.headers.get("location")).toBe(`${WEBSITE}/login`);
    const session = cookieFrom(res, SESSION_COOKIE);
    expect(session).toContain("HttpOnly; SameSite=Lax");
    expect(session).toContain("Path=/;");
    expect(session).toContain(`Max-Age=${8 * 3600};`);
    expect(cookieFrom(res, SIGN_IN_COOKIE)).toContain("Max-Age=0");
    expect(sent.get("code_verifier")?.length).toBeGreaterThan(30);
    expect(await (await visit("/auth/me", value(session))).json()).toEqual({
      username: "sara",
      name: "Sara Chen",
    });
    const [s] = await sql`select extract(epoch from expires_at - now()) / 3600 as hours
      from developer_session s join developer d on d.id = s.developer_id where d.subject = 'number-of-sara'`;
    expect(Number(s?.hours)).toBeCloseTo(8, 1);
  });

  it("the same account is the same developer, under a new name too, and another number is not", async () => {
    const id = async () =>
      (
        await sql`select id, username from developer where issuer = ${`${at}/realms/gatehouse`} order by created_at`
      ).map((d) => d.id);
    await signIn();
    const first = await id();
    wrong = { claims: { preferred_username: "sara-chen" } };
    await signIn();
    expect(await id()).toEqual(first);
    expect(await sql`select 1 from developer where username = 'sara-chen'`).toHaveLength(1);
    wrong = { claims: { sub: "somebody new", preferred_username: "sara" } };
    await signIn();
    expect(await id()).toHaveLength(2);
  });

  it("a new sign-in ends the one this browser had", async () => {
    const old = value(cookieFrom(await signIn(), SESSION_COOKIE));
    const { to, remembered } = await leave();
    await back(to.searchParams.get("state"), `${remembered}; ${old}`);
    expect((await visit("/auth/me", old)).status).toBe(401);
  });

  it.each([
    ["an account from another list", { claims: { iss: "http://localhost:8422/realms/helpdesk" } }],
    ["a pass for another website", { claims: { aud: "helpdesk-app" } }],
    ["a pass with a made-up signature", { key: "other" }],
    ["the answer to another question", { claims: { nonce: "another" } }],
    ["a pass that ran out", { claims: { exp: 1_000_000_000 } }],
    ["no pass", { none: true }],
    ["no name of the account", { claims: { preferred_username: undefined } }],
    ["a name on two lines", { claims: { preferred_username: "sara\nadmin" } }],
  ] as [string, typeof wrong][])("refuses %s", async (_name, answer) => {
    wrong = answer;
    refused(await signIn());
  });

  it("refuses an answer that this browser did not ask for", async () => {
    const { to, remembered } = await leave();
    const state = to.searchParams.get("state");
    refused(await back("another", remembered));
    refused(await back(state, "")); // a link from somebody else: no cookie
    refused(await back(state, `${SIGN_IN_COOKIE}=`));
    refused(await visit("/auth/callback?error=access_denied", remembered));
  });

  it("says when the sign-in service does not answer, and works again once it does", async () => {
    isDown = true;
    refused(await visit("/auth/sign-in?moved=1"), "unavailable");
    isDown = false;
    expect((await leave()).res.status).toBe(302);
  });

  it("starts at the website's own address, once", async () => {
    const res = await visit("/auth/sign-in"); // the host is not the website's
    expect(res.headers.get("location")).toBe(`${WEBSITE}/auth/sign-in?moved=1`);
  });

  it("signing out ends it here and at the sign-in service, and another website cannot do it", async () => {
    const session = value(cookieFrom(await signIn(), SESSION_COOKIE));
    const form = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } };
    expect((await visit("/auth/sign-out", session, form)).status).toBe(415);
    expect((await visit("/auth/sign-out", session)).status).not.toBe(200); // only looking at it
    expect((await visit("/auth/me", session)).status).toBe(200);
    const res = await visit("/auth/sign-out", session, { method: "POST", headers: JSON_TYPE });
    expect(cookieFrom(res, SESSION_COOKIE)).toContain("Max-Age=0");
    const next = new URL(((await res.json()) as { next: string }).next);
    expect(next.origin + next.pathname).toBe(`${at}/logout`);
    expect(next.searchParams.get("id_token_hint")).toBeTruthy();
    expect(next.searchParams.get("post_logout_redirect_uri")).toBe(`${WEBSITE}/login`);
    expect((await visit("/auth/me", session)).status).toBe(401); // a copy of the cookie too
    const again = await visit("/auth/sign-out", session, { method: "POST", headers: JSON_TYPE });
    expect(await again.json()).toEqual({ next: "/login" });
  });

  it("is not set up halfway, and not over http:// except on this computer", () => {
    const all = {
      GATEHOUSE_URL: "https://gatehouse.example",
      DEVELOPER_SIGN_IN_URL: "https://accounts.example/realms/gatehouse",
      DEVELOPER_SIGN_IN_SECRET: "s",
    };
    expect(signInFromEnv(all).website).toBe("https://gatehouse.example");
    for (const name of Object.keys(all)) {
      expect(() => signInFromEnv({ ...all, [name]: "" }), name).toThrow("pnpm accounts:setup");
    }
    expect(() => signInFromEnv({ ...all, GATEHOUSE_URL: "http://gatehouse.example" })).toThrow("https://");
    expect(() => signInFromEnv({ ...all, DEVELOPER_SIGN_IN_URL: "http://a.example" })).toThrow("https://");
  });

  it("on https the cookies never travel without it", async () => {
    const secure = createAccessApi(sql, { ...noSignIn, website: "https://gatehouse.example" });
    const url = await listen(secure);
    const res = await fetch(`${url}/auth/sign-out`, { method: "POST", headers: JSON_TYPE });
    expect(res.headers.getSetCookie()[0]).toMatch(/; Secure$/);
    secure.close();
  });
});
