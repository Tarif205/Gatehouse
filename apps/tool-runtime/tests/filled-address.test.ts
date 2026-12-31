/**
 * Slice 7: tools whose address has a part to fill in, such as `/orders/{orderId}`.
 *
 * What these tests prove:
 *   - the value reaches the app where it belongs, and is not sent a second time
 *   - no value can leave the address, or turn it into the address of another operation; the app is
 *     never contacted then, and what was typed is not in the record
 *   - THE APP decides whose order it is: Gatehouse says who asks, and passes on the app's "no"
 *   - the part that says who the customer is comes from the checked pass only, once a person turned
 *     that on: nobody can type it, and each customer reaches their own
 *   - from the Express sample's code to a customer's call: analysis, approval, publishing, use
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { addressesToAvoid, customerInAddress, fillAddress, pathParameters } from "@packages/shared";
import { importJWK, jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { readSource, runOneJob } from "../../analysis-worker/src/analyse.js";
import { connect } from "../../analysis-worker/src/db.js";
import { writeProposals } from "../../analysis-worker/src/proposal.js";
import { agree, recordedModel } from "../../analysis-worker/tests/recorded-model.js";
import { confirmTool, prepareAccess, publish } from "../../request-handler/src/publishing.js";
import { decide, readReview } from "../../request-handler/src/reviewing.js";
import { callApp } from "../src/app-caller.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, callToolModern, IDENTITY_KEYS, runtime } from "./helpers.js";

/** For addresses that do not say who the customer is. */
const NOBODY = { name: null, customerId: "alice" };

describe("filling in", () => {
  const ORDER = "/orders/{orderId}";
  it.each([
    ["a number", ORDER, { orderId: 42 }, "/orders/42"],
    ["a text", ORDER, { orderId: "a-1_b" }, "/orders/a-1_b"],
    ["spaces and signs", ORDER, { orderId: "a b?c#d&e;f" }, "/orders/a%20b%3Fc%23d%26e%3Bf"],
    ["other languages", ORDER, { orderId: "é" }, "/orders/%C3%A9"],
    ["dots inside", ORDER, { orderId: "v1..2" }, "/orders/v1..2"],
    ["two parts", "/a/{x}/b/{y}", { x: 1, y: "$&" }, "/a/1/b/%24%26"],
    ["the same part twice", "/a/{x}/b/{x}", { x: 1 }, "/a/1/b/1"],
    ["a part of a part", "/files/{name}.pdf", { name: "may" }, "/files/may.pdf"],
    ["capitals stay", "/Orders/{orderId}", { orderId: "AbC" }, "/Orders/AbC"],
  ])("%s", (_name, address, inputs, to) => {
    expect(fillAddress(address, inputs, [], NOBODY)).toEqual({ ok: true, address: to, rest: {} });
  });

  it("only what is not in the address is left to send", () => {
    expect(fillAddress(ORDER, { orderId: 1, note: "x" }, [], NOBODY)).toMatchObject({ rest: { note: "x" } });
    expect(fillAddress("/orders", { orderId: 1 }, null, NOBODY)).toEqual({
      ok: true,
      address: "/orders",
      rest: { orderId: 1 },
    });
  });

  it.each([
    ["missing", undefined, /missing/],
    ["empty", "", /empty/],
    ["only spaces", "  ", /empty/],
    ["one dot", ".", /change the address/],
    ["two dots", "..", /change the address/],
    ["a slash", "1/delete", /not allowed/],
    ["a slash the other way", "1\\delete", /not allowed/],
    ["encoded already", "%2e%2e", /not allowed/],
    ["a new line", "1\n2", /not allowed/],
    ["half a sign", "\ud800", /not valid text/],
    ["too long", "x".repeat(201), /too long/],
    ["a number that lost its last digits", 12345678901234567890, /too large/],
    ["nothing", null, /text or a number/],
    ["a list", ["1"], /text or a number/],
    ["an object", { a: 1 }, /text or a number/],
  ])("%s is refused, and is not quoted", (_name, orderId, why) => {
    const out = fillAddress(ORDER, orderId === undefined ? {} : { orderId }, [], NOBODY);
    expect(out).toMatchObject({ ok: false, reason: expect.stringMatching(why) });
    if (typeof orderId === "string" && orderId.trim() && orderId !== ".") {
      expect((out as { reason: string }).reason).not.toContain(orderId);
    }
  });
  it("two parts cannot make a step back together", () => {
    expect(fillAddress("/a/{x}{y}", { x: ".", y: "." }, [], NOBODY)).toMatchObject({ ok: false });
  });
  it("a name every object has is not an input", () => {
    expect(fillAddress("/a/{constructor}", {}, [], NOBODY)).toMatchObject({ ok: false });
  });
});

