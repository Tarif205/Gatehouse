/**
 * Slice 20: a customer lets their assistant use an app, and signs in at the app itself.
 *
 * What these tests prove:
 *   - the product takes only a pass from a real sign-in, for this link, whose connection is open
 *   - nobody is connected without a yes on our page and a login at the app, in the same browser
 *   - who the customer is comes from the app's login, and from nowhere else
 *   - a connection that was ended stops at once, and is not renewed
 *   - what an assistant holds is in no row, and no page here asks for a password
 *
 * The app's login is a stand-in on this computer. Everything else is the real thing.
 */
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appOfLink, mcpLink } from "@packages/shared";
import { createRemoteJWKSet, decodeJwt, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAssistant } from "../../../fixtures/assistant/src/server.js";
import { makePasses } from "../../../fixtures/assistant/src/sign-in.js";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import {
  createCustomerSignIn,
  isPublicAddress,
  isPublicSite,
  signingKey,
} from "../../customer-sign-in/src/server.js";
import { cleanUp, makeStore } from "../../customer-sign-in/src/store.js";
import { type StandInLogin, standInLogin } from "./login-stand-in.js";
import { makeSql, type Sql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInAs } from "../../request-handler/tests/signed-in.js";
import { makeDb } from "../src/db/client.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { buildNodeServer, createRuntime } from "../src/server.js";
import { signedInPass } from "../src/sign-in-check.js";
import { callTool, listTools } from "./helpers.js";

const DEVELOPERS = "http://customer-sign-in-tests";
const BACK = "http://localhost:3118/callback";
const LINK = "http://localhost:8420/helpdesk";
const oldEnv = { ...process.env };
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = { ...privateKey.export({ format: "jwk" }), kid: "1", alg: "RS256", use: "sig" };

let login: StandInLogin;
let sql: Sql;
let made: ReturnType<typeof makeDb>;
let runtime: ReturnType<typeof createRuntime>;
let service: Server;
let api: Server;
let apiAt: string;
let AT: string;
let sara: string;
let omar: string;
/** What an assistant says about itself at its own address. */
let describes: Record<string, unknown> | undefined;
let looked: string[] = [];
const logged: string[] = [];

const listen = async (server: Server, port = 0) => {
  server.listen(port, "localhost");
  await new Promise((r) => server.once("listening", r));
  return (server.address() as AddressInfo).port;
};

/** A browser: it keeps the cookies it is given, for the address they are for. */
class Browser {
  cookies = new Map<string, { value: string; path: string }>();
  async open(address: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const url = new URL(address);
    const cookie = [...this.cookies]
      .filter(([, c]) => url.pathname.startsWith(c.path))
      .map(([k, c]) => `${k}=${c.value}`);
    const res = await fetch(url, {
      redirect: "manual",
      method: form ? "POST" : "GET",
      headers: {
        ...(cookie.length > 0 && { cookie: cookie.join("; ") }),
        ...(form && { origin: AT }),
        ...headers,
      },
      body: form && new URLSearchParams(form),
    });
    for (const c of res.headers.getSetCookie()) {
      const [name = "", value = ""] = (c.split(";")[0] ?? "").split(/=(.*)/s);
      if (!value || /max-age=0|1970/i.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, { value, path: /path=([^;]+)/i.exec(c)?.[1] ?? "/" });
    }
    const to = res.headers.get("location");
    return { status: res.status, to: to ? new URL(to, url).href : "", text: await res.text(), res };
  }
  /** Goes on as long as it is led from one address to the next, up to one that starts with `until`. */
  async follow(address: string, until = BACK) {
    let at = address;
    for (let i = 0; i < 12; i++) {
      const page = await this.open(at);
      if (!page.to) return { at, ...page };
      at = page.to;
      if (at.startsWith(until)) return { at, ...page };
    }
    throw new Error("led in circles");
  }
}

