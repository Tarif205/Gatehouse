/**
 * Each input goes where the app looks for it: in the address of a POST, or in the body of a DELETE.
 *
 * The app here is strict. It answers only when every input is where its own code reads it.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { placeOf, splitInputs } from "@packages/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { readSource, runOneJob } from "../../analysis-worker/src/analyse.js";
import { connect } from "../../analysis-worker/src/db.js";
import { agree, recordedModel } from "../../analysis-worker/tests/recorded-model.js";
import { differences, keepable, type WithCode } from "../../request-handler/src/changes.js";
import { confirmTool, prepareAccess, publish } from "../../request-handler/src/publishing.js";
import { decide, readReview } from "../../request-handler/src/reviewing.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, runtime } from "./helpers.js";

describe("where each input is sent", () => {
  const all = { id: 1, note: "x" };
  it.each([
    [
      "GET",
      null,
      [
        ["id", 1],
        ["note", "x"],
      ],
      undefined,
    ],
    [
      "DELETE",
      null,
      [
        ["id", 1],
        ["note", "x"],
      ],
      undefined,
    ],
    ["POST", null, [], all],
    ["PUT", {}, [], all],
    ["PATCH", undefined, [], all],
    ["POST", { id: "query" }, [["id", 1]], { note: "x" }],
    [
      "POST",
      { id: "query", note: "query" },
      [
        ["id", 1],
        ["note", "x"],
      ],
      {},
    ],
    ["DELETE", { note: "body" }, [["id", 1]], { note: "x" }],
    // The app reads a body, and this call has nothing for it.
    [
      "DELETE",
      { reason: "body" },
      [
        ["id", 1],
        ["note", "x"],
      ],
      {},
    ],
    [
      "GET",
      { note: "body" },
      [
        ["id", 1],
        ["note", "x"],
      ],
      undefined,
    ],
    // What is stored is not understood: as if nothing was.
    ["POST", { id: "header" }, [], all],
  ] as const)("%s with %j", (method, places, query, body) => {
    expect(splitInputs(method, all, places as never)).toEqual({ query, body });
  });
  it("a name that every object has is not a place", () => {
    for (const name of ["constructor", "toString", "__proto__"])
      expect(placeOf(name, "POST", {})).toBe("body");
  });
});

const SLUG = "where-shop";
const SIGNED = { type: "signed_token", header: "x-platform-identity", audience: SLUG, ttlSeconds: 60 };
const CODE = `import express from "express";
const app = express();
app.post("/orders/cancel", (req, res) => {
  if (!req.query.id || !req.body.reason) return res.status(400).json({ error: "no" });
  res.json(cancel(req.query.id, req.body.reason));
});
app.delete("/notes", (req, res) => {
  if (!req.body.noteId) return res.status(400).json({ error: "no" });
  res.json(remove(req.body.noteId));
});
app.post("/orders", (req, res) => {
  if (!req.body.item) return res.status(400).json({ error: "no" });
  res.json(add(req.body.item));
});
app.put("/orders/:orderId", (req, res) => {
  log(req.query.orderId);
  res.json(change(req.params.orderId, req.body.item));
});
app.listen(1);
`;
const INPUTS: Record<string, string[]> = {
  "POST /orders/cancel": ["id", "reason"],
  "DELETE /notes": ["noteId"],
  "POST /orders": ["item"],
  "PUT /orders/{orderId}": ["orderId", "item"],
};
const NAMES: Record<string, string> = {
  "POST /orders/cancel": "cancel_order",
  "DELETE /notes": "delete_note",
  "POST /orders": "add_order",
  "PUT /orders/{orderId}": "change_order",
};

let app: Server;
let seen: { method?: string; url?: string; body: string; type?: string }[] = [];
let rt: ReturnType<typeof runtime>;
let db: ReturnType<typeof connect>;
let repo: string;
let alice: string;
let versionId: string;
let number: number;

/** What the code above does, by hand: nothing of it is run. */
function answers(req: IncomingMessage, body: string): boolean {
  const url = new URL(req.url ?? "/", "http://x");
  const sent = body ? (JSON.parse(body) as Record<string, unknown>) : undefined;
  if (url.pathname === "/orders/cancel") return !!url.searchParams.get("id") && !!sent?.reason;
  return url.pathname === "/notes" ? !!sent?.noteId : !!sent?.item;
}

