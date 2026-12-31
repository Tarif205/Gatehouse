/**
 * From an AI draft to a tool a customer uses, with a person in between.
 *
 * A real analysis job runs on recorded answers and writes its proposals. The developer decides
 * through the real API, publishes through the real API, and customers call the real runtime,
 * which calls the real HelpDesk.
 *
 * What these tests prove:
 *   - an approved and published tool works, and one that is blocked, rejected or not decided
 *     never does, before or after publishing
 *   - approval is refused for a blocking finding, unusable inputs and an identity input, whatever
 *     the developer edits
 *   - nothing is published before somebody chose how the app learns who the customer is, and a
 *     later choice changes nothing that is live
 *   - publishing looks again, so nothing reaches customers by a way around the approval form
 *   - publishing needs a comparison with the version that is live now, for the tools it holds now
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { runOneJob } from "../../analysis-worker/src/analyse.js";
import { connect } from "../../analysis-worker/src/db.js";
import { agree, RECORDED, recordedModel } from "../../analysis-worker/tests/recorded-model.js";
import type { Analysis } from "../../request-handler/src/analyses.js";
import type { Review } from "../../request-handler/src/reviewing.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import {
  callTool,
  HELPDESK_PORT,
  hd,
  listTools,
  REQUEST_HANDLER_PORT,
  runtime,
  sara,
  startHelpDesk,
  startRequestHandler,
} from "./helpers.js";

const API = `http://localhost:${REQUEST_HANDLER_PORT}/projects/helpdesk`;
const SIGNED = { type: "signed_token", header: "X-Platform-Identity", audience: "helpdesk", ttlSeconds: 60 };
let helpdesk: ChildProcess;
let handler: ChildProcess;
let rt: ReturnType<typeof runtime>;
/** The worker writes through its own connection, as it does in real use. */
let workerSql: ReturnType<typeof connect>;
let alice: string;
let bob: string;
/** Only what the tests read; the request handler owns the full shapes. */
let number: number;
let review: Review;
let versionId: string;

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  handler = await startRequestHandler();
  rt = runtime();
  workerSql = connect();
  alice = await mintPass("alice", "helpdesk");
  bob = await mintPass("bob", "helpdesk");
});
afterAll(async () => {
  await seed();
  await workerSql.end();
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
  handler.kill();
});
beforeEach(async () => {
  await hd.reset();
  await seed();
  await agree(workerSql);
  await analyse();
});

/** One analysis with these answers for the four routes, in the order the worker asks. */
async function analyse(change: Partial<Record<string, object>> = {}) {
  const id = `job_${randomUUID()}`;
  const [row] = await rt.sql`
    insert into job (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
    select ${id}, coalesce(max(number), 0) + 1, 'helpdesk', 'local-git', 'HEAD', '{}'::jsonb, 'running', 'review-test'
    from job where project_slug = 'helpdesk' returning number`;
  number = Number(row?.number);
  const { model } = recordedModel(
    // The worker asks in this order, and answers are replayed in order.
    Object.keys(RECORDED)
      .sort()
      .map((route) => ({ object: { ...RECORDED[route], ...change[route] } })),
  );
  const out = await runOneJob(
    workerSql,
    {
      id,
      number,
      projectSlug: "helpdesk",
      sourceKind: "local-git",
      sourceRef: "HEAD",
      sourceSubpath: "fixtures/helpdesk",
      policies: {},
      status: "running",
      requestedBy: "review-test",
      commitSha: null,
      progress: null,
      failureReason: null,
    },
    {
      repoPath: join(import.meta.dirname, "..", "..", ".."),
      model,
      provider: "ollama",
      limits: { maxSeconds: 600, maxCostUsd: 2 },
    },
  );
  expect(out).toMatchObject({ ok: true, written: { accepted: 4 } });
  await reload();
  versionId = review.version?.id as string;
}
async function reload() {
  review = (await (await fetch(`${API}/analyses/${number}/review`)).json()) as Review;
}
const named = (name: string) => {
  const found = review.tools.find((t) => t.tool.toolName === name);
  if (!found) throw new Error(`no tool ${name} in ${review.tools.map((t) => t.tool.toolName)}`);
  return found;
};
async function post(proposalId: string, body: object, slug = "helpdesk") {
  const res = await fetch(
    `http://localhost:${REQUEST_HANDLER_PORT}/projects/${slug}/proposals/${proposalId}/decision`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const out = { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string } };
  await reload();
  return out;
}
const approve = (name: string, edit: object = {}, more: object = {}) => {
  const t = named(name);
  return post(t.proposalId, {
    decision: "approve",
    decidedBy: "sara",
    tool: { ...t.tool, ...edit },
    ...more,
  });
};
const reject = (name: string, reason?: string) =>
  post(named(name).proposalId, { decision: "reject", decidedBy: "sara", reason });
