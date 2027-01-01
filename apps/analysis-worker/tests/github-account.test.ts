/**
 * Slice 19: "Connect GitHub". Whose GitHub account it is, and which repositories come with it.
 *
 * What these tests prove:
 *   - only GitHub says who somebody is: a number in the address counts for nothing
 *   - an answer from GitHub works once, in the browser and for the developer that asked
 *   - only repositories where the developer is an admin are offered, and that is asked again each time
 *   - one developer never sees or uses the connection of another
 *   - a developer's pass at GitHub is always ended, and is in no row and no message
 *
 * GitHub is a stand-in on this computer, which checks what the real one checks.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appFromEnv, connectGithub } from "@packages/github";
import { noticeText } from "@packages/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FakeGithub,
  type FakeRepository,
  OMAR,
  SARA,
  standInForGithub,
} from "../../../packages/github/tests/stand-in.js";
import { makeSql } from "../../request-handler/src/db.js";
import { GITHUB_COOKIE } from "../../request-handler/src/github-connection.js";
import type { GithubState } from "../../request-handler/src/github-source.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInAs } from "../../request-handler/tests/signed-in.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { workOnce } from "../src/worker.js";
import { RECORDED, recordedModel } from "./recorded-model.js";

const ISSUER = "http://github-account-tests";
const WEBSITE = noSignIn.website;
const APP = `import express from "express";
const app = express();
app.get("/orders", requireCustomer, (req, res) => { res.json(orders.filter((o) => o.owner === req.customer.id)); });
`;
const FILES = { "package.json": JSON.stringify({ dependencies: { express: "5" } }), "src/server.js": APP };

let github: FakeGithub;
let sql: ReturnType<typeof makeSql>;
let api: Server;
let base: string;
let shop: FakeRepository;
let omars: FakeRepository;
let sara: Browser;
let omar: Browser;
const logged: string[] = [];
const oldEnv = { ...process.env };

/** A browser: it keeps the cookies it is given. */
class Browser {
  cookies = new Map<string, string>();
  constructor(signedIn = "") {
    if (signedIn) this.keep(signedIn);
  }
  keep(cookie: string) {
    const [name = "", value = ""] = (cookie.split(";")[0] ?? "").split("=");
    if (value) this.cookies.set(name, value);
    else this.cookies.delete(name);
  }
  async open(url: string, body?: object) {
    const res = await fetch(url.replace(WEBSITE, base), {
      redirect: "manual",
      method: body ? "POST" : "GET",
      headers: {
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) this.keep(c);
    return { status: res.status, to: res.headers.get("location") ?? "", res };
  }
  /** Leaves for GitHub and clicks Authorize there. Gives the address GitHub sends them back to. */
  async leave(address = "?project=gh-sara") {
    const { to } = await this.open(`${WEBSITE}/auth/github/connect${address}`);
    return (await fetch(to, { redirect: "manual" })).headers.get("location") ?? "";
  }
  connect = async (address?: string) => (await this.open(await this.leave(address))).to;
  state = async (slug: string) =>
    (await (await this.open(`${base}/projects/${slug}/github`)).res.json()) as GithubState;
  async pick(slug: string, r: FakeRepository) {
    const { res } = await this.open(`${base}/projects/${slug}/github/connect`, {
      repositoryId: String(r.id),
      branch: "main",
    });
    return { status: res.status, error: ((await res.json()) as { error?: string }).error };
  }
}

const names = (s: GithubState) => (s.state === "ready" ? s.repositories.map((r) => r.fullName) : s.state);
const rows = () => sql`
  select d.username, c.github_user_id, c.login from github_connection c join developer d on d.id = c.developer_id
  where d.issuer = ${ISSUER} order by 1`;
const clear = async () => {
  for (const t of ["proposal", "source_index"]) {
    await sql`delete from ${sql(t)} where job_id in (select id from job where project_slug like 'gh-%')`;
  }
  for (const t of ["capability_record", "version", "job", "ai_consent", "project_change"]) {
    await sql`delete from ${sql(t)} where project_slug in ('gh-sara', 'gh-omar')`;
  }
  await sql`delete from project where slug in ('gh-sara', 'gh-omar')`;
  await sql`delete from developer where issuer = ${ISSUER}`;
};

beforeAll(async () => {
  await push();
  sql = makeSql();
  github = await standInForGithub();
  api = createAccessApi(sql, noSignIn, () => {
    const app = appFromEnv();
    return app && connectGithub(app, github.places);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  vi.spyOn(console, "error").mockImplementation((...said) => void logged.push(said.join(" ")));
});
beforeEach(async () => {
  Object.assign(process.env, github.env);
  await clear();
  await sql`delete from worker`;
  await sql`delete from job where status = 'submitted'`;
  await sql`insert into worker (id, provider, model_id, model_grade) values ('w', 'groq', 'm', 'demo')`;
  sara = new Browser(await signedInAs(sql, "sara", ISSUER));
  omar = new Browser(await signedInAs(sql, "omar", ISSUER));
  for (const who of ["sara", "omar"]) {
    await sql`
      insert into project (slug, name, api_base_url, app_key_secret_name, source_policy, owner_id)
      select ${`gh-${who}`}, 'Shop', 'https://api.example.com', ${`APP_KEY_${who}`}, 'Own orders only.', id
      from developer where issuer = ${ISSUER} and username = ${who}`;
  }
  github.repositories.length = 0;
  shop = await github.add("sara/shop", FILES);
  omars = await github.add("omar/shop", FILES, { admins: [OMAR.id], readers: [SARA.id] });
  Object.assign(github, {
    person: SARA,
    nameTakenBy: undefined,
    suspended: false,
    people: [{ ...SARA }, { ...OMAR }],
  });
  github.trouble = { times: 0, status: 500, headers: {} };
  github.seen.length = 0;
  logged.length = 0;
});
afterEach(async () => {
  // Every pass was ended, and none is written down, whatever happened.
  const given = [...github.passes, ...github.userPasses];
  expect(given.filter(([, p]) => !p.ended)).toEqual([]);
  const kept = JSON.stringify([
    logged,
    await sql`select * from github_connection`,
    await sql`select * from project_change where project_slug like 'gh-%'`,
    await sql`select * from job where project_slug like 'gh-%'`,
  ]);
  for (const s of [...given.map(([k]) => k), github.secret]) expect(kept).not.toContain(s);
  github.passes.clear();
  github.userPasses.clear();
});
afterAll(async () => {
  await clear();
  await sql`delete from worker`;
  for (const k of Object.keys(github.env)) {
    if (oldEnv[k] === undefined) delete process.env[k];
    else process.env[k] = oldEnv[k];
  }
  await new Promise((r) => api.close(r));
  await github.close();
  await sql.end();
  vi.restoreAllMocks();
});

describe("connecting an account", () => {
  it("leads to GitHub with a question that only this browser can use the answer of", async () => {
    const { status, to, res } = await sara.open(`${WEBSITE}/auth/github/connect?project=gh-sara`);
    const url = new URL(to);
    const q = Object.fromEntries(url.searchParams);
    expect(status).toBe(302);
    expect(url.origin + url.pathname).toBe(`${github.places.web}/login/oauth/authorize`);
    expect(q).toEqual({
      client_id: github.clientId,
      redirect_uri: `${WEBSITE}/auth/github/callback`,
      state: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
      allow_signup: "false",
      prompt: "select_account",
    });
    const [cookie = ""] = res.headers.getSetCookie();
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/auth/github");
    // The answer to the challenge stays here.
    const verifier = cookie.split("=")[1]?.split(".")[1] as string;
    expect(to).not.toContain(verifier);
    const again = await sara.open(`${WEBSITE}/auth/github/connect?project=gh-sara`);
    expect(new URL(again.to).searchParams.get("state")).not.toBe(q.state);
  });

  it("comes back to the project, and offers only repositories where they are an admin", async () => {
    expect(await sara.state("gh-sara")).toEqual({ state: "not-connected" });
    await github.add("sara/hidden", {}, { allowed: false });
    await github.add("other/thing", {}, { admins: [], private: false });
    expect(await sara.connect()).toBe(`${WEBSITE}/settings?project=gh-sara`);
    expect(await sara.state("gh-sara")).toMatchObject({ state: "ready", login: "sara-gh" });
    expect(names(await sara.state("gh-sara"))).toEqual(["sara/shop"]);
    expect([...(await rows())]).toEqual([
      { username: "sara", github_user_id: String(SARA.id), login: "sara-gh" },
    ]);
    expect([...github.userPasses.values()]).toEqual([{ person: SARA.id, ended: true }]);
  });

  it("finds every repository, also on the second page", async () => {
    for (let i = 0; i < 120; i++) {
      github.repositories.push({ ...shop, id: 5000 + i, full_name: `sara/r${i}` });
    }
    await sara.connect();
    expect(names(await sara.state("gh-sara"))).toHaveLength(121);
  });

  it("offers nothing while the app is suspended, or has access to nothing", async () => {
    github.suspended = true;
    await sara.connect();
    expect(names(await sara.state("gh-sara"))).toEqual([]);
    github.suspended = false;
    shop.allowed = false;
    omars.allowed = false;
    await sara.connect();
    expect(names(await sara.state("gh-sara"))).toEqual([]);
  });

  it("knows the account the next time, and asks which one for another", async () => {
    await sara.connect();
    const at = async (more: string) =>
      new URL((await sara.open(`${WEBSITE}/auth/github/connect?project=gh-sara${more}`)).to).searchParams;
    expect((await at("")).get("login")).toBe("sara-gh");
    expect((await at("")).has("prompt")).toBe(false);
    expect((await at("&switch=1")).has("login")).toBe(false);
    expect((await at("&switch=1")).get("prompt")).toBe("select_account");
    github.person = OMAR;
    await sara.connect("?project=gh-sara&switch=1");
    expect(await sara.state("gh-sara")).toMatchObject({ login: "omar-gh" });
    expect(await rows()).toHaveLength(1);
  });

  it("can be forgotten, and then nothing is read any more", async () => {
    await sara.connect();
    github.person = OMAR;
    await omar.connect("?project=gh-omar");
    expect((await sara.open(`${base}/auth/github/forget`, {})).status).toBe(200);
    expect(await sara.state("gh-sara")).toEqual({ state: "not-connected" });
    expect((await rows()).map((r) => r.username)).toEqual(["omar"]);
    expect(await sara.pick("gh-sara", shop)).toEqual({
      status: 409,
      error: "Connect your GitHub account first.",
    });
  });
});

describe("somebody else's installation", () => {
  it("a number in the address counts for nothing", async () => {
    // What GitHub adds after an installation, and what anybody can write there.
    expect(await sara.connect("?project=gh-sara")).toContain("project=gh-sara");
    const to = await sara.connect("?installation_id=99&setup_action=install&github_user_id=502");
    expect(to).toBe(`${WEBSITE}/settings?project=gh-sara`); // the project is still known
    expect([...(await rows())]).toMatchObject([{ github_user_id: String(SARA.id) }]);
    expect(names(await sara.state("gh-sara"))).toEqual(["sara/shop"]);
    expect(github.seen.some((s) => s.includes("99"))).toBe(false);
  });

  it("Omar sees and uses nothing of what Sara connected", async () => {
    await sara.connect();
    expect(await omar.state("gh-omar")).toEqual({ state: "not-connected" });
    expect(await omar.pick("gh-omar", shop)).toMatchObject({ status: 409 });
    github.person = OMAR;
    await omar.connect("?project=gh-omar");
    expect(names(await omar.state("gh-omar"))).toEqual(["omar/shop"]);
    expect(await omar.pick("gh-omar", shop)).toMatchObject({
      status: 409,
      error: expect.stringContaining("not one of the repositories you can connect"),
    });
    expect(await omar.pick("gh-omar", omars)).toMatchObject({ status: 200 });
    expect(names(await sara.state("gh-sara"))).toEqual(["sara/shop"]);
  });

  it("does not lead back to another developer's project", async () => {
    expect(await sara.connect("?project=gh-omar")).toBe(`${WEBSITE}/settings`);
    expect(await sara.connect("?project=nothing")).toBe(`${WEBSITE}/settings`);
  });

  it("an answer of somebody else's sign-in is refused", async () => {
    // Omar sends Sara the address that GitHub gave him, to have his account connected as hers.
    github.person = OMAR;
    const his = await omar.leave("?project=gh-omar");
    const failed = `${WEBSITE}/settings?github=failed`;
    expect((await sara.open(his)).to).toBe(failed); // she had not started anything
    await sara.leave();
    expect((await sara.open(his)).to).toBe(failed); // she had, with another question
    expect(github.userPasses.size).toBe(0);
    expect(await rows()).toHaveLength(0);
    expect((await omar.open(his)).to).toBe(`${WEBSITE}/settings?project=gh-omar`);
  });

  it("an answer that another developer asked for in the same browser is refused", async () => {
    const back = await sara.leave();
    const same = new Browser();
    for (const [k, v] of omar.cookies) same.cookies.set(k, v);
    same.cookies.set(GITHUB_COOKIE, sara.cookies.get(GITHUB_COOKIE) as string);
    expect((await same.open(back)).to).toBe(`${WEBSITE}/settings?github=failed`);
    expect(await rows()).toHaveLength(0);
  });

  it("an answer works once, and only with its state", async () => {
    const back = await sara.leave();
    const without = new URL(back);
    without.searchParams.delete("state");
    const copy = new Browser();
    copy.cookies = new Map(sara.cookies);
    expect((await copy.open(without.href)).to).toContain("github=failed");
    expect(copy.cookies.has(GITHUB_COOKIE)).toBe(false); // and that question is over
    expect((await copy.open(back)).to).toContain("github=failed");
    expect((await sara.open(back)).to).not.toContain("failed");
    github.seen.length = 0;
    // After connecting, the cookie has no state. An empty one in the address is not a match.
    expect((await sara.open(`${WEBSITE}/auth/github/callback?state=&code=x`)).to).toContain("github=failed");
    expect(github.seen).toEqual([]); // GitHub was not even asked
    const second = await sara.leave();
    await sara.open(second);
    github.seen.length = 0;
    expect((await sara.open(second)).to).toContain("github=failed");
    expect(github.userPasses.size).toBe(2);
    expect(github.seen).toEqual([]);
  });

  it("nobody gets anywhere without signing in to Gatehouse", async () => {
    const nobody = new Browser();
    expect((await nobody.open(`${WEBSITE}/auth/github/connect`)).to).toBe(`${WEBSITE}/login`);
    const back = await sara.leave();
    nobody.cookies.set(GITHUB_COOKIE, sara.cookies.get(GITHUB_COOKIE) as string);
    expect((await nobody.open(back)).to).toBe(`${WEBSITE}/login`);
    expect((await nobody.open(`${base}/auth/github/forget`, {})).status).toBe(401);
    expect(await rows()).toHaveLength(0);
  });
});

describe("when GitHub says no", () => {
  it("says so when they did not authorize it, and keeps what was there", async () => {
    await sara.connect();
    github.person = undefined;
    expect(await sara.connect()).toBe(`${WEBSITE}/settings?project=gh-sara&github=refused`);
    expect(await rows()).toHaveLength(1);
  });

  it("a wrong client secret connects nobody, and is in no message", async () => {
    process.env.GITHUB_APP_CLIENT_SECRET = "wrong-secret-of-ours";
    expect(await sara.connect()).toBe(`${WEBSITE}/settings?project=gh-sara&github=failed`);
    expect(logged.join()).toContain("incorrect_client_credentials");
    expect(logged.join()).not.toContain("wrong-secret-of-ours");
    expect(await rows()).toHaveLength(0);
  });

  it("without a client secret nobody is sent to GitHub for nothing", async () => {
    process.env.GITHUB_APP_CLIENT_SECRET = "";
    const { to } = await sara.open(`${WEBSITE}/auth/github/connect?project=gh-sara`);
    expect(to).toBe(`${WEBSITE}/settings?project=gh-sara&github=failed`);
    expect(await sara.state("gh-sara")).toEqual({ state: "no-secret" });
  });

  it("ends the sign-in also when something went wrong after it", async () => {
    const back = await sara.leave();
    github.people = []; // the account is gone
    expect((await sara.open(back)).to).toContain("github=failed");
    expect([...github.userPasses.values()]).toEqual([{ person: SARA.id, ended: true }]);
  });

  it("the command that saves the secret can tell a right one from a wrong one", async () => {
    const app = connectGithub(appFromEnv() as NonNullable<ReturnType<typeof appFromEnv>>, github.places);
    expect(await app.accepts(github.secret)).toBe(true);
    await expect(app.accepts("another")).rejects.toThrow("does not accept this client secret");
  });
});

describe("admin is asked again", () => {
  const work = async () => {
    const { model, prompts } = recordedModel([{ object: RECORDED["GET /tickets"] }]);
    const done = await workOnce(sql, "w", {
      repoPath: ".",
      model,
      provider: "groq",
      limits: { maxSeconds: 60, maxCostUsd: 2 },
      github: github.places,
    });
    return { sent: prompts.length, out: done?.out };
  };
  const start = async () => {
    const { status } = await sara.open(`${base}/projects/gh-sara/analyses`, {
      agreedNotice: noticeText("groq"),
      agreedRepository: String(shop.id),
    });
    expect(status).toBe(202);
  };
  const nothingRead = () => github.seen.some((s) => s.includes(".git/") || s.includes("/commits/"));

  it("when a repository is connected", async () => {
    await sara.connect();
    Object.assign(shop, { admins: [], readers: [SARA.id] });
    github.seen.length = 0;
    expect(await sara.pick("gh-sara", shop)).toMatchObject({
      status: 409,
      error: expect.stringContaining("not an admin of sara/shop"),
    });
    expect(nothingRead()).toBe(false);
  });

  it("before each analysis", async () => {
    await sara.connect();
    expect((await sara.pick("gh-sara", shop)).status).toBe(200);
    await start();
    expect((await work()).sent).toBeGreaterThan(0);
    await start();
    Object.assign(shop, { admins: [OMAR.id], readers: [SARA.id], private: false });
    github.seen.length = 0;
    expect(await work()).toMatchObject({
      sent: 0,
      out: { ok: false, reason: expect.stringContaining("not an admin of sara/shop") },
    });
    expect(nothingRead()).toBe(false);
  });

  it("by the number of the account: somebody who took its old name gets nothing", async () => {
    await sara.connect();
    github.people = [
      { ...SARA, login: "sara-new" },
      { id: 900, login: "sara-gh" },
    ];
    expect((await sara.pick("gh-sara", shop)).status).toBe(200); // she has another name now
    github.nameTakenBy = 900;
    expect((await sara.pick("gh-sara", shop)).status).toBe(409);
    github.nameTakenBy = undefined;
    shop.admins = [900];
    expect((await sara.pick("gh-sara", shop)).status).toBe(409);
    github.people = [{ id: 900, login: "sara-gh" }]; // hers is gone
    expect((await sara.pick("gh-sara", shop)).status).toBe(409);
  });

  it("and an analysis needs a connected account of the project's owner", async () => {
    await sara.connect();
    await sara.pick("gh-sara", shop);
    github.person = OMAR;
    await omar.connect("?project=gh-omar");
    await start();
    await sara.open(`${base}/auth/github/forget`, {});
    github.seen.length = 0;
    expect(await work()).toMatchObject({
      sent: 0,
      out: { reason: expect.stringContaining("Connect GitHub on the Project settings page") },
    });
    expect(github.seen).toEqual([]);
  });
});