async function clean() {
  const { sql } = rt;
  const versions = sql`(select id from version where project_slug = ${SLUG})`;
  const proposals = sql`(select id from proposal where project_slug = ${SLUG})`;
  await sql`delete from action_claim where project_slug = ${SLUG}`;
  await sql`delete from action_record where project_slug = ${SLUG}`;
  await sql`delete from review_decision where proposal_id in ${proposals}`;
  await sql`delete from finding where proposal_id in ${proposals}`;
  await sql`delete from proposal where project_slug = ${SLUG}`;
  await sql`delete from access_change where version_id in ${versions}`;
  await sql`delete from access_setting where version_id in ${versions}`;
  await sql`delete from capability_record where project_slug = ${SLUG}`;
  await sql`delete from version where project_slug = ${SLUG}`;
  await sql`delete from source_index where job_id in (select id from job where project_slug = ${SLUG})`;
  await sql`delete from job where project_slug = ${SLUG}`;
  await sql`delete from ai_consent where project_slug = ${SLUG}`;
  await sql`delete from project where slug = ${SLUG}`;
}

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), "where-"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "package.json"), '{"dependencies":{"express":"5"}}');
  writeFileSync(join(repo, "src/app.js"), CODE);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "x");

  app = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, body, type: req.headers["content-type"] });
    const ok = answers(req, body);
    res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
    res.end(JSON.stringify(ok ? { done: true } : { error: "an input is missing" }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  await push();
  await seed();
  rt = runtime();
  db = connect();
  process.env.APP_KEY_WHERE_SHOP = "key-of-the-shop";
  await clean();
  await rt.sql`insert into project ${rt.sql({
    slug: SLUG,
    name: "Where shop",
    api_base_url: `http://127.0.0.1:${(app.address() as AddressInfo).port}`,
    app_key_secret_name: "APP_KEY_WHERE_SHOP",
    source_ref: "HEAD",
  })}`;
  await rt.sql`update project set identity_mechanism = ${JSON.stringify(SIGNED)}::jsonb where slug = ${SLUG}`;
  await agree(db, "ollama", SLUG);
  alice = await mintPass("alice", SLUG);
  await analyse();
});
afterAll(async () => {
  await clean();
  delete process.env.APP_KEY_WHERE_SHOP;
  await db.end();
  await rt.close();
  await rt.sql.end();
  app.close();
  rmSync(repo, { recursive: true, force: true });
});
beforeEach(() => {
  seen = [];
});

async function analyse() {
  const { workList } = await readSource(repo, "x");
  const { model } = recordedModel(
    workList.candidates.map((c) => {
      const op = `${c.method} ${c.path}`;
      const names = INPUTS[op] as string[];
      return {
        object: {
          toolName: NAMES[op],
          description: "Does one thing.",
          effect: "Changes one thing.",
          needsConfirmation: false,
          safeToRepeat: false,
          inputSchema: {
            type: "object",
            properties: Object.fromEntries(names.map((n) => [n, { type: "string" }])),
            required: names,
          },
          evidence: [{ file: c.evidence?.file, line: c.evidence?.line, supports: "The route." }],
          findings: [],
          notACustomerAction: false,
        },
      };
    }),
  );
  const id = randomUUID();
  const [row] = await rt.sql`
    insert into job (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
    select ${id}, coalesce(max(number), 0) + 1, ${SLUG}, 'local-git', 'HEAD', '{}'::jsonb, 'running', 'test'
    from job where project_slug = ${SLUG} returning number`;
  number = Number(row?.number);
  const out = await runOneJob(
    db,
    {
      id,
      number,
      projectSlug: SLUG,
      sourceKind: "local-git",
      sourceRef: "HEAD",
      sourceSubpath: null,
      policies: {},
      status: "running",
      requestedBy: "test",
      commitSha: null,
      progress: null,
      failureReason: null,
    },
    { repoPath: repo, model, provider: "ollama", limits: { maxSeconds: 60, maxCostUsd: 2 } },
  );
  expect(out).toMatchObject({ ok: true, written: { accepted: 4 } });
  versionId = (await review()).version?.id as string;
}
const review = async () => {
  const r = await readReview(db as never, SLUG, number);
  if (!r) throw new Error("no review");
  return r;
};
const places = async () =>
  Object.fromEntries(
    (await rt.sql`select tool_name, input_places from capability_record where version_id = ${versionId}`).map(
      (r) => [r.tool_name, r.input_places],
    ),
  );
const KEPT = {
  cancel_order: { id: "query" },
  delete_note: { noteId: "body" },
  add_order: null,
  change_order: { orderId: "query" },
};

describe("from the app's code to a customer", () => {
  it("is found in the code, kept with the tool and shown to the developer", async () => {
    expect(await places()).toEqual(KEPT);
    const { tools } = await review();
    expect(Object.fromEntries(tools.map((t) => [t.tool.toolName, t.sentElsewhere]))).toEqual({
      cancel_order: [{ name: "id", place: "query" }],
      delete_note: [{ name: "noteId", place: "body" }],
      add_order: [],
      change_order: [], // it is a part of the path, and goes nowhere else
    });
    const notes = await rt.sql`select message from finding f join proposal p on p.id = f.proposal_id
      where p.project_slug = ${SLUG}`;
    expect(notes.map((n) => n.message)).toEqual([expect.stringContaining("sends it only in the address")]);
  });

  it("arrives, and an approval or an edit does not lose it", async () => {
    for (const t of (await review()).tools) {
      const tool = { ...t.tool, description: "In other words." };
      expect(
        await decide(db as never, SLUG, t.proposalId, {
          decision: "approve",
          decidedBy: "sara",
          tool,
          ownershipChecked: true,
        }),
      ).toMatchObject({ ok: true });
    }
    expect(await places()).toEqual(KEPT);
    const prepared = await prepareAccess(db as never, SLUG, versionId, "sara");
    if (!prepared.ok) throw new Error(prepared.reason);
    for (const t of prepared.tools) await confirmTool(db as never, SLUG, versionId, t.toolName);
    expect(await publish(db as never, SLUG, versionId, "sara")).toMatchObject({ ok: true });
    for (const name of Object.values(NAMES))
      await rt.sql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
        values (${randomUUID()}, ${versionId}, 'alice', ${name}, true)`;

    const use = async (tool: string, args: Record<string, unknown>) => {
      const { payload } = await callTool(rt.fetchHandler, { app: SLUG, pass: alice, tool, args });
      const result = payload?.result as { isError?: boolean } | undefined;
      return !!result && !result.isError;
    };
    expect(await use("cancel_order", { id: "a b&x=1", reason: "late" })).toBe(true);
    expect(await use("delete_note", { noteId: "9" })).toBe(true);
    expect(await use("add_order", { item: "pen" })).toBe(true);
    expect(await use("change_order", { orderId: "5", item: "cup" })).toBe(true);
    const type = "application/json";
    expect(seen).toEqual([
      { method: "POST", url: "/orders/cancel?id=a+b%26x%3D1", body: '{"reason":"late"}', type },
      { method: "DELETE", url: "/notes", body: '{"noteId":"9"}', type },
      { method: "POST", url: "/orders", body: '{"item":"pen"}', type },
      { method: "PUT", url: "/orders/5", body: '{"item":"cup"}', type },
    ]);
    // A caller has no say in it, and nothing new gets past the check of the inputs.
    seen = [];
    expect(await use("cancel_order", { reason: "late" })).toBe(false);
    expect(seen).toEqual([]);
  });

  it("the same call twice is still one action", async () => {
    const use = () =>
      callTool(rt.fetchHandler, {
        app: SLUG,
        pass: alice,
        tool: "cancel_order",
        args: { id: "77", reason: "twice" },
      });
    await use();
    await use();
    expect(seen).toHaveLength(1);
  });

  it("a tool from before this is called as it was, and a DELETE without a body does not say it has one", async () => {
    await rt.sql`update capability_record set input_places = null where version_id = ${versionId}`;
    await callTool(rt.fetchHandler, { app: SLUG, pass: alice, tool: "delete_note", args: { noteId: "10" } });
    await callTool(rt.fetchHandler, {
      app: SLUG,
      pass: alice,
      tool: "cancel_order",
      args: { id: "10", reason: "r" },
    });
    expect(seen).toEqual([
      { method: "DELETE", url: "/notes?noteId=10", body: "", type: undefined },
      { method: "POST", url: "/orders/cancel", body: '{"id":"10","reason":"r"}', type: "application/json" },
    ]);
  });
});