const publish = async () => {
  const res = await sara.publish("helpdesk", versionId, "sara");
  return { status: res.status, body: (await res.json()) as { error?: string } };
};
/** Prepares, confirms what is flagged, publishes, and lets both customers use every tool in it. */
async function goLive() {
  const prepared = (await (await sara.prepare("helpdesk", versionId, "sara")).json()) as {
    tools: { toolName: string; accessReview: string }[];
  };
  for (const t of prepared.tools.filter((x) => x.accessReview === "pending")) {
    await sara.confirm("helpdesk", versionId, t.toolName, "sara");
  }
  const out = await publish();
  if (out.status === 200) {
    // Every tool, the refused ones too: access must not be what stops them.
    await rt.sql`
      insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      select gen_random_uuid()::text, ${versionId}, c, r.tool_name, true
      from capability_record r cross join unnest(array['alice','bob']) c where r.version_id = ${versionId}
      on conflict (version_id, customer_id, tool_name) do update set allowed = true`;
  }
  return out;
}
const call = async (pass: string, tool: string, args: object = {}) => {
  const { payload } = await callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass,
    tool,
    args: args as Record<string, unknown>,
  });
  const result = payload?.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
  return { ok: !!result && !result.isError, text: JSON.stringify(result ?? payload?.error) };
};
const visible = async (pass: string) => {
  const { payload } = await listTools(rt.fetchHandler, { app: "helpdesk", pass });
  return ((payload?.result?.tools ?? []) as { name: string }[]).map((t) => t.name).sort();
};

describe("what customers can reach", () => {
  it("1. an approved, published tool works through the runtime, and the rest never do", async () => {
    expect((await approve("create_ticket", { toolName: "open_ticket" })).status).toBe(200);
    expect((await approve("list_my_tickets")).status).toBe(200);
    expect((await reject("close_my_ticket", "not yet")).status).toBe(200);
    expect((await approve("get_ticket")).status).toBe(409); // blocked by its finding

    // Approved is not published.
    expect((await call(alice, "open_ticket", { title: "Too early" })).ok).toBe(false);

    expect(await goLive()).toMatchObject({ status: 200 });
    expect(await visible(alice)).toEqual(["list_my_tickets", "open_ticket"]);
    expect((await call(alice, "open_ticket", { title: "Printer on fire" })).ok).toBe(true);
    const list = await call(alice, "list_my_tickets");
    expect(list.text).toContain("Printer on fire");
    expect((await call(bob, "list_my_tickets")).text).not.toContain("Printer on fire");

    await hd.clearLog();
    for (const [name, args] of [
      ["close_my_ticket", { ticketId: 1 }],
      ["get_ticket", { id: 1 }],
      ["create_ticket", { title: "The old name" }],
    ] as const) {
      expect((await call(alice, name, args)).ok, name).toBe(false);
    }
    expect(await hd.requests()).toEqual([]); // the app was never asked
  });

  it("2. a proposal nobody decided about is not published", async () => {
    await approve("list_my_tickets");
    expect(await goLive()).toMatchObject({ status: 200 });
    expect(await visible(alice)).toEqual(["list_my_tickets"]);
    expect((await call(alice, "create_ticket", { title: "x" })).ok).toBe(false);
  });

  it("3. a version with nothing approved cannot be published", async () => {
    await reject("create_ticket");
    expect(await goLive()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("no tool in this version is approved") },
    });
  });
});