describe("the address of another operation", () => {
  it("knows which others a value could turn it into", () => {
    const others = ["/orders", "/orders/{orderId}", "/orders/export", "/orders/{orderId}/items", "/x/export"];
    expect(addressesToAvoid("/orders/{orderId}", others)).toEqual(["/orders/export"]);
    expect(addressesToAvoid("/a/{x}/b", ["/a/{y}/{z}", "/a/me/{z}", "/A/you/b"])).toEqual([
      "/a/me/{z}",
      "/A/you/b",
    ]);
    expect(addressesToAvoid("/orders", others)).toEqual([]);
  });
  it.each(["export", "EXPORT", "export.json"])("refuses %s", (orderId) => {
    const out = fillAddress("/orders/{orderId}", { orderId }, ["/orders/export"], NOBODY);
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("another operation") });
  });
  it("and allows what only looks like it", () => {
    for (const orderId of ["exports", "my-export", 7]) {
      expect(
        fillAddress("/orders/{orderId}", { orderId }, ["/orders/export", "/orders/export/x"], NOBODY).ok,
      ).toBe(true);
    }
    expect(fillAddress("/a/{x}/b", { x: "me" }, ["/a/me/{z}"], NOBODY).ok).toBe(false);
    expect(fillAddress("/a/{x}/b", { x: "you" }, ["/a/me/{z}"], NOBODY).ok).toBe(true);
  });
  it("a shorter address is another one", () => {
    expect(fillAddress("/orders/{orderId}", { orderId: 1 }, ["/orders"], NOBODY).ok).toBe(true);
  });
  it("without knowing them, nothing is filled in", () => {
    expect(fillAddress("/orders/{orderId}", { orderId: 1 }, null, NOBODY)).toMatchObject({ ok: false });
  });
});

describe("the part that says who the customer is", () => {
  const ADDRESS = "/users/{userId}/orders";
  const mine = (customerId: string, name: string | null = "userId") => ({ name, customerId });
  it.each([
    ["/users/{userId}/orders", "userId"],
    ["/customers/{customer_id}", "customer_id"],
    ["/accounts/{accountId}/o/{orderId}", "accountId"],
    ["/orders/{orderId}", null],
    ["/a/{id}", null],
    ["/orders", null],
  ])("%s: %s", (address, name) => {
    expect(customerInAddress(address)).toEqual({ name });
  });
  it.each(["/orgs/{orgId}", "/t/{token}", "/tenants/{tenantId}/x", "/users/{userId}/of/{customerId}"])(
    "%s cannot be used, whatever is turned on",
    (address) => {
      expect(customerInAddress(address)).toEqual({ name: null, refused: expect.any(String) });
      const names = Object.fromEntries(pathParameters(address).map((n) => [n, "1"]));
      expect(fillAddress(address, names, [], mine("alice", pathParameters(address)[0] ?? null)).ok).toBe(
        false,
      );
    },
  );
  it("comes from the pass, never from what was typed", () => {
    expect(fillAddress(ADDRESS, { page: 2 }, [], mine("alice"))).toEqual({
      ok: true,
      address: "/users/alice/orders",
      rest: { page: 2 },
    });
    const typed = fillAddress(ADDRESS, { userId: "bob" }, [], mine("alice"));
    expect(typed).toMatchObject({ address: "/users/alice/orders" });
  });
  it("only when a developer turned it on, for that part", () => {
    for (const name of [null, "orderId", "userid"]) {
      expect(fillAddress(ADDRESS, { userId: "alice" }, [], mine("alice", name))).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not turned on"),
      });
    }
  });
  it.each(["..", ".", "", "a/b", "a\\b", "%2e%2e", "a\nb", "x".repeat(201)])(
    "an odd ID in the pass (%j) is refused like any other value",
    (id) => {
      expect(fillAddress(ADDRESS, {}, [], mine(id)).ok).toBe(false);
    },
  );
  it("an ID that makes the address of another operation is refused", () => {
    expect(fillAddress("/users/{userId}", {}, ["/users/export"], mine("export")).ok).toBe(false);
    expect(fillAddress("/users/{userId}", {}, ["/users/export"], mine("alice")).ok).toBe(true);
  });
});