/** An assistant, as far as signing in goes. */
class Assistant {
  verifier = randomBytes(32).toString("base64url");
  constructor(
    public id: string,
    public back = BACK,
  ) {}
  address(over: Record<string, string | string[] | undefined> = {}) {
    const url = new URL(`${AT}/auth`);
    const all = {
      response_type: "code",
      client_id: this.id,
      redirect_uri: this.back,
      scope: "tools offline_access",
      state: "its-own-state",
      resource: LINK,
      code_challenge: createHash("sha256").update(this.verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...over,
    };
    for (const [k, v] of Object.entries(all))
      for (const one of [v ?? []].flat()) url.searchParams.append(k, one);
    return url.href;
  }
  async token(body: Record<string, string>) {
    const res = await fetch(`${AT}/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: this.id, ...body }),
    });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  }
  swap = (answer: string, over: Record<string, string> = {}) =>
    this.token({
      grant_type: "authorization_code",
      code: new URL(answer).searchParams.get("code") ?? "",
      redirect_uri: this.back,
      code_verifier: this.verifier,
      ...over,
    });
  renew = (refresh_token: string) => this.token({ grant_type: "refresh_token", refresh_token });
}
async function introduce(over: Record<string, unknown> = {}) {
  const res = await fetch(`${AT}/reg`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Assistant",
      redirect_uris: [BACK],
      token_endpoint_auth_method: "none",
      ...over,
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}
const newAssistant = async (over?: Record<string, unknown>) =>
  new Assistant((await introduce(over)).body.client_id as string, (over?.redirect_uris as string[])?.[0]);

const uidOf = (at: string) => /interaction\/([\w-]+)/.exec(at)?.[1] as string;
/** Up to our page. */
const ask = (browser: Browser, a: Assistant, over?: Record<string, string | string[] | undefined>) =>
  browser.follow(a.address(over));
const answer = (browser: Browser, page: string, yes = "yes") =>
  browser.open(`${AT}/interaction/${uidOf(page)}/answer`, { answer: yes });
/** All of it. Gives where the assistant gets its answer. */
async function connect(browser: Browser, a: Assistant) {
  const page = await ask(browser, a);
  return (await browser.follow((await answer(browser, page.at)).to)).at;
}
async function connected(who = "alice", browser = new Browser()) {
  login.person = who;
  const a = await newAssistant();
  const { body } = await a.swap(await connect(browser, a));
  return { a, pass: body.access_token as string, renewal: body.refresh_token as string };
}
const use = async (pass: string, app = "helpdesk") => {
  const res = await listTools(runtime.fetchHandler, { app, pass });
  return {
    status: res.status,
    reason: res.payload?.reason,
    tools: res.payload?.result?.tools?.map((t: { name: string }) => t.name),
  };
};
const connections = () => sql`
  select id, customer_id, client_name, vouched_by, ended_by, ended_at is null as open from assistant_connection
  where project_slug in ('helpdesk', 'cs-shop') order by created_at`;
const call = async (path: string, as: string, body?: object) => {
  const res = await fetch(`${apiAt}/projects/${path}`, {
    method: body ? "POST" : "GET",
    headers: { cookie: as, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};
const clear = async () => {
  await sql`delete from sign_in_store`;
  await sql`delete from assistant_connection`;
  await sql`update project set owner_id = null, customer_login = null`;
  await sql`delete from project_change where project_slug in ('helpdesk', 'cs-shop')`;
  await sql`delete from project where slug = 'cs-shop'`;
  await sql`delete from developer where issuer = ${DEVELOPERS}`;
};

beforeAll(async () => {
  await push();
  await seed();
  made = makeDb();
  sql = makeSql(); // another one: the runtime's writes JSON in its own way
  login = await standInLogin();
  const spare = createServer();
  const port = await listen(spare);
  await new Promise((r) => spare.close(r));
  AT = `http://localhost:${port}`;
  Object.assign(process.env, { CUSTOMER_SIGN_IN_URL: AT, MCP_URL: "http://localhost:8420" });
  service = createCustomerSignIn({
    sql,
    key: KEY as never,
    mayLookAt: async (address) => {
      looked.push(address);
      return describes !== undefined;
    },
  });
  await listen(service, port);
  runtime = createRuntime({
    db: made.db,
    checkPass: signedInPass(made.db, createRemoteJWKSet(new URL(`${AT}/jwks`), { cooldownDuration: 0 })),
  });
  api = createAccessApi(sql, noSignIn, () => undefined);
  apiAt = `http://localhost:${await listen(api)}`;
  vi.spyOn(console, "error").mockImplementation((...said) => void logged.push(said.join(" ")));
});
beforeEach(async () => {
  await clear();
  sara = await signedInAs(sql, "sara", DEVELOPERS);
  omar = await signedInAs(sql, "omar", DEVELOPERS);
  await sql`
    insert into project (slug, name, api_base_url, app_key_secret_name, owner_contact, owner_id)
    select 'cs-shop', 'Omar''s Shop', 'https://api.example.com', 'APP_KEY_CS_SHOP', 'help@shop.example', id
    from developer where issuer = ${DEVELOPERS} and username = 'omar'`;
  await sql`update project set customer_login = ${sql.json({ issuer: login.issuer, clientId: "gatehouse", idField: "customer_id" })},
    owner_id = (select id from developer where issuer = ${DEVELOPERS} and username = 'sara') where slug = 'helpdesk'`;
  Object.assign(login, { person: "alice", isDown: false, wrong: {}, more: undefined, page: undefined });
  login.asked.length = 0;
  login.sent.length = 0;
  logged.length = 0;
  looked = [];
  describes = undefined;
});
afterEach(() => vi.useRealTimers());
afterAll(async () => {
  await clear();
  vi.restoreAllMocks();
  for (const k of ["CUSTOMER_SIGN_IN_URL", "MCP_URL", "LOGIN_SECRET_HELPDESK"]) {
    if (oldEnv[k] === undefined) delete process.env[k];
    else process.env[k] = oldEnv[k];
  }
  await runtime.close();
  await login.close();
  service.closeAllConnections();
  service.close();
  api.closeAllConnections();
  api.close();
  await sql.end();
  await made.sql.end();
});

describe("connecting an assistant", () => {
  it("the link alone says where to sign in", async () => {
    const first = await runtime.fetchHandler(new Request(LINK, { method: "POST" }));
    expect(first.status).toBe(401);
    const where = /resource_metadata="([^"]+)"/.exec(first.headers.get("www-authenticate") ?? "")?.[1] ?? "";
    expect(where).toBe("http://localhost:8420/.well-known/oauth-protected-resource/helpdesk");
    const about = await (await runtime.fetchHandler(new Request(where))).json();
    expect(about).toMatchObject({ resource: LINK, authorization_servers: [AT], scopes_supported: ["tools"] });
    const strange = await runtime.fetchHandler(new Request(where.replace("helpdesk", "help.desk")));
    expect(strange.status).toBe(404);
    // An assistant with a pass that stopped working is told that, so that it gets another one.
    expect(first.headers.get("www-authenticate")).not.toContain("invalid_token");
    const old = { method: "POST", headers: { authorization: "Bearer x" } };
    const again = await runtime.fetchHandler(new Request(LINK, old));
    expect(again.headers.get("www-authenticate")).toContain('error="invalid_token"');
    const how = (await (await fetch(`${AT}/.well-known/oauth-authorization-server`)).json()) as object;
    expect(how).toMatchObject({
      issuer: AT,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      registration_endpoint: `${AT}/reg`,
    });
  });

  it("asks first, then the app's login says who it is, and the pass is for that customer and link", async () => {
    const a = await newAssistant();
    const browser = new Browser();
    const page = await ask(browser, a);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Test Assistant wants to use HelpDesk for you");
    expect(page.text).toContain("Nobody checked it");
    expect(page.text).toContain("a program on this computer");
    expect(login.asked).toHaveLength(0); // not before the yes
    expect(await connections()).toHaveLength(0);

    const left = await answer(browser, page.at);
    expect(left.to.startsWith(`${login.issuer}/login`)).toBe(true);
    const back = (await browser.follow(left.to)).at;
    expect(Object.fromEntries(login.asked[0] ?? [])).toMatchObject({
      client_id: "gatehouse",
      redirect_uri: `${AT}/signed-in`,
      scope: "openid",
      prompt: "login",
      code_challenge_method: "S256",
    });
    expect(new URL(back).searchParams.get("state")).toBe("its-own-state");
    expect([...browser.cookies.keys()]).not.toContain("gatehouse_login");
    const { body } = await a.swap(back);
    expect(decodeJwt(body.access_token as string)).toMatchObject({
      iss: AT,
      aud: LINK,
      customer_id: "alice",
    });
    expect(Number(body.expires_in)).toBe(600);
    expect(await use(body.access_token as string)).toMatchObject({ status: 200 });
    expect((await connections()).map((c) => ({ ...c, id: 0 }))).toEqual([
      {
        id: 0,
        customer_id: "alice",
        client_name: "Test Assistant",
        vouched_by: null,
        ended_by: null,
        open: true,
      },
    ]);
  });

  it("an assistant that does not say what it wants gets a pass for the tools all the same", async () => {
    const a = await newAssistant();
    const browser = new Browser();
    const page = await ask(browser, a, { scope: undefined });
    const back = (await browser.follow((await answer(browser, page.at)).to)).at;
    expect((await use((await a.swap(back)).body.access_token as string)).status).toBe(200);
  });

  it("gives no tool: what a customer may use is still decided in Gatehouse", async () => {
    const { pass } = await connected("somebody-new");
    expect((await use(pass)).tools).toEqual(["check_my_access"]);
    const alice = await connected("alice");
    expect((await use(alice.pass)).tools).toContain("create_ticket");
  });

  it("a page here has no field for a password, no script, and cannot be put inside another", async () => {
    const page = await ask(new Browser(), await newAssistant());
    expect(page.text).not.toMatch(/<input|<script|<iframe|javascript:/i);
    const rules = page.res.headers.get("content-security-policy") ?? "";
    expect(rules).toContain("default-src 'none'");
    expect(rules).toContain("frame-ancestors 'none'");
    expect(rules).toContain(`form-action 'self' https: ${login.issuer} http://localhost:3118`);
    // With "no-referrer" a real browser hides where a form came from, and then every yes is refused.
    expect(page.res.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.res.headers.get("x-frame-options")).toBe("DENY");
    expect(page.res.headers.get("cache-control")).toBe("no-store");
  });

  it("a no is a no", async () => {
    const browser = new Browser();
    const page = await ask(browser, await newAssistant());
    const back = (await browser.follow((await answer(browser, page.at, "no")).to)).at;
    expect(new URL(back).searchParams.get("error")).toBe("access_denied");
    expect(new URL(back).searchParams.has("code")).toBe(false);
    expect(login.asked).toHaveLength(0);
  });

  it("asks everybody anew, also in the same browser", async () => {
    const browser = new Browser();
    const alice = await connected("alice", browser);
    const bob = await connected("bob", browser);
    expect(login.asked).toHaveLength(2);
    expect(decodeJwt(alice.pass).customer_id).toBe("alice");
    expect(decodeJwt(bob.pass).customer_id).toBe("bob");
    const again = await ask(browser, alice.a); // an assistant that was allowed before
    expect(again.text).toContain("wants to use HelpDesk");
  });

  it("says so when the app has no login yet, or its login does not answer", async () => {
    await sql`update project set customer_login = null where slug = 'helpdesk'`;
    const page = await ask(new Browser(), await newAssistant());
    expect(page).toMatchObject({ status: 409 });
    expect(page.text).toContain("HelpDesk is not ready yet");
    await sql`update project set customer_login = ${sql.json({ issuer: "http://127.0.0.1:1", clientId: "x", idField: "sub" })} where slug = 'helpdesk'`;
    const down = await ask(new Browser(), await newAssistant());
    expect(down).toMatchObject({ status: 503 });
    expect(down.text).toContain("login does not answer");
  });
});