describe("what cannot be approved", () => {
  it("4. a blocking finding locks approval, and says which", async () => {
    await analyse({
      "POST /tickets": {
        findings: [{ level: "blocking", message: "Creates for anyone.", file: "src/server.ts", line: 150 }],
      },
    });
    expect(named("create_ticket").locks).toEqual(["fix this first: Creates for anyone."]);
    const out = await approve("create_ticket", { description: "Edited to look fine." });
    expect(out).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("Creates for anyone.") },
    });
    expect(named("create_ticket").status).toBe("proposed");
    // A warning is the developer's to judge, so it does not lock.
    expect(named("close_my_ticket").locks).toEqual([]);
    expect((await approve("close_my_ticket")).status).toBe(200);
  });

  it("5. inputs the product cannot use are refused", async () => {
    const out = await approve("create_ticket", { inputSchema: { title: { type: "string" } } });
    expect(out).toMatchObject({ status: 409, body: { error: expect.stringContaining('"properties"') } });
  });

  it("5b. an edit cannot take away an input the app's code needs", async () => {
    const out = await approve("close_my_ticket", { inputSchema: { type: "object", properties: {} } });
    expect(out).toMatchObject({ status: 409, body: { error: expect.stringContaining('reads "ticketId"') } });
    expect((await approve("close_my_ticket")).status).toBe(200);
  });

  it("6. an edit cannot add an input that asks who the customer is", async () => {
    const inputSchema = { type: "object", properties: { customer_id: { type: "string" } } };
    const out = await approve("create_ticket", { inputSchema });
    expect(out).toMatchObject({ status: 409, body: { error: expect.stringContaining('"customer_id"') } });
  });

  it("7. how the app learns who the customer is cannot come with one tool", async () => {
    expect((await approve("create_ticket", {}, { identity: SIGNED })).status).toBe(422);
    expect(named("create_ticket").status).toBe("proposed");
  });

  it("8. an address with a part to fill in needs a person's word that the app checks ownership", async () => {
    // As if the AI had missed the gap: the finding would lock it anyway.
    await analyse({ "GET /tickets/{id}": { findings: [] } });
    const out = await approve("get_ticket");
    expect(out).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining('your app itself checks who "id" belongs to') },
    });
    expect((await approve("get_ticket", {}, { ownershipChecked: true })).status).toBe(200);
  });
  it("8b. that word does not open a blocking finding", async () => {
    const out = await approve("get_ticket", {}, { ownershipChecked: true });
    expect(out).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("No ownership check") },
    });
  });
  it("8c. without the app's other addresses, it has to be analyzed again", async () => {
    await analyse({ "GET /tickets/{id}": { findings: [] } });
    await rt.sql`update capability_record set other_addresses = null where version_id = ${versionId}`;
    const out = await approve("get_ticket", {}, { ownershipChecked: true });
    expect(out).toMatchObject({ status: 409, body: { error: expect.stringContaining("analyzed again") } });
    expect(named("get_ticket").locks.join()).toContain("analyzed again");
    expect(named("create_ticket").locks).toEqual([]);
  });

  it("9. two tools in a version cannot share a name", async () => {
    const out = await approve("create_ticket", { toolName: "list_my_tickets" });
    expect(out).toMatchObject({ status: 409, body: { error: expect.stringContaining("already called") } });
  });

  it("10. a proposal of another project, or one that became no tool, cannot be decided", async () => {
    const id = named("create_ticket").proposalId;
    expect((await post(id, { decision: "reject", decidedBy: "sara" }, "someone-else")).status).toBe(409);
    await rt.sql`update proposal set capability_record_id = null where id = ${id}`;
    const { analyses } = (await (await fetch(`${API}/analyses`)).json()) as { analyses: Analysis[] };
    expect(analyses[0]?.proposals).toHaveLength(4);
    expect((await post(id, { decision: "reject", decidedBy: "sara" })).body.error).toContain(
      "did not become a tool",
    );
  });

  it("11. nothing extra is accepted, and every decision has a name on it", async () => {
    expect((await approve("create_ticket", { status: "approved", apiPath: "/admin" })).status).toBe(422);
    const t = named("create_ticket");
    expect((await post(t.proposalId, { decision: "reject", decidedBy: " " })).status).toBe(422);
  });
});