// --- with a real database, the real runtime and an app that checks who asks ---------------------

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SHOP = "fixtures/samples/express-shop";
const SLUG = "address-shop";
const SIGNED = {
  type: "signed_token" as const,
  header: "X-Platform-Identity",
  audience: SLUG,
  ttlSeconds: 60,
};
let app: Server;
let seen: { method?: string; url?: string; body: string; customer?: string }[] = [];
let rt: ReturnType<typeof runtime>;
let workerSql: ReturnType<typeof connect>;
let alice: string;
let bob: string;

/** Order 1 is Alice's. Like the sample, it answers "no such order" to anybody else. */
beforeAll(async () => {
  app = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const key = await importJWK(IDENTITY_KEYS.publicJwk, "EdDSA");
    const { payload } = await jwtVerify(String(req.headers["x-platform-identity"]), key, { audience: SLUG });
    seen.push({ method: req.method, url: req.url, body, customer: payload.sub });
    res.setHeader("content-type", "application/json");
    if (/\/(users|customers)\//.test(req.url ?? "")) {
      const own = req.url?.includes(`/${payload.sub}/orders`);
      res.statusCode = own ? 200 : 403;
      return res.end(JSON.stringify(own ? { ordersOf: payload.sub } : { error: "not your account" }));
    }
    const isHers = payload.sub === "alice" && /\/orders\/1(\/|$|\?)/.test(req.url ?? "");
    res.statusCode = isHers ? 200 : 404;
    res.end(JSON.stringify(isHers ? { orderId: 1, status: "sent" } : { error: "no such order" }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  await push();
  await seed();
  rt = runtime();
  workerSql = connect();
  process.env.APP_KEY_ADDRESS_SHOP = "key-of-the-shop";
  await clean();
  await rt.sql`insert into project ${rt.sql({
    slug: SLUG,
    name: "Address shop",
    api_base_url: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
    app_key_secret_name: "APP_KEY_ADDRESS_SHOP",
    source_ref: "HEAD",
    source_subpath: SHOP,
  })}`;
  await agree(workerSql, "ollama", SLUG);
  alice = await mintPass("alice", SLUG);
  bob = await mintPass("bob", SLUG);
});
afterAll(async () => {
  await clean();
  delete process.env.APP_KEY_ADDRESS_SHOP;
  await workerSql.end();
  await rt.close();
  await rt.sql.end();
  app.close();
});
beforeEach(() => {
  seen = [];
});

/** Only what this file made. */
async function clean() {
  const { sql } = rt;
  await sql`delete from action_claim where project_slug = ${SLUG}`;
  await sql`delete from action_record where project_slug = ${SLUG}`;
  await sql`delete from review_decision where proposal_id in (select id from proposal where project_slug = ${SLUG})`;
  await sql`delete from finding where proposal_id in (select id from proposal where project_slug = ${SLUG})`;
  await sql`delete from proposal where project_slug = ${SLUG}`;
  await sql`delete from access_change where version_id in (select id from version where project_slug = ${SLUG})`;
  await sql`delete from access_setting where version_id in (select id from version where project_slug = ${SLUG})`;
  await sql`delete from capability_record where project_slug = ${SLUG}`;
  await sql`delete from version where project_slug = ${SLUG}`;
  await sql`delete from source_index where job_id in (select id from job where project_slug = ${SLUG})`;
  await sql`delete from job where project_slug = ${SLUG}`;
  await sql`delete from ai_consent where project_slug = ${SLUG}`;
  await sql`delete from project where slug = ${SLUG}`;
}

/** A live tool, as analysis and publishing would have written it. */
async function live(tool: Record<string, unknown>) {
  const version = randomUUID();
  await workerSql`update version set status = 'old' where project_slug = ${SLUG} and status = 'live'`;
  await workerSql`insert into version (id, project_slug, number, status)
    select ${version}, ${SLUG}, coalesce(max(number), 0) + 1, 'live' from version where project_slug = ${SLUG}`;
  await workerSql`insert into capability_record ${workerSql({
    id: randomUUID(),
    project_slug: SLUG,
    version_id: version,
    tool_name: "the_tool",
    description: "x",
    effect: "x",
    input_schema: workerSql.json({
      type: "object",
      properties: { orderId: {}, note: {} },
    }) as never,
    api_method: "GET",
    api_path: "/orders/{orderId}",
    other_addresses: workerSql.json(["/orders/export"]) as never,
    identity_mechanism: workerSql.json(SIGNED) as never,
    safe_to_repeat: true,
    status: "approved",
    ...tool,
  })}`;
  await workerSql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
    values (${randomUUID()}, ${version}, 'alice', 'the_tool', true)`;
  return version;
}
const call = async (args: Record<string, unknown>, pass = alice, tool = "the_tool") => {
  const { payload } = await callTool(rt.fetchHandler, { app: SLUG, pass, tool, args });
  const result = payload?.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
  return { ok: !!result && !result.isError, text: result?.content?.[0]?.text ?? JSON.stringify(payload) };
};
const lastRecord = async () =>
  (
    await rt.sql`select * from action_record where project_slug = ${SLUG} order by created_at desc limit 1`
  )[0];

describe("a call", () => {
  it.each([
    ["GET", "/orders/1?note=hi", ""],
    ["DELETE", "/orders/1?note=hi", ""],
    ["PATCH", "/orders/1", '{"note":"hi"}'],
    ["POST", "/orders/1", '{"note":"hi"}'],
  ])("%s: the value is in the address, and nowhere else", async (api_method, url, body) => {
    await live({ api_method });
    expect((await call({ orderId: 1, note: "hi" })).ok).toBe(true);
    expect(seen).toEqual([{ method: api_method, url, body, customer: "alice" }]);
  });

  it.each(["..", "1/../../admin", "%2e%2e", "export", "Export", ""])(
    "%j is refused at check 4: the app is not contacted, and the record does not repeat it",
    async (orderId) => {
      await live({});
      const out = await call({ orderId });
      expect(out.ok).toBe(false);
      expect(out.text).toContain("Those inputs are not valid");
      expect(seen).toEqual([]);
      const record = await lastRecord();
      expect(record).toMatchObject({ outcome: "refused", app_called: false });
      const checks = record?.checks as { check: string; passed: boolean }[];
      expect(checks.map((c) => [c.check, c.passed])).toEqual([
        ["pass_valid", true],
        ["tool_live", true],
        ["customer_allowed", true],
        ["inputs_correct", false],
      ]);
      if (orderId.length > 2) expect(JSON.stringify(checks)).not.toContain(orderId);
    },
  );

  it("nobody is asked to confirm something that will be refused", async () => {
    await live({ needs_confirmation: true, api_method: "POST" });
    const ask = async (orderId: unknown) =>
      (
        await callToolModern(rt.fetchHandler, {
          app: SLUG,
          pass: alice,
          tool: "the_tool",
          args: { orderId },
          canElicit: true,
        })
      ).raw;
    expect(await ask("export")).not.toContain("inputRequests");
    expect(await ask(1)).toContain("inputRequests"); // the same call with a good value does ask
    expect(seen).toEqual([]);
  });

  it("a customer without permission learns nothing about the value", async () => {
    await live({});
    expect((await call({ orderId: ".." }, bob)).text).toContain("do not have permission");
  });

  it("a tool from before this is not used, and an address without such a part does not mind", async () => {
    await live({ other_addresses: null });
    expect((await call({ orderId: 1 })).text).toContain("not set up correctly");
    expect(seen).toEqual([]);
    await live({ other_addresses: null, api_path: "/orders/1" });
    expect((await call({})).ok).toBe(true);
  });

  it("the last step refuses too, and the app's key never goes to another server", async () => {
    await live({});
    const [row] = await rt.sql`select api_base_url from project where slug = ${SLUG}`;
    const send = (apiPath: string, inputs: Record<string, unknown>) =>
      callApp({
        project: { apiBaseUrl: row?.api_base_url } as never,
        record: { apiMethod: "GET", apiPath, otherAddresses: [], safeToRepeat: true } as never,
        appKey: "k",
        customerId: "alice",
        identity: SIGNED,
        idempotencyKey: "i",
        inputs,
      });
    expect(await send("/orders/{orderId}", { orderId: ".." })).toMatchObject({ kind: "unavailable" });
    const port = (app.address() as AddressInfo).port;
    expect(await send(`//localhost:${port}/orders/1`, {})).toMatchObject({ kind: "unavailable" });
    expect(seen).toEqual([]);
    expect(await send("/orders/{orderId}", { orderId: 1 })).toMatchObject({ kind: "success" });
  });
});