describe("nobody is connected by somebody else", () => {
  it("only our own page can say yes, in the browser where it was opened", async () => {
    const browser = new Browser();
    const page = await ask(browser, await newAssistant());
    const at = `${AT}/interaction/${uidOf(page.at)}/answer`;
    for (const origin of ["https://evil.example", "null"]) {
      expect((await browser.open(at, { answer: "yes" }, { origin })).status).toBe(400);
    }
    expect((await new Browser().open(at, { answer: "yes" })).status).toBe(400);
    expect((await browser.open(at)).status).toBe(405);
    // Another question was opened meanwhile. A yes to the first page is no yes to the second.
    await ask(browser, await newAssistant());
    expect((await browser.open(at, { answer: "yes" })).status).toBe(400);
    expect(login.asked).toHaveLength(0);
  });

  it("a login that was started in another browser connects nobody", async () => {
    // Somebody starts it, says yes, and sends Alice the address of the login page.
    const theirs = new Browser();
    const page = await ask(theirs, await newAssistant());
    const left = await answer(theirs, page.at);
    const hers = new Browser();
    const end = await hers.follow(left.to);
    expect(end.status).toBe(400);
    expect(end.text).toContain("not valid any more");
    expect(await connections()).toHaveLength(0);
    expect(login.sent).toHaveLength(0);
  });

  it("the login's answer does nothing without the yes before it, or a second time", async () => {
    const browser = new Browser();
    const a = await newAssistant();
    const page = await ask(browser, a);
    const uid = uidOf(page.at);
    const early = await browser.open(`${AT}/signed-in?code=x&state=${uid}.abc`);
    expect((await browser.open(early.to)).status).toBe(400);

    const left = await answer(browser, page.at);
    const { to } = await browser.open(left.to);
    const swapped = new URL(to);
    swapped.searchParams.set("state", `${uid}.another`);
    expect((await browser.follow(swapped.href)).at).toContain("error=access_denied");
    expect((await browser.follow(to)).status).toBe(400);
    expect(await connections()).toHaveLength(0);
  });

  it.each([
    ["from another login", { claims: { iss: "http://localhost:8422/realms/gatehouse" } }],
    ["for another program", { claims: { aud: "another" } }],
    ["with a made-up signature", { key: "other" }],
    ["to another question", { claims: { nonce: "another" } }],
    ["that ran out", { claims: { exp: 1_000_000_000 } }],
    ["without a pass", { none: true }],
    ["without the customer's ID", { claims: { customer_id: undefined } }],
    ["with an empty ID", { claims: { customer_id: "" } }],
    ["with an ID on two lines", { claims: { customer_id: "alice\nbob" } }],
    ["with an ID that only looks like another", { claims: { customer_id: "alice " } }],
    ["with a list for an ID", { claims: { customer_id: ["alice"] } }],
  ] as [string, StandInLogin["wrong"]][])("refuses an answer of the login %s", async (_what, wrong) => {
    login.wrong = wrong;
    const back = await connect(new Browser(), await newAssistant());
    expect(new URL(back).searchParams.get("error")).toBe("access_denied");
    expect(new URL(back).searchParams.has("code")).toBe(false);
    expect(await connections()).toHaveLength(0);
  });

  it("takes the ID from the field that was chosen, also where the login says more about a person", async () => {
    const field = (idField: string) =>
      sql`update project set customer_login = customer_login || ${sql.json({ idField })} where slug = 'helpdesk'`;
    const who = async () => decodeJwt((await connected()).pass).customer_id;
    await field("sub");
    expect(await who()).toBe("number-of-alice");
    await field("account");
    login.wrong = { claims: { account: 4711 } };
    expect(await who()).toBe("4711");
    login.wrong = {};
    login.more = { sub: "number-of-alice", account: "a-17" };
    expect(await who()).toBe("a-17");
    login.more = { sub: "number-of-bob", account: "b-18" }; // about another person
    expect(await connect(new Browser(), await newAssistant())).toContain("error=access_denied");
  });

  it("uses the secret of this app's login, when there is one", async () => {
    await connected();
    expect(login.sent[0]?.authorization).toBeUndefined();
    expect(login.sent[0]?.body.get("code_verifier")).toBeTruthy();
    process.env.LOGIN_SECRET_HELPDESK = "the-secret-of-the-login";
    await connected();
    delete process.env.LOGIN_SECRET_HELPDESK;
    const second = login.sent[1];
    expect(`${second?.authorization} ${second?.body}`).toMatch(/Basic |the-secret-of-the-login/);
  });
});

