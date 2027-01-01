/**
 * Projects made on the website.
 *
 * What these tests prove:
 *   - what is entered is what the runtime uses: a customer's call reaches that address with that
 *     project's own key, and a changed address counts from the next call
 *   - an address the app's key and the customers' passes should not be sent to is refused
 *   - nobody can choose which setting of `.env` a project uses, or share another project's
 *   - how the app learns who the customer is starts empty, and only a usable choice is saved
 *   - who created and changed a project is recorded
 *   - another website in the developer's browser cannot change anything
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { startAnalysis } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import { appAddress, type ProjectSettings } from "../../request-handler/src/projects.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, runtime } from "./helpers.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

const NEW = {
  name: "My Shop",
  slug: "my-shop",
  address: "https://api.example.com",
  contact: "support@example.com",
  policy: "Customers may see only their own orders.",
  by: "sara",
};
const { slug: _slug, ...ENTERED } = NEW;
let rt: ReturnType<typeof runtime>;
let sql: ReturnType<typeof makeSql>;
let api: Server;
let base: string;

const clear = async () => {
  const mine = sql`(select slug from project where slug <> 'helpdesk')`;
  await sql`delete from action_record where project_slug in ${mine}`;
  await sql`delete from access_setting where version_id in (select id from version where project_slug in ${mine})`;
  await sql`delete from capability_record where project_slug in ${mine}`;
  await sql`delete from version where project_slug in ${mine}`;
  await sql`delete from project where slug <> 'helpdesk'`;
};
beforeAll(async () => {
  await push();
  await seed();
  rt = runtime();
  sql = makeSql();
  api = createAccessApi(sql, noSignIn).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects`;
});
beforeEach(clear);
afterAll(async () => {
  await clear();
  await seed();
  await new Promise((r) => api.close(r));
  await sql.end();
  await rt.close();
  await rt.sql.end();
});

async function post(path: string, body: unknown, type = "application/json") {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": type },
    body: JSON.stringify(body),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
const settings = async (slug = NEW.slug) =>
  (await (await fetch(`${base}/${slug}/settings`)).json()) as ProjectSettings;

describe("creating", () => {
  it("makes a project that is in the list, with everything that was entered", async () => {
    expect(await post("", { ...NEW, name: "  My Shop ", address: "https://API.example.com:443/" })).toEqual({
      status: 201,
      error: undefined,
    });
    expect(await settings()).toEqual({
      slug: "my-shop",
      name: "My Shop",
      address: "https://api.example.com",
      contact: "support@example.com",
      policy: NEW.policy,
      keyName: "APP_KEY_MY_SHOP",
      source: null,
      changed: { by: "sara", at: expect.any(String) },
      identity: null,
      identityChosen: null,
      liveIdentity: null,
      issuer: "https://platform.local",
      customerLogin: null,
      loginReturnUrl: "http://localhost:8423/signed-in",
      loginSecretName: "LOGIN_SECRET_MY_SHOP",
    });
    await settings("helpdesk"); // now theirs as well, and the list is by name
    const { projects } = (await (await fetch(`${base}/`)).json()) as { projects: unknown[] };
    expect(projects).toEqual([
      { slug: "helpdesk", name: "HelpDesk", live: 1 },
      { slug: "my-shop", name: "My Shop", live: null },
    ]);
  });

  it("starts with no version, no access, and nothing to analyze", async () => {
    await post("", NEW);
    const [n] =
      await sql`select (select count(*)::int from version where project_slug = 'my-shop') as versions`;
    expect(n?.versions).toBe(0);
    expect(await startAnalysis(sql, "my-shop", "sara")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("no code connected"),
    });
  });

  it("refuses a short name that is taken, and leaves that project alone", async () => {
    await post("", NEW);
    const again = await post("", { ...NEW, address: "https://other.example.com" });
    expect(again).toMatchObject({ status: 409, error: expect.stringContaining("already uses") });
    expect((await settings()).address).toBe("https://api.example.com");
    expect((await post("", { ...NEW, slug: "helpdesk" })).status).toBe(409);
    expect((await settings("helpdesk")).name).toBe("HelpDesk");
  });

  it("refuses it also when that project's key has another name, as an older one may", async () => {
    await post("", NEW);
    await sql`update project set app_key_secret_name = 'APP_KEY_OLD' where slug = 'my-shop'`;
    expect((await post("", { ...NEW, address: "https://other.example.com" })).status).toBe(409);
    expect((await settings()).address).toBe("https://api.example.com");
  });

  it("a draft is not shown as live", async () => {
    await post("", NEW);
    await sql`insert into version (id, project_slug, number, status) values ('shop-draft', 'my-shop', 1, 'draft')`;
    const { projects } = (await (await fetch(base)).json()) as { projects: unknown[] };
    expect(projects).toContainEqual({ slug: "my-shop", name: "My Shop", live: null });
  });

  it("two at the same moment make one", async () => {
    const both = await Promise.all([post("", NEW), post("", NEW)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("never shares another project's key", async () => {
    await post("", NEW);
    await sql`update project set app_key_secret_name = 'APP_KEY_OTHER' where slug = 'my-shop'`;
    expect((await post("", { ...NEW, slug: "other" })).status).toBe(409);
  });

  it("the key's setting cannot be chosen from the browser", async () => {
    expect((await post("", { ...NEW, keyName: "IDENTITY_SIGNING_JWK" })).status).toBe(422);
    expect((await post("", { ...NEW, app_key_secret_name: "DATABASE_URL" })).status).toBe(422);
    expect((await fetch(`${base}/my-shop/settings`)).status).toBe(404);
  });

  it.each([
    ["", "short name"],
    ["My-Shop", "short name"],
    ["my shop", "short name"],
    ["-shop", "short name"],
    ["shop-", "short name"],
    ["../helpdesk", "short name"],
    ["a".repeat(41), "short name"],
    ["health", "used by Gatehouse"],
  ])("refuses the short name %j", async (slug, why) => {
    expect(await post("", { ...NEW, slug })).toMatchObject({
      status: 422,
      error: expect.stringContaining(why),
    });
  });
  it.each(["a", "7", "a".repeat(40), "a-b-2"])("accepts the short name %j", async (slug) => {
    expect((await post("", { ...NEW, slug })).status).toBe(201);
  });

  it.each([
    ["name", " ", "Enter the app name"],
    ["name", "a\nb", "one line"],
    ["name", "a".repeat(81), "under 80"],
    ["contact", "", "Enter the owner contact"],
    ["contact", "ask Sara", "email address or a link"],
    ["contact", "javascript:alert(1)", "email address or a link"],
    ["contact", "http://example.com/help", "email address or a link"],
    ["policy", "  ", "what customers may do"],
    ["policy", "a".repeat(2001), "under 2000"],
  ])("refuses %s %j", async (field, value, why) => {
    const res = await post("", { ...NEW, [field]: value });
    expect(res).toMatchObject({ status: 422, error: expect.stringContaining(why) });
  });
  it("accepts a link as the contact", async () => {
    expect((await post("", { ...NEW, contact: "https://example.com/help" })).status).toBe(201);
  });
});

describe("the app address", () => {
  it.each([
    ["https://api.example.com/", "https://api.example.com"],
    [" https://api.example.com:8443 ", "https://api.example.com:8443"],
    ["http://localhost:4001", "http://localhost:4001"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["http://[::1]:3000", "http://[::1]:3000"],
  ])("%s is used as %s", (typed, origin) => {
    expect(appAddress(typed)).toEqual({ ok: true, origin });
  });
  it.each([
    ["", "full one"],
    ["api.example.com", "full one"],
    ["localhost:4001", "must start with https"],
    ["ftp://example.com", "must start with https"],
    ["file:///etc/passwd", "must start with https"],
    ["http://api.example.com", "must start with https"],
    ["http://169.254.169.254", "must start with https"],
    ["http://localhost.example.com", "must start with https"],
    ["http://127.0.0.1.example.com", "must start with https"],
    ["https://user:pw@example.com", "password out"],
    ["https://user@example.com", "password out"],
    ["https://example.com/api/v1", "only the start"],
    ["https://example.com/?a=1", "only the start"],
    ["https://example.com/#a", "only the start"],
  ])("%j is refused", (typed, why) => {
    expect(appAddress(typed)).toMatchObject({ ok: false, reason: expect.stringContaining(why) });
  });
  it("is refused by the API too, for a new project and for a change", async () => {
    const address = "http://api.example.com";
    expect((await post("", { ...NEW, address })).status).toBe(422);
    await post("", NEW);
    expect((await post("/my-shop/settings", { ...ENTERED, address })).status).toBe(422);
    expect((await settings()).address).toBe("https://api.example.com");
  });
});

describe("changing", () => {
  it("saves each field, and records who changed what, without the policy's text", async () => {
    await post("", NEW);
    const policy = "Customers may cancel their own orders.";
    const change = {
      name: "Shop",
      address: "https://b.example.com",
      contact: "b@example.com",
      policy,
      by: "tom",
    };
    expect((await post("/my-shop/settings", change)).status).toBe(200);
    expect(await settings()).toMatchObject({
      name: "Shop",
      address: "https://b.example.com",
      contact: "b@example.com",
      policy,
      keyName: "APP_KEY_MY_SHOP",
      changed: { by: "tom" },
    });
    const rows = await sql`select changed_by, changes from project_change order by id`;
    expect(rows.map((r) => r.changed_by)).toEqual(["sara", "tom"]);
    expect(rows[1]?.changes).toEqual({
      name: { from: "My Shop", to: "Shop" },
      address: { from: "https://api.example.com", to: "https://b.example.com" },
      contact: { from: "support@example.com", to: "b@example.com" },
      policy: "changed",
    });
    expect(JSON.stringify(rows)).not.toMatch(/their own orders/);
  });
  it("records nothing when nothing changed, and touches no other project", async () => {
    await post("", NEW);
    await post("/my-shop/settings", { ...ENTERED, by: "tom" });
    expect((await settings()).changed?.by).toBe("sara");
    await post("/my-shop/settings", { ...ENTERED, name: "Else" });
    expect((await settings("helpdesk")).name).toBe("HelpDesk");
  });
  it("cannot change the short name, and says when there is no such project", async () => {
    await post("", NEW);
    expect((await post("/my-shop/settings", { ...ENTERED, slug: "else" })).status).toBe(422);
    expect((await post("/nothing/settings", ENTERED)).status).toBe(404);
  });
});

describe("how the app learns who the customer is", () => {
  const CHOICE = {
    type: "signed_token",
    header: "X-Platform-Identity",
    audience: "my-shop",
    appChecks: true,
    by: "tom",
  };
  const SAVED = { type: "signed_token", header: "X-Platform-Identity", audience: "my-shop", ttlSeconds: 60 };
  const isChosen = async (slug = "my-shop") =>
    ((await (await fetch(`${base}/${slug}/dashboard`)).json()) as { project: { identity_chosen: boolean } })
      .project.identity_chosen;

  it("starts empty, is saved when chosen, and says who chose it", async () => {
    await post("", NEW);
    expect(await isChosen()).toBe(false);
    expect((await post("/my-shop/identity", CHOICE)).status).toBe(200);
    expect(await isChosen()).toBe(true);
    expect(await settings()).toMatchObject({
      identity: SAVED,
      identityChosen: { by: "tom", at: expect.any(String) },
      liveIdentity: null,
    });
    await post("/my-shop/identity", { ...CHOICE, header: "X-Who", by: "sara" });
    const rows =
      await sql`select changes from project_change where project_slug = 'my-shop' order by id desc`;
    expect(rows[0]?.changes).toEqual({
      identity: { from: SAVED, to: { ...SAVED, header: "X-Who" } },
      appChecks: true,
    });
  });
  it("another change afterwards does not hide who chose it", async () => {
    await post("", NEW);
    await post("/my-shop/identity", CHOICE);
    await post("/my-shop/settings", { ...ENTERED, name: "Else", by: "ann" });
    expect(await settings()).toMatchObject({ changed: { by: "ann" }, identityChosen: { by: "tom" } });
  });
  it.each([
    ["nothing chosen", { type: undefined }, "Choose how your app learns"],
    ["the customer's own token", { type: "forwarded_token" }, "does not work yet"],
    ["the plain header", { type: "header" }, "Choose how your app learns"],
    ["an unset one", { type: "unset" }, "Choose how your app learns"],
    ["no word that the app checks", { appChecks: undefined }, "your app checks the pass"],
    ["no", { appChecks: false }, "your app checks the pass"],
    ["the header of the app's key", { header: "Authorization" }, "used for something else"],
    ["another taken header", { header: "idempotency-KEY" }, "used for something else"],
    ["two headers in one", { header: "X-A\r\nX-B" }, "letters, numbers and hyphens"],
    ["no header", { header: "" }, "letters, numbers and hyphens"],
    ["no app name", { audience: " " }, "the name of your app in the pass"],
    ["something extra", { ttlSeconds: 86400 }, ""],
  ])("refuses %s", async (_name, change, why) => {
    await post("", NEW);
    expect(await post("/my-shop/identity", { ...CHOICE, ...change })).toMatchObject({
      status: 422,
      error: expect.stringContaining(why),
    });
    expect((await settings()).identity).toBeNull();
  });
  it("touches no other project, and one that is missing is not found", async () => {
    await post("", NEW);
    await post("/my-shop/identity", { ...CHOICE, header: "X-Who" });
    expect((await settings("helpdesk")).identity).toMatchObject({ header: "X-Platform-Identity" });
    expect((await settings("helpdesk")).liveIdentity).toMatchObject({ audience: "helpdesk" });
    expect((await post("/nothing/identity", CHOICE)).status).toBe(404);
  });
});

it("refuses a post that is not JSON, which another website could send", async () => {
  expect((await post("", NEW, "text/plain")).status).toBe(415);
  expect((await post("", NEW, "text/plain; application/json")).status).toBe(415);
  await post("", NEW);
  expect((await post("/my-shop/settings", { ...ENTERED, name: "x" }, "text/plain")).status).toBe(415);
  expect((await settings()).name).toBe("My Shop");
});

it("a customer's call goes to the entered address, with this project's key, and a change counts at once", async () => {
  const seen: { app: string; key?: string }[] = [];
  const apps = await Promise.all(
    ["first", "second"].map(async (app) => {
      const server = createServer((req, res) => {
        seen.push({ app, key: req.headers.authorization });
        res.end("[]");
      }).listen(0, "127.0.0.1");
      await new Promise((r) => server.once("listening", r));
      return { server, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    }),
  );
  const [first, second] = apps as [(typeof apps)[0], (typeof apps)[0]];
  process.env.APP_KEY_MY_SHOP = "key-of-my-shop";
  try {
    await post("", { ...NEW, address: first.address });
    // What analysis and publishing would write. They have their own tests.
    await sql`insert into version (id, project_slug, number, status) values ('shop-v1', 'my-shop', 1, 'live')`;
    await sql`insert into capability_record (id, project_slug, version_id, tool_name, description, input_schema,
        api_method, api_path, identity_mechanism, effect, safe_to_repeat, status)
      select 'shop-list', 'my-shop', 'shop-v1', 'list_orders', description, input_schema, 'GET', '/orders',
        identity_mechanism, effect, true, 'approved' from capability_record
      where project_slug = 'helpdesk' and tool_name = 'list_my_tickets'`;
    await sql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      values ('shop-alice', 'shop-v1', 'alice', 'list_orders', true)`;
    const call = async () =>
      callTool(rt.fetchHandler, {
        app: "my-shop",
        pass: await mintPass("alice", "my-shop"),
        tool: "list_orders",
        args: {},
      });
    await call();
    await post("/my-shop/settings", { ...ENTERED, address: second.address });
    await call();
    expect(seen).toEqual([
      { app: "first", key: "Bearer key-of-my-shop" },
      { app: "second", key: "Bearer key-of-my-shop" },
    ]);
  } finally {
    delete process.env.APP_KEY_MY_SHOP;
    for (const a of apps) a.server.close();
  }
});