describe("a call to an address that says who the customer is", () => {
  const theirs = { api_path: "/users/{userId}/orders", customer_in_address: "userId" };
  it("each customer gets their own, and the ID is not sent a second time", async () => {
    const version = await live(theirs);
    await workerSql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      values (${randomUUID()}, ${version}, 'bob', 'the_tool', true)`;
    expect(await call({ note: "hi" })).toMatchObject({ ok: true, text: expect.stringContaining("alice") });
    expect(await call({}, bob)).toMatchObject({ ok: true, text: expect.stringContaining("bob") });
    expect(seen.map((s) => [s.url, s.customer])).toEqual([
      ["/users/alice/orders?note=hi", "alice"],
      ["/users/bob/orders", "bob"],
    ]);
  });
  it.each(["userId", "USERID", "customer_id"])("an assistant that gives %s is refused", async (name) => {
    await live(theirs);
    // Also when the tool's own list of inputs would allow it.
    for (const value of ["bob", "alice"]) expect((await call({ [name]: value })).ok).toBe(false);
    expect(seen).toEqual([]);
    const record = await lastRecord();
    expect(record).toMatchObject({ outcome: "refused", app_called: false });
    expect((record?.checks as { check: string }[]).at(-1)?.check).toBe("inputs_correct");
  });
  it.each([
    ["not turned on", { ...theirs, customer_in_address: null }],
    ["turned on for another part", { ...theirs, customer_in_address: "orderId" }],
    ["turned on where nothing says who", { api_path: "/orders/1", customer_in_address: "userId" }],
    ["an organisation", { api_path: "/orgs/{orgId}/orders", customer_in_address: "orgId" }],
  ])("%s: the tool is not used", async (_name, tool) => {
    await live(tool);
    expect((await call({})).text).toContain("not set up correctly");
    expect(seen).toEqual([]);
  });
  it("a customer whose ID would leave the address is refused, and the app is not contacted", async () => {
    const version = await live(theirs);
    const odd = "../admin";
    await workerSql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      values (${randomUUID()}, ${version}, ${odd}, 'the_tool', true)`;
    expect((await call({}, await mintPass(odd, SLUG))).ok).toBe(false);
    expect(seen).toEqual([]);
  });
});