describe("what an assistant may ask for", () => {
  const error = (at: string) => new URL(at).searchParams.get("error");

  it("one link of Gatehouse, and nothing else", async () => {
    const a = await newAssistant();
    for (const resource of [
      "http://localhost:8420/no-such-app",
      "http://localhost:8420/helpdesk/",
      "http://localhost:8420/",
      "https://api.example.com/helpdesk",
      "http://localhost:8429/helpdesk",
      undefined,
      [LINK, "http://localhost:8420/cs-shop"],
    ]) {
      const end = await ask(new Browser(), a, { resource });
      expect(error(end.at), String(resource)).toBe("invalid_target");
    }
    // Said at once, without opening a page first.
    const { to } = await new Browser().open(a.address({ resource: "http://localhost:8420/no-such-app" }));
    expect(error(to)).toBe("invalid_target");
    expect(login.asked).toHaveLength(0);
  });

  it("nothing without the proof that it is the one that asked", async () => {
    const a = await newAssistant();
    expect(
      error(
        (await ask(new Browser(), a, { code_challenge: undefined, code_challenge_method: undefined })).at,
      ),
    ).toBe("invalid_request");
    expect(error((await ask(new Browser(), a, { code_challenge_method: "plain" })).at)).toBe(
      "invalid_request",
    );
    const back = await connect(new Browser(), a);
    expect((await a.swap(back, { code_verifier: "x".repeat(43) })).status).toBe(400);
  });

  it("the answer goes only to an address it gave before", async () => {
    const a = await newAssistant();
    const end = await ask(new Browser(), a, { redirect_uri: "https://evil.example/callback" });
    expect(end.status).toBe(400);
    expect(end.text).toContain("This did not work");
    for (const bad of ["javascript:alert(1)", "http://evil.example/callback", "data:text/html,x"]) {
      expect((await introduce({ redirect_uris: [bad] })).status, bad).toBe(400);
    }
    expect((await introduce({ token_endpoint_auth_method: "client_secret_post" })).status).toBe(400);
  });

  it("a code works once, and a second use ends the connection", async () => {
    const a = await newAssistant();
    const back = await connect(new Browser(), a);
    const { body } = await a.swap(back);
    expect((await use(body.access_token as string)).status).toBe(200);
    expect((await a.swap(back)).status).toBe(400);
    await vi.waitFor(async () => expect((await use(body.access_token as string)).status).toBe(401));
    expect((await connections())[0]?.ended_by).toContain("used pass");
  });

  it("its name is shown as text, short, and as its own claim", async () => {
    const name = `<b onclick="x">Claude</b>\u202e\n${"y".repeat(100)}`;
    const page = await ask(new Browser(), await newAssistant({ client_name: name }));
    expect(page.text).not.toContain("<b onclick");
    expect(page.text).toContain("&#60;b onclick");
    expect(page.text).not.toContain("\u202e");
    expect(page.text).not.toContain("y".repeat(61));
    expect(page.text).toContain("Nobody checked it");
    const other = await newAssistant({
      redirect_uris: ["https://assistant.example/back"],
      client_name: undefined,
    });
    const second = await ask(new Browser(), other);
    expect(second.text).toContain("An assistant without a name");
    expect(second.text).toContain("<b>assistant.example</b>");
  });

  it("an assistant with an address of its own is shown with the website that vouches for it", async () => {
    const id = "https://assistant.example/about.json";
    expect((await ask(new Browser(), new Assistant(id))).status).toBe(400); // not allowed to look there
    expect(new Set(looked)).toEqual(new Set([id]));
    describes = {
      client_id: id,
      client_name: "Known Assistant",
      redirect_uris: [BACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    };
    const real = globalThis.fetch;
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        String(input) === id ? Promise.resolve(Response.json(describes)) : real(input, init),
      );
    try {
      const browser = new Browser();
      const a = new Assistant(id);
      const page = await ask(browser, a);
      expect(page.text).toContain("Known Assistant wants to use HelpDesk");
      expect(page.text).toContain("<b>assistant.example</b> says that this is its assistant");
      const back = (await browser.follow((await answer(browser, page.at)).to)).at;
      expect((await a.swap(back)).status).toBe(200);
      expect((await connections())[0]).toMatchObject({ vouched_by: "assistant.example" });
    } finally {
      spy.mockRestore();
    }
  });

  it("never makes us look inside a network", async () => {
    const at =
      (...found: string[]) =>
      async () =>
        found.map((address) => ({ address }));
    expect(await isPublicSite("https://a.example/x", at("8.8.8.8"))).toBe(true);
    expect(await isPublicSite("https://a.example:8443/x", at("8.8.8.8"))).toBe(false);
    expect(await isPublicSite("https://a.example/x", at("8.8.8.8", "10.0.0.1"))).toBe(false);
    expect(await isPublicSite("https://a.example/x", at())).toBe(false);
    expect(await isPublicSite("https://8.8.8.8/x", at("8.8.8.8"))).toBe(false);
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of [
      "::1",
      "::",
      "fe80::1",
      "fd00::1",
      "::ffff:127.0.0.1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "x",
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["160.79.104.10", "8.8.8.8", "2607:6bc0::10"])
      expect(isPublicAddress(ip), ip).toBe(true);
  });
});