describe("how the app learns who the customer is", () => {
  const stamped = async (version: string) =>
    (
      await rt.sql`select distinct identity_mechanism as m from capability_record
      where version_id = ${version} and status = 'approved'`
    ).map((r) => (typeof r.m === "string" ? JSON.parse(r.m) : r.m));
  const ready = async () => {
    await approve("list_my_tickets");
    await sara.prepare("helpdesk", versionId, "sara");
    for (const t of ["list_my_tickets"]) await sara.confirm("helpdesk", versionId, t, "sara");
  };
  it("must be chosen before publishing, and the live version stays as it is until then", async () => {
    await rt.sql`update project set identity_mechanism = null where slug = 'helpdesk'`;
    await reload();
    expect(review.identityChosen).toBe(false);
    await ready();
    expect(await publish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("choose first how your app learns who the customer is") },
    });
    expect(await visible(alice)).toContain("close_my_ticket"); // still version 1
    expect((await call(alice, "list_my_tickets", {})).ok).toBe(true);

    const choice = { type: "signed_token", header: "X-Platform-Identity", audience: "helpdesk" };
    const res = await fetch(`${API}/identity`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...choice, appChecks: true, by: "sara" }),
    });
    expect(res.status).toBe(200);
    await reload();
    expect(review.identityChosen).toBe(true);
    expect((await goLive()).status).toBe(200);
    expect(await stamped(versionId)).toEqual([SIGNED]);
    expect((await call(alice, "list_my_tickets", {})).ok).toBe(true); // HelpDesk checks the pass
  });
  it("a later choice counts from the next version, not for what is live", async () => {
    await approve("list_my_tickets");
    expect((await goLive()).status).toBe(200);
    const other = { ...SIGNED, audience: "something-else" };
    await rt.sql`update project set identity_mechanism = ${rtJson(other)}::jsonb where slug = 'helpdesk'`;
    expect(await stamped(versionId)).toEqual([SIGNED]);
    expect((await call(alice, "list_my_tickets", {})).ok).toBe(true);
  });
  it("a setting that only works on a developer's computer is not published", async () => {
    const header = rtJson({ type: "header", name: "X-Customer" });
    await rt.sql`update project set identity_mechanism = ${header}::jsonb where slug = 'helpdesk'`;
    await ready();
    expect(await publish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("development-only") },
    });
  });
});

describe("publishing looks again", () => {
  const approvedAnd = async (change: string, value: string) => {
    await approve("create_ticket");
    await sara.prepare("helpdesk", versionId, "sara");
    await sara.confirm("helpdesk", versionId, "create_ticket", "sara");
    await rt.sql`update capability_record set ${rt.sql({ [change]: value } as never)}
      where version_id = ${versionId} and tool_name = 'create_ticket'`;
    return await publish();
  };
  it.each([
    ["input_schema", rtJson({ title: { type: "string" } }), "inputs cannot be used"],
    ["input_schema", rtJson({ type: "object", properties: {} }), 'reads "title"'],
    ["api_path", "/tickets/{id}", "analyzed again"],
    ["api_path", "/tickets/{id}", "your app itself checks who"],
  ])("12. an approved record with a bad %s does not go live", async (column, value, why) => {
    expect(await approvedAnd(column, value)).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining(why) },
    });
    expect(await visible(alice)).toEqual(["close_my_ticket", "create_ticket", "list_my_tickets"]); // still v1
  });

  it("13. a record marked approved behind the form's back is stopped by its blocking finding", async () => {
    await rt.sql`update capability_record set status = 'approved', api_path = '/tickets'
      where version_id = ${versionId} and tool_name = 'get_ticket'`;
    await sara.prepare("helpdesk", versionId, "sara");
    expect(await publish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("No ownership check") },
    });
  });

  it("14. a decision made after preparing means preparing again, so a changed tool is always flagged", async () => {
    await approve("list_my_tickets");
    await sara.prepare("helpdesk", versionId, "sara");
    await approve("create_ticket"); // same name as the live tool, different effect text
    expect(await publish()).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("prepare access first") },
    });
    const again = (await (await sara.prepare("helpdesk", versionId, "sara")).json()) as { tools: object[] };
    expect(again.tools).toContainEqual(
      expect.objectContaining({ toolName: "create_ticket", comparison: "changed", access: [] }),
    );
    expect((await publish()).body.error).toContain("not confirmed yet");
  });

  it("15. another version going live after preparing means preparing again", async () => {
    await approve("list_my_tickets");
    await sara.prepare("helpdesk", versionId, "sara");
    await rt.sql`update version set status = 'old' where project_slug = 'helpdesk' and status = 'live'`;
    await rt.sql`insert into version (id, project_slug, number, status) values ('ver_between', 'helpdesk', 99, 'live')`;
    expect((await publish()).body.error).toContain("prepare access first");
  });

  it("16. an unchanged tool keeps its access through approval and publishing", async () => {
    // The effect a person wrote for the live tool, given to the draft of the same operation.
    await approve("create_ticket", { effect: "Creates a support ticket owned by the signed-in customer." });
    await sara.prepare("helpdesk", versionId, "sara");
    expect((await publish()).status).toBe(200);
    expect((await call(alice, "create_ticket", { title: "Still allowed" })).ok).toBe(true);
    expect((await call(bob, "create_ticket", { title: "Still not" })).ok).toBe(false);
  });
});