describe("from the sample's code to a customer", () => {
  const DELIVERY = "GET /api/orders/{orderId}/delivery";
  const NAME = "get_delivery";
  const THEIRS = "GET /api/customers/{customerId}/orders";
  let number: number;
  let versionId: string;

  async function analyse(which = DELIVERY) {
    const { workList } = await readSource(join(ROOT, SHOP), "x");
    const { model } = recordedModel(
      workList.candidates.map((c) => ({
        object: {
          toolName: `${c.method} ${c.path}` === which ? NAME : `tool_${workList.candidates.indexOf(c)}`,
          description: "Says where an order is.",
          effect: "Reads one order.",
          needsConfirmation: false,
          safeToRepeat: true,
          inputSchema: {
            type: "object",
            properties: which === DELIVERY ? { orderId: { type: "integer" } } : {},
            required: which === DELIVERY ? ["orderId"] : [],
          },
          evidence: [{ file: c.evidence?.file, line: c.evidence?.line, supports: "The route." }],
          findings: [],
          notACustomerAction: `${c.method} ${c.path}` !== which,
        },
      })),
    );
    const id = randomUUID();
    const [row] = await rt.sql`
      insert into job (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
      select ${id}, coalesce(max(number), 0) + 1, ${SLUG}, 'local-git', 'HEAD', '{}'::jsonb, 'running', 'test'
      from job where project_slug = ${SLUG} returning number`;
    number = Number(row?.number);
    const out = await runOneJob(
      workerSql,
      {
        id,
        number,
        projectSlug: SLUG,
        sourceKind: "local-git",
        sourceRef: "HEAD",
        sourceSubpath: SHOP,
        policies: {},
        status: "running",
        requestedBy: "test",
        commitSha: null,
        progress: null,
        failureReason: null,
      },
      { repoPath: ROOT, model, provider: "ollama", limits: { maxSeconds: 60, maxCostUsd: 2 } },
    );
    expect(out).toMatchObject({ ok: true, written: { accepted: 1 } });
    versionId = (await review()).version?.id as string;
  }
  const review = async () => {
    const r = await readReview(workerSql as never, SLUG, number);
    if (!r) throw new Error("no review");
    return r;
  };
  const approve = async (ownershipChecked?: boolean, fillFromPass?: boolean) => {
    const [t] = (await review()).tools;
    if (!t) throw new Error("no tool");
    return await decide(workerSql as never, SLUG, t.proposalId, {
      decision: "approve",
      decidedBy: "sara",
      tool: t.tool,
      ownershipChecked,
      fillFromPass,
    });
  };

  /** Published as the website does it, and both customers may use it. */
  async function goLive() {
    const db = workerSql as never;
    await rt.sql`update project set identity_mechanism = ${JSON.stringify(SIGNED)}::jsonb where slug = ${SLUG}`;
    const prepared = await prepareAccess(db, SLUG, versionId, "sara");
    if (!prepared.ok) throw new Error(prepared.reason);
    for (const t of prepared.tools) await confirmTool(db, SLUG, versionId, t.toolName);
    expect(await publish(db, SLUG, versionId, "sara")).toMatchObject({ ok: true });
    for (const customer of ["alice", "bob"]) {
      await rt.sql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
        values (${randomUUID()}, ${versionId}, ${customer}, ${NAME}, true)
        on conflict (version_id, customer_id, tool_name) do update set allowed = true`;
    }
  }

  it("is approved only by somebody who says the app checks ownership, and that is kept", async () => {
    await analyse();
    const [t] = (await review()).tools;
    expect(t).toMatchObject({ locks: [], addressInputs: ["orderId"] });
    for (const answer of [undefined, false]) {
      expect(await approve(answer)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("your app itself checks who"),
      });
    }
    expect(await approve(true)).toMatchObject({ ok: true });
    const [kept] =
      await rt.sql`select approved_tool from review_decision where proposal_id = ${t?.proposalId as string}`;
    expect(kept?.approved_tool).toMatchObject({ ownershipChecked: true });
  });

  it("the addresses to stay away from are kept with the tool, for its own method only", async () => {
    await analyse();
    const [job] = await rt.sql`select id from job where project_slug = ${SLUG} and number = ${number}`;
    const op = (method: string, path: string) =>
      ({ method, path, foundIn: "code", notInOpenApi: true }) as const;
    const draft = (toolName: string, method: string, path: string) => ({
      candidate: op(method, path),
      reviewed: {
        ok: true as const,
        attempts: 1,
        draft: {
          toolName,
          description: "x",
          effect: "x",
          needsConfirmation: false,
          safeToRepeat: true,
          inputSchema: { type: "object", properties: {} },
          evidence: [],
          findings: [],
          notACustomerAction: false,
          operation: { method, path },
        },
      },
    });
    const all = [op("GET", "/o/{id}"), op("GET", "/o/export"), op("POST", "/o/cancel"), op("GET", "/o")];
    const tools = [draft("one", "GET", "/o/{id}"), draft("plain", "GET", "/o")];
    const at = { jobId: job?.id as string, projectSlug: SLUG };
    const kept = async (opts: object) => {
      await rt.sql`delete from finding where proposal_id in (select id from proposal where job_id = ${at.jobId})`;
      await rt.sql`delete from proposal where job_id = ${at.jobId}`;
      const { versionId: v } = await writeProposals(workerSql, at, tools, opts);
      const rows =
        await rt.sql`select tool_name, other_addresses from capability_record where version_id = ${v as string}`;
      return Object.fromEntries(rows.map((r) => [r.tool_name, r.other_addresses]));
    };
    expect(await kept({ all })).toEqual({ one: ["/o/export"], plain: null });
    expect(await kept({})).toEqual({ one: null, plain: null });
  });

  it("then works for whose order it is, and the app's own no reaches anybody else", async () => {
    await analyse();
    await approve(true);
    const [kept] =
      await rt.sql`select other_addresses from capability_record where version_id = ${versionId} and tool_name = ${NAME}`;
    expect(kept?.other_addresses).toEqual([]);
    await goLive();
    expect(await call({ orderId: 1 }, alice, NAME)).toMatchObject({
      ok: true,
      text: expect.stringContaining("sent"),
    });
    const his = await call({ orderId: 1 }, bob, NAME);
    expect(his.ok).toBe(false);
    expect(his.text).toContain("no such order");
    expect(his.text).not.toContain("sent");
    expect(seen.map((s) => [s.url, s.customer])).toEqual([
      ["/api/orders/1/delivery", "alice"],
      ["/api/orders/1/delivery", "bob"],
    ]);
  });

  it("an address with the customer's ID: turned on by a person, then filled in from the pass", async () => {
    await analyse(THEIRS);
    const [t] = (await review()).tools;
    expect(t).toMatchObject({ locks: [], customerInAddress: "customerId" });
    expect(t?.tool.inputSchema).toMatchObject({ properties: {} });
    for (const answer of [undefined, false]) {
      expect(await approve(true, answer)).toMatchObject({
        ok: false,
        reason: expect.stringContaining('turn on filling in "customerId"'),
      });
    }
    expect(await approve(false, true)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("your app itself checks who"),
    });
    const inAddress = async () =>
      (
        await rt.sql`select customer_in_address as c from capability_record where version_id = ${versionId}`
      )[0]?.c;
    expect(await inAddress()).toBeNull();
    expect(await approve(true, true)).toMatchObject({ ok: true });
    expect(await inAddress()).toBe("customerId");
    const [kept] =
      await rt.sql`select approved_tool from review_decision where proposal_id = ${t?.proposalId as string}`;
    expect(kept?.approved_tool).toMatchObject({ ownershipChecked: true, fillFromPass: true });

    await goLive();
    expect(await call({}, alice, NAME)).toMatchObject({ ok: true, text: expect.stringContaining("alice") });
    expect(await call({}, bob, NAME)).toMatchObject({ ok: true, text: expect.stringContaining("bob") });
    expect((await call({ customerId: "alice" }, bob, NAME)).ok).toBe(false);
    expect(seen.map((s) => s.url)).toEqual(["/api/customers/alice/orders", "/api/customers/bob/orders"]);
  });

  it("publishing looks again whether it was turned on", async () => {
    await analyse(THEIRS);
    await approve(true, true);
    const db = workerSql as never;
    await rt.sql`update project set identity_mechanism = ${JSON.stringify(SIGNED)}::jsonb where slug = ${SLUG}`;
    await prepareAccess(db, SLUG, versionId, "sara");
    await confirmTool(db, SLUG, versionId, NAME);
    await rt.sql`update capability_record set customer_in_address = null where version_id = ${versionId}`;
    expect(await publish(db, SLUG, versionId, "sara")).toMatchObject({
      ok: false,
      reason: expect.stringContaining('turn on filling in "customerId"'),
    });
  });
});