describe("the pass", () => {
  it("of a test is refused by the product", async () => {
    expect(await use(await mintPass("alice", "helpdesk"))).toMatchObject({
      status: 401,
      reason: "pass is not valid",
    });
  });

  it("works for its own link only", async () => {
    const { pass } = await connected();
    expect(await use(pass, "cs-shop")).toMatchObject({
      status: 401,
      reason: "pass was issued for a different app",
    });
    const res = await listTools(runtime.fetchHandler, {
      app: "helpdesk",
      pass: `${pass.slice(0, -8)}AAAAAAAA`,
    });
    expect(res.status).toBe(401);
  });

  it("has to be this kind of paper, signed by our service, with an open connection", async () => {
    await connected();
    const [open] = await connections();
    const good = { customer_id: "alice", connection: open?.id as string };
    const sign = (
      claims: Record<string, unknown>,
      o: { typ?: string; aud?: string; iss?: string; exp?: string | null; key?: typeof privateKey } = {},
    ) => {
      const t = new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "1", typ: o.typ ?? "at+jwt" })
        .setIssuer(o.iss ?? AT)
        .setAudience(o.aud ?? LINK)
        .setIssuedAt();
      return (o.exp === null ? t : t.setExpirationTime(o.exp ?? "5m")).sign(o.key ?? privateKey);
    };
    expect((await use(await sign(good))).status).toBe(200); // so the ones below fail for their own reason
    const why = async (token: Promise<string>) => (await use(await token)).reason;
    expect(await why(sign(good, { typ: "JWT" }))).toBe("pass is not valid");
    expect(await why(sign(good, { iss: "http://elsewhere" }))).toBe("pass is not valid");
    expect(await why(sign(good, { exp: null }))).toBe("pass is not valid");
    expect(await why(sign(good, { exp: "-1m" }))).toBe("pass has expired");
    expect(
      await why(sign(good, { key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey })),
    ).toBe("pass is not valid");
    expect(await why(sign({ ...good, customer_id: undefined }))).toBe("pass names no customer");
    expect(await why(sign({ ...good, customer_id: "bob" }))).toBe("this connection was ended");
    expect(await why(sign({ ...good, connection: "another" }))).toBe("this connection was ended");
    expect(await why(sign({ ...good, connection: undefined }))).toBe("pass is not valid");
    await sql`update assistant_connection set project_slug = 'cs-shop'`;
    expect(await why(sign(good))).toBe("this connection was ended");
  });

  it("is never what the app gets", async () => {
    const { pass } = await connected();
    const check = await signedInPass(made.db, createRemoteJWKSet(new URL(`${AT}/jwks`)))(pass, "helpdesk");
    expect(check).toEqual({ ok: true, customer: { id: "alice" } });
    // Not even when the app is set to get the customer's own token: our pass is not that token.
    const forwarded = { type: "forwarded_token", header: "X-User-Token", scheme: "Bearer" };
    await sql`update capability_record set identity_mechanism = ${sql.json(forwarded)} where tool_name = 'list_my_tickets'`;
    const sent: string[] = [];
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (String(input).startsWith(AT)) return real(input, init);
      sent.push(JSON.stringify([String(input), ...new Headers(init?.headers)]));
      return Promise.resolve(Response.json([]));
    });
    try {
      await callTool(runtime.fetchHandler, { app: "helpdesk", pass, tool: "list_my_tickets", args: {} });
      const [last] = await sql`select detail from action_record order by created_at desc limit 1`;
      expect(last?.detail).toBe("no customer token to forward");
    } finally {
      spy.mockRestore();
      await seed();
    }
    expect(sent).toEqual([]);
  });

  it("is renewed, for 30 days in all, however often", async () => {
    const { a, renewal } = await connected();
    const first = await a.renew(renewal);
    expect(first.status).toBe(200);
    expect((await use(first.body.access_token as string)).status).toBe(200);
    expect(first.body.refresh_token).not.toBe(renewal);
    await sql`update sign_in_store set expires_at = now() + interval '1 day',
      payload = payload || jsonb_build_object('exp', extract(epoch from now())::int + 86400) where model = 'RefreshToken'`;
    const last = await a.renew(first.body.refresh_token as string);
    expect(last.status).toBe(200);
    const [row] =
      await sql`select max(expires_at) < now() + interval '25 hours' as same from sign_in_store where model = 'RefreshToken'`;
    expect(row?.same).toBe(true);
    await sql`update assistant_connection set expires_at = now() - interval '1 second'`;
    expect((await a.renew(last.body.refresh_token as string)).status).toBe(400);
    expect((await use(last.body.access_token as string)).status).toBe(401);
  });

  it("two windows may renew at the same moment, but an old one that comes back later ends it all", async () => {
    const { a, renewal } = await connected();
    const both = await Promise.all([a.renew(renewal), a.renew(renewal)]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await a.renew(renewal)).status).toBe(200); // a moment later, as after a lost answer
    await sql`update sign_in_store set consumed_at = now() - interval '11 seconds' where consumed_at is not null`;
    expect((await a.renew(renewal)).status).toBe(400);
    await vi.waitFor(async () => expect((await connections())[0]).toMatchObject({ open: false }));
    expect((await a.renew(both[0]?.body.refresh_token as string)).status).toBe(400);
    expect((await use(both[0]?.body.access_token as string)).status).toBe(401);
  });

  it("nothing that an assistant or a browser holds is in a row or a message", async () => {
    const browser = new Browser();
    const a = await newAssistant();
    const page = await ask(browser, a);
    const held = [uidOf(page.at), ...[...browser.cookies.values()].map((c) => c.value)];
    const back = (await browser.follow((await answer(browser, page.at)).to)).at;
    const code = new URL(back).searchParams.get("code") as string;
    const rows = async () =>
      JSON.stringify([await sql`select * from sign_in_store`, await connections(), logged]);
    const before = await rows();
    const { body } = await a.swap(back);
    const after = await rows();
    for (const secret of [...held, code, body.access_token, body.refresh_token] as string[]) {
      expect(before.includes(secret) || after.includes(secret), secret).toBe(false);
    }
  });
});