describe("beside the live version", () => {
  it("another analysis says what changes for a live tool from before this", async () => {
    await analyse();
    const { tools } = await review();
    const tool = tools.find((t) => t.tool.toolName === "cancel_order");
    expect(tool?.differences).toContainEqual({
      what: "Where inputs are sent",
      before: "id: in the request’s body",
      after: "id: in the address",
    });
    expect(tool?.liveWording).toBeNull();
    expect(tools.find((t) => t.tool.toolName === "add_order")?.liveWording).not.toBeNull();
  });
  const tool = (more: Partial<WithCode> = {}): WithCode => ({
    toolName: "cancel_order",
    method: "POST",
    path: "/orders/{orderId}/cancel",
    description: "x",
    effect: "x",
    inputSchema: { type: "object", properties: { orderId: {}, id: {}, note: {} } },
    needsConfirmation: true,
    safeToRepeat: false,
    codeHash: "h",
    connectionType: "http",
    ...more,
  });
  it("another place is a difference, in words", () => {
    expect(differences(tool(), tool({ inputPlaces: { id: "query" } }))).toEqual([
      { what: "Where inputs are sent", before: "id: in the request’s body", after: "id: in the address" },
    ]);
    // Only what both tools ask for, and never what is a part of the path.
    expect(differences(tool(), tool({ inputPlaces: { orderId: "query", other: "query" } }))).toEqual([]);
    const less = tool({ inputSchema: { type: "object", properties: { note: {} } } });
    expect(differences(tool({ inputPlaces: { id: "query" } }), less).map((d) => d.what)).toEqual(["Inputs"]);
    expect(differences(tool({ inputPlaces: {} }), tool({ inputPlaces: null }))).toEqual([]);
  });
  it("the live wording is not offered for it", () => {
    const reworded = tool({ description: "y" });
    expect(keepable(tool(), reworded)).not.toBeNull();
    expect(keepable(tool(), { ...reworded, inputPlaces: { id: "query" } })).toBeNull();
  });
});