describe("the record of a decision", () => {
  it("17. every decision is kept, the latest holds, and the agent's own answer is untouched", async () => {
    const before =
      await rt.sql`select tool_name, description from proposal where id = ${named("create_ticket").proposalId}`;
    await approve("create_ticket", { description: "Sara's words." });
    await reject("create_ticket", "changed my mind");
    const t = named("create_ticket");
    expect(t).toMatchObject({ status: "rejected", decidedBy: "sara", reason: "changed my mind" });
    expect(Date.now() - Date.parse(t.decidedAt as string)).toBeLessThan(60_000);
    const kept = await rt.sql`select decision, approved_tool from review_decision
      where proposal_id = ${t.proposalId} order by created_at`;
    expect(kept.map((k) => k.decision)).toEqual(["approve", "reject"]);
    expect(kept[0]?.approved_tool).toMatchObject({ description: "Sara's words." });
    expect(await rt.sql`select tool_name, description from proposal where id = ${t.proposalId}`).toEqual(
      before,
    );
    // And back again: a rejection is not final while the version is a draft.
    expect((await approve("create_ticket")).status).toBe(200);
  });

  it("18. a published version's tools can no longer be changed", async () => {
    await approve("list_my_tickets");
    expect((await goLive()).status).toBe(200);
    expect((await reject("list_my_tickets")).body.error).toContain("has been published");
    expect((await approve("create_ticket")).body.error).toContain("has been published");
    expect(await visible(alice)).toEqual(["list_my_tickets"]);
  });

  it("19. nothing starts approved, and there is no review of what does not exist", async () => {
    expect(review.tools.every((t) => t.status === "proposed")).toBe(true);
    expect((await fetch(`${API}/analyses/${number + 5}/review`)).status).toBe(404);
  });

  it("20. analyses from before the link existed are matched to their records", async () => {
    await rt.sql`update proposal set capability_record_id = null`;
    await push();
    await reload();
    expect(review.tools).toHaveLength(4);
  });

  it("21. a tool drafted by a free model still says so after it is approved", async () => {
    await rt.sql`update job set model_grade = 'demo' where number = ${number}`;
    await approve("list_my_tickets");
    const { tools } = (await (await fetch(`${API}/dashboard`)).json()) as {
      tools: Record<string, unknown>[];
    };
    expect(tools.find((t) => t.version_id === versionId)).toMatchObject({
      drafted_by_ai: true,
      model_grade: "demo",
    });
    expect(tools.find((t) => t.version_id === "ver_helpdesk_1")).toMatchObject({ drafted_by_ai: false });
  });
});

/** A jsonb value for a column, whichever connection writes it. */
function rtJson(value: object) {
  return JSON.stringify(value);
}