describe("ending a connection", () => {
  it("counts at once, and only the project's own developer can do it", async () => {
    const alice = await connected("alice");
    const bob = await connected("bob");
    const { body } = await call("helpdesk/connections", sara);
    expect(body.connections.map((c: Record<string, string>) => [c.customerId, c.assistant])).toEqual([
      ["bob", "Test Assistant"],
      ["alice", "Test Assistant"],
    ]);
    const id = body.connections[1].id;
    expect((await call(`helpdesk/connections/${id}/end`, omar, {})).status).toBe(404);
    expect((await call(`cs-shop/connections/${id}/end`, omar, {})).status).toBe(409);
    expect((await use(alice.pass)).status).toBe(200);

    expect((await call(`helpdesk/connections/${id}/end`, sara, {})).status).toBe(200);
    expect(await use(alice.pass)).toMatchObject({ status: 401, reason: "this connection was ended" });
    expect(await sql`select 1 from sign_in_store where grant_id = ${id}`).toHaveLength(0);
    expect((await alice.a.renew(alice.renewal)).status).toBe(400);
    expect((await use(bob.pass)).status).toBe(200);
    expect((await bob.a.renew(bob.renewal)).status).toBe(200);
    expect((await call("helpdesk/connections", sara)).body.connections).toHaveLength(1);
    expect((await connections())[0]?.ended_by).toBe("sara");
    expect((await call(`helpdesk/connections/${id}/end`, sara, {})).status).toBe(409);
  });

  it("is not renewed even when what the assistant holds were still there", async () => {
    const { a, renewal } = await connected();
    await sql`update assistant_connection set ended_at = now()`;
    expect((await a.renew(renewal)).status).toBe(400);
  });

  it("the assistant can do it itself", async () => {
    const { a, pass, renewal } = await connected();
    const res = await fetch(`${AT}/token/revocation`, {
      method: "POST",
      body: new URLSearchParams({ client_id: a.id, token: renewal }),
    });
    expect(res.status).toBe(200);
    await vi.waitFor(async () => expect((await use(pass)).status).toBe(401));
    expect((await connections())[0]?.ended_by).toBe("the assistant");
  });
});

describe("the login of an app", () => {
  const change = (over: object = {}, as = sara) =>
    call("helpdesk/customer-login", as, {
      issuer: login.issuer,
      clientId: "gatehouse",
      idField: "customer_id",
      ...over,
    });

  it("is saved by the developer, and a change ends every connection", async () => {
    const { a, pass, renewal } = await connected();
    expect((await change()).status).toBe(200); // the same again changes nothing
    expect((await use(pass)).status).toBe(200);
    expect((await change({ issuer: `${login.issuer}/`, idField: "sub", by: "omar" })).status).toBe(200);
    expect((await use(pass)).status).toBe(401);
    expect((await a.renew(renewal)).status).toBe(400);
    const { body } = await call("helpdesk/settings", sara);
    expect(body).toMatchObject({
      customerLogin: { issuer: login.issuer, clientId: "gatehouse", idField: "sub" },
      loginReturnUrl: `${AT}/signed-in`,
      loginSecretName: "LOGIN_SECRET_HELPDESK",
      changed: { by: "sara" },
    });
  });

  it("leaves the connections of another app alone", async () => {
    await sql`update project set customer_login = (select customer_login from project where slug = 'helpdesk') where slug = 'cs-shop'`;
    const { pass } = await connected();
    expect(
      (await call("cs-shop/customer-login", omar, { issuer: login.issuer, clientId: "x", idField: "sub" }))
        .status,
    ).toBe(200);
    expect((await use(pass)).status).toBe(200);
  });

  it("that was changed during a sign-in connects nobody", async () => {
    const browser = new Browser();
    const page = await ask(browser, await newAssistant());
    const left = await answer(browser, page.at);
    const { to } = await browser.open(left.to);
    login.more = undefined;
    // Changed after the answer was read, and before the connection is written.
    await sql.unsafe(`create function cs_change() returns trigger language plpgsql as $$ begin
      update project set customer_login = customer_login || '{"clientId":"another"}' where slug = 'helpdesk'; return new; end $$;
      create trigger cs_change after insert on sign_in_store for each row when (new.model = 'Grant') execute function cs_change();`);
    try {
      expect((await browser.follow(to)).at).toContain("error=access_denied");
    } finally {
      await sql.unsafe("drop trigger cs_change on sign_in_store; drop function cs_change();");
    }
    expect(await connections()).toHaveLength(0);
  });

  it.each([
    [{ issuer: "login.example.com" }, "full one"],
    [{ issuer: "http://login.example.com" }, "https://"],
    [{ issuer: "https://a:b@login.example.com" }, "without a user name"],
    [{ issuer: "https://login.example.com?x=1" }, "without a user name"],
    [{ issuer: undefined }, "Enter the login address"],
    [{ clientId: "" }, "client ID"],
    [{ clientId: "a b" }, "client ID"],
    [{ idField: "" }, "name of the field"],
    [{ idField: "email" }, "never does"],
    [{ idField: "preferred_username" }, "never does"],
    [{ more: 1 }, "Unknown field"],
  ])("refuses %j", async (over, why) => {
    expect(await change(over)).toMatchObject({ status: 422, body: { error: expect.stringContaining(why) } });
  });

  it("has to answer, under its own name", async () => {
    expect((await change({ issuer: "http://127.0.0.1:1" })).body.error).toContain(
      "No login with OpenID Connect answers",
    );
    expect((await change({ issuer: login.issuer.replace("127.0.0.1", "localhost") })).status).toBe(409);
    login.isDown = true;
    expect((await change({ idField: "sub" })).status).toBe(409);
  });
});

describe("the service itself", () => {
  it("leads nobody to a login page over plain http", async () => {
    login.page = "http://login.example.com/login";
    await sql`update project set customer_login = customer_login || '{"clientId":"plain"}' where slug = 'helpdesk'`;
    const page = await ask(new Browser(), await newAssistant());
    expect(page).toMatchObject({ status: 503, text: expect.stringContaining("does not answer") });
  });

  it("answers only under its own name", async () => {
    const res = await new Promise<number | undefined>((done) => {
      import("node:http").then(({ get }) =>
        get(`${AT}/.well-known/openid-configuration`, { headers: { host: "evil.example" } }, (r) => {
          r.resume();
          done(r.statusCode);
        }),
      );
    });
    expect(res).toBe(421);
  });

  it("does not start without its key, and never repeats a broken one", () => {
    expect(() => signingKey({})).toThrow("pnpm accounts:setup");
    const packed = Buffer.from(JSON.stringify(KEY)).toString("base64url");
    expect(signingKey({ CUSTOMER_SIGN_IN_KEY: packed })).toMatchObject({ kid: "1" });
    for (const bad of [
      "my-broken-key",
      Buffer.from(JSON.stringify({ ...KEY, d: undefined })).toString("base64url"),
    ]) {
      expect(() => signingKey({ CUSTOMER_SIGN_IN_KEY: bad })).toThrow(/^(?!.*my-broken-key).*cannot be read/);
    }
  });

  it("has one address for each link, and https except on this computer", () => {
    expect(mcpLink("a", { MCP_URL: "https://mcp.example/" })).toBe("https://mcp.example/a");
    expect(mcpLink("a", { TOOL_RUNTIME_PORT: "9000" })).toBe("http://localhost:9000/a");
    expect(appOfLink("https://mcp.example/a", { MCP_URL: "https://mcp.example" })).toBe("a");
    expect(appOfLink("https://mcp.example/a?b", { MCP_URL: "https://mcp.example" })).toBeUndefined();
    expect(() => mcpLink("a", { MCP_URL: "http://mcp.example" })).toThrow("https://");
  });

  it("forgets what ran out and assistants that never came back, and keeps the rest", async () => {
    const { a, pass, renewal } = await connected();
    const never = await newAssistant();
    await sql`update sign_in_store set created_at = now() - interval '2 days'`;
    const today = await newAssistant();
    await sql`insert into sign_in_store (model, id_hash, payload, expires_at) values ('Session', 'old', '{}', now() - interval '1 minute')`;
    const Store = makeStore(sql);
    await new Store("Session").upsert("gone", {}, 60);
    expect(await new Store("Session").find("gone")).toBeDefined();
    await sql`update sign_in_store set expires_at = now() where model = 'Session'`;
    expect(await new Store("Session").find("gone")).toBeUndefined(); // also before it is taken out
    await cleanUp(sql);
    expect((await ask(new Browser(), today)).status).toBe(200);
    expect((await ask(new Browser(), never)).status).toBe(400);
    expect(await sql`select 1 from sign_in_store where id_hash = 'old'`).toHaveLength(0);
    expect((await use(pass)).status).toBe(200);
    expect((await a.renew(renewal)).status).toBe(200);
  });
});

// --- the demo page's two assistants -----------------------------------------------------------------

describe("the demo page signs in like any assistant", () => {
  let links: Server;
  let demo: Server;
  let demoAt: string;
  const WEBSITE = "http://127.0.0.1:5173";
  beforeAll(async () => {
    links = buildNodeServer(runtime.fetchHandler);
    const runtimeUrl = `http://localhost:${await listen(links)}`;
    process.env.MCP_URL = runtimeUrl;
    demo = createAssistant({
      runtimeUrl,
      accessUrl: apiAt,
      website: WEBSITE,
      passes: makePasses({ linkOf: (app) => mcpLink(app), returnTo: `${WEBSITE}/demo/signed-in` }),
    });
    demoAt = `http://localhost:${await listen(demo)}`;
  });
  afterAll(() => {
    process.env.MCP_URL = "http://localhost:8420";
    for (const s of [links, demo]) {
      s.closeAllConnections();
      s.close();
    }
  });
  const page = async (path: string, as = sara, body?: object) => {
    const res = await fetch(`${demoAt}/demo/${path}`, {
      redirect: "manual",
      method: body ? "POST" : "GET",
      headers: { cookie: as, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify({ app: "helpdesk", ...body }),
    });
    const text = await res.text();
    return { status: res.status, to: res.headers.get("location") ?? "", body: text && JSON.parse(text) };
  };
  const who = async () =>
    (await page("state?app=helpdesk")).body.customers.map((c: { id: string | null }) => c.id);
  /** Up to the answer that the demo page gets, which is not opened yet. */
  async function goThrough(slot: string, person: string) {
    login.person = person;
    const browser = new Browser();
    const asked = await browser.follow((await page(`sign-in?app=helpdesk&slot=${slot}`)).to);
    expect(asked.text).toContain("Customer demo page wants to use HelpDesk for you");
    const back = (await browser.follow((await answer(browser, asked.at)).to, `${WEBSITE}/demo/`)).at;
    return back.slice(`${WEBSITE}/demo/`.length);
  }
  const signIn = async (slot: string, person: string) => page(await goThrough(slot, person));
  afterEach(async () => {
    for (const slot of ["first", "second"]) await page("sign-out", sara, { slot });
  });

  it("each of the two is whoever signed in there, with only that person's tools", async () => {
    expect(await who()).toEqual([null, null]);
    expect((await signIn("first", "alice")).to).toBe(`${WEBSITE}/customers?project=helpdesk`);
    expect(await who()).toEqual(["alice", null]);
    await signIn("second", "bob");
    const { customers } = (await page("state?app=helpdesk")).body;
    expect(customers.map((c: { id: string }) => c.id)).toEqual(["alice", "bob"]);
    const names = customers.map((c: { tools: { name: string }[] }) => c.tools.map((t) => t.name));
    expect(names[0]).toContain("create_ticket");
    expect(names[1]).toEqual(["list_my_tickets"]);
    expect((await connections()).map((c) => c.client_name)).toEqual([
      "Customer demo page",
      "Customer demo page",
    ]);
  });

  it("signing out ends the connection, and so does the developer", async () => {
    await signIn("first", "alice");
    await signIn("second", "bob");
    expect((await page("sign-out", sara, { slot: "first" })).status).toBe(200);
    expect(await who()).toEqual([null, "bob"]);
    const [alices, bobs] = await connections();
    expect(alices).toMatchObject({ customer_id: "alice", open: false, ended_by: "the assistant" });
    expect((await call(`helpdesk/connections/${bobs?.id}/end`, sara, {})).status).toBe(200);
    const late = await page("call", sara, { slot: "second", tool: "list_my_tickets", args: {} });
    expect(late).toMatchObject({ status: 409, body: { error: expect.stringContaining("Sign in again") } });
    expect(await who()).toEqual([null, null]);
  });

  it("renews its pass once, although it asks for several things at the same time", async () => {
    await signIn("first", "alice");
    const before = (await sql`select last_used_at from assistant_connection`)[0]?.last_used_at;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 9.8 * 60_000 });
    expect(await Promise.all([who(), who(), who()])).toEqual(Array(3).fill(["alice", null]));
    const [now] = await sql`select last_used_at, ended_at from assistant_connection`;
    expect(now?.ended_at).toBeNull();
    expect(+now?.last_used_at).toBeGreaterThan(+before);
    const renewals = await sql`select 1 from sign_in_store where model = 'RefreshToken'`;
    expect(renewals).toHaveLength(2); // the first, and one more
  });

  it("is for the project's developer only, also when coming back", async () => {
    expect((await page("sign-in?app=helpdesk&slot=first", omar)).status).toBe(404);
    expect((await page("sign-in?app=helpdesk&slot=first", "")).status).toBe(401);
    expect((await page("sign-in?app=helpdesk&slot=third")).status).toBe(422);
    const back = await goThrough("first", "alice");
    expect((await page(back, omar)).status).toBe(404);
    expect(await who()).toEqual([null, null]);
    expect((await page(back)).status).toBe(303);
    expect(await who()).toEqual(["alice", null]);
    expect((await page(back)).to).toBe(`${WEBSITE}/customers`); // once
  });

  it("a no, a strange answer and a missing sign-in service are said on the page", async () => {
    const browser = new Browser();
    const asked = await browser.follow((await page("sign-in?app=helpdesk&slot=first")).to);
    const no = (await browser.follow((await answer(browser, asked.at, "no")).to, `${WEBSITE}/demo/`)).at;
    expect((await page(no.slice(`${WEBSITE}/demo/`.length))).to).toContain("problem=sign-in");
    const mixed = (await goThrough("first", "alice")).replace(/iss=[^&]+/, "iss=http%3A%2F%2Fevil.example");
    expect((await page(mixed)).to).toContain("problem=sign-in");
    expect(await who()).toEqual([null, null]);
    process.env.CUSTOMER_SIGN_IN_URL = "http://localhost:9";
    try {
      expect((await page("sign-in?app=helpdesk&slot=first")).to).toContain("problem=unavailable");
    } finally {
      process.env.CUSTOMER_SIGN_IN_URL = AT;
    }
  });
});
