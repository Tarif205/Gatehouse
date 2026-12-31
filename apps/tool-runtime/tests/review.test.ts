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
 *   - the one Publish button publishes exactly the ticked tools, as they were on the screen, or
 *     changes nothing at all
 *   - a live tool is called gone only when the code was read in full and has no such route
 *   - a sign-in route, and a tool from before the inputs were checked, are refused everywhere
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

describe("the one Publish button", () => {
  /** What the page sends for these ticks, with every changed tool confirmed. */
  const button = async (names: string[], over: object = {}) => {
    const ticked = names.map((n) => ({ proposalId: named(n).proposalId, tool: named(n).tool }));
    const body = {
      publishedBy: "sara",
      ticked,
      comparedWith: review.live?.id ?? null,
      confirmedChanges: names.filter((n) => named(n).comparison === "changed"),
      takenAway: (review.live?.toolNames ?? []).filter((n) => !names.includes(n)),
      ...over,
    };
    const res = await fetch(`${API}/analyses/${number}/publish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const out = { status: res.status, body: (await res.json()) as { version?: number; error?: string } };
    await reload();
    return out;
  };
  const statuses = () => Object.fromEntries(review.tools.map((t) => [t.tool.toolName, t.status]));
  const decisions = async () => Number((await rt.sql`select count(*) as n from review_decision`)[0]?.n);
  /** Refused, and it is as if the button was never clicked. */
  const refused = async (names: string[], why: string, over: object = {}) => {
    const before = [statuses(), await decisions(), await versionRow()];
    expect(await button(names, over)).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining(why) },
    });
    expect([statuses(), await decisions(), await versionRow()]).toEqual(before);
    expect(await visible(alice)).toEqual(["close_my_ticket", "create_ticket", "list_my_tickets"]); // still v1
  };
  const versionRow = async () => ({
    ...(await rt.sql`select status, access_prepared from version where id = ${versionId}`)[0],
  });

  it("22. only the ticked tools go live, each with a decision and a name", async () => {
    const out = await button(["list_my_tickets"]);
    expect(out).toMatchObject({ status: 200, body: { version: review.version?.number } });
    expect(statuses()).toEqual({
      list_my_tickets: "approved",
      create_ticket: "proposed",
      close_my_ticket: "proposed",
      get_ticket: "proposed",
    });
    expect(named("list_my_tickets").decidedBy).toBe("sara");
    expect(review.version?.status).toBe("live");
    // Changed tools start with nobody, whoever had them before.
    expect(await visible(alice)).toEqual(["check_my_access"]);
    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "list_my_tickets",
      allowed: true,
      changedBy: "sara",
    });
    expect((await call(alice, "list_my_tickets")).ok).toBe(true);
    expect((await call(alice, "create_ticket", { title: "x" })).ok).toBe(false);
  });

  it("23. a tool approved earlier and not ticked now is left out, and the record says so", async () => {
    await approve("create_ticket");
    expect((await button(["list_my_tickets"])).status).toBe(200);
    expect(named("create_ticket")).toMatchObject({
      status: "rejected",
      reason: expect.stringContaining("Not ticked when version"),
    });
  });

  it("24. a tool with a problem or an open question is refused, and so is all that came with it", async () => {
    await refused(["list_my_tickets", "get_ticket"], "No ownership check");
    await analyse({
      "GET /tickets/{id}": { findings: [] },
      "POST /tickets": { needsConfirmation: "unknown" },
    });
    expect(named("get_ticket").open.join()).toContain("your app itself checks who");
    await refused(["list_my_tickets", "get_ticket"], "open it first");
    expect(named("create_ticket").open).toEqual(["answer what the code did not settle"]);
    await refused(["list_my_tickets", "create_ticket"], "open it first");
    expect(named("list_my_tickets").open).toEqual([]);
    // Once answered in the form, the tick is enough.
    expect((await approve("get_ticket", {}, { ownershipChecked: true })).status).toBe(200);
    expect(named("get_ticket").open).toEqual([]);
    expect((await button(["list_my_tickets", "get_ticket"])).status).toBe(200);
  });

  it("25. what goes live is what was on the screen", async () => {
    const seen = named("create_ticket");
    const ticked = [{ proposalId: seen.proposalId, tool: seen.tool }];
    await approve("create_ticket", { description: "Somebody else changed this." });
    await refused(["create_ticket"], "was changed since you opened this page", { ticked });
  });

  it("26. every changed tool is confirmed by name, and a new or unchanged one needs nothing", async () => {
    expect(named("list_my_tickets").comparison).toBe("changed");
    await refused(["list_my_tickets"], "not confirmed yet", { confirmedChanges: ["create_ticket"] });
    const effect = "Creates a support ticket owned by the signed-in customer."; // as the live tool has it
    await approve("create_ticket", { effect });
    await approve("close_my_ticket", { toolName: "shut_ticket" });
    expect(named("create_ticket").comparison).toBe("unchanged");
    expect(named("shut_ticket").comparison).toBe("new");
    expect((await button(["create_ticket", "shut_ticket"], { confirmedChanges: [] })).status).toBe(200);
    expect(await visible(alice)).toEqual(["create_ticket"]); // kept hers, and the new one starts with nobody
    expect(await visible(bob)).toEqual(["check_my_access"]);
  });

  it("27. it is compared with the version that is live now, not the one from before", async () => {
    expect(review.live).toMatchObject({ id: "ver_helpdesk_1", number: 1 });
    expect(review.live?.toolNames).toEqual(["close_my_ticket", "create_ticket", "list_my_tickets"]);
    await refused(["list_my_tickets"], "another version went live", { comparedWith: "ver_other" });
    await refused(["list_my_tickets"], "another version went live", { comparedWith: null });
  });

  it("28. access taken away on the draft stays away", async () => {
    await approve("create_ticket", { effect: "Creates a support ticket owned by the signed-in customer." });
    await sara.prepare("helpdesk", versionId, "sara");
    const off = { customerId: "alice", toolName: "create_ticket", allowed: false, changedBy: "sara" };
    expect((await sara.setDraftAccess("helpdesk", versionId, off)).status).toBe(200);
    expect((await button(["create_ticket"])).status).toBe(200);
    expect(await visible(alice)).toEqual(["check_my_access"]);
  });

  it("28b. what customers lose has to be read first, no more and no less", async () => {
    const seen = ["close_my_ticket", "create_ticket"];
    for (const takenAway of [[], ["create_ticket"], [...seen, "list_my_tickets"], ["create_ticket", "x"]]) {
      await refused(["list_my_tickets"], "takes away close_my_ticket, create_ticket", { takenAway });
    }
    expect((await button(["list_my_tickets"], { takenAway: undefined })).status).toBe(422);
    expect((await button(["list_my_tickets"], { takenAway: seen })).status).toBe(200);
  });

  it("28c. analyzed again, the same tool is not changed and keeps its customers", async () => {
    expect((await button(["create_ticket", "list_my_tickets"])).status).toBe(200);
    const set = { customerId: "alice", toolName: "create_ticket", allowed: true, changedBy: "sara" };
    await sara.set("helpdesk", set);
    const liveNumber = review.version?.number;
    await analyse({ "GET /tickets": { effect: "Shows the tickets of this customer." } });
    expect(review.live).toMatchObject({ number: liveNumber, sameCode: true });
    expect(named("create_ticket")).toMatchObject({ comparison: "unchanged", differences: [] });
    expect(named("list_my_tickets").comparison).toBe("changed");
    expect(named("list_my_tickets").differences).toMatchObject([
      { what: "What it does", after: "Shows the tickets of this customer." },
    ]);
    expect((await button(["create_ticket"])).status).toBe(200);
    expect(await visible(alice)).toEqual(["create_ticket"]);
  });

  describe("keep the live wording", () => {
    const REWORDED = {
      toolName: "show_my_tickets",
      effect: "Shows them.",
      description: "Shows the tickets.",
    };
    const keep = async (over: object = {}, id = named("show_my_tickets").proposalId, slug = "helpdesk") => {
      const res = await fetch(
        `http://localhost:${REQUEST_HANDLER_PORT}/projects/${slug}/proposals/${id}/keep-wording`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ keptBy: "sara", comparedWith: review.live?.id, ...over }),
        },
      );
      const out = { status: res.status, body: (await res.json()) as { error?: string } };
      await reload();
      return out;
    };
    /** Live from an analysis, with a customer, and then analyzed again with other words. */
    const again = async (change: object = REWORDED) => {
      await button(["list_my_tickets", "create_ticket"]);
      await sara.set("helpdesk", {
        customerId: "alice",
        toolName: "list_my_tickets",
        allowed: true,
        changedBy: "sara",
      });
      await analyse({ "GET /tickets": change });
    };

    it("28d. puts the words back, so its customers keep their access, and records who did it", async () => {
      const was = named("list_my_tickets").tool;
      await again();
      const t = named("show_my_tickets");
      expect(t).toMatchObject({ comparison: "new", insteadOf: "list_my_tickets", wordingKept: null });
      expect(t.liveWording).toEqual({
        toolName: was.toolName,
        effect: was.effect,
        description: was.description,
        inputSchema: was.inputSchema,
      });
      expect(await keep()).toMatchObject({ status: 200 });
      const now = named("list_my_tickets");
      expect(now).toMatchObject({
        proposalId: t.proposalId,
        status: "proposed", // nothing was approved by it
        comparison: "unchanged",
        differences: [],
        liveWording: null,
        wordingKept: { by: "sara" },
        tool: was,
      });
      const [row] = await rt.sql`
        select k.*, p.tool_name from kept_wording k join proposal p on p.id = k.proposal_id
        where k.proposal_id = ${t.proposalId}`;
      expect(row).toMatchObject({
        kept_by: "sara",
        live_version_id: review.live?.id,
        before: REWORDED,
        after: { toolName: "list_my_tickets" },
        tool_name: "show_my_tickets", // the AI's own answer stays
      });
      expect((await button(["list_my_tickets"], { takenAway: ["create_ticket"] })).status).toBe(200);
      expect(await visible(alice)).toEqual(["list_my_tickets"]);
    });

    it("28g. puts the words about the inputs back too, and only while the inputs are the same", async () => {
      type Inputs = { properties: Record<string, object>; required: string[] };
      const drafted = RECORDED["POST /tickets"]?.inputSchema as unknown as Inputs;
      const [first = ""] = Object.keys(drafted.properties);
      expect(drafted.required).toContain(first);
      const reworded = { ...drafted.properties[first], description: "In other words." };
      const inputs = (one: object) => ({
        inputSchema: { ...drafted, properties: { ...drafted.properties, [first]: one } },
      });
      await again({});
      await analyse({ "POST /tickets": inputs({ ...reworded, type: "array" }) });
      expect(named("create_ticket").liveWording).toBeNull();

      await analyse({ "POST /tickets": inputs(reworded) });
      const t = named("create_ticket");
      expect(t.differences).toMatchObject([
        { what: "Input descriptions", after: `${first}: In other words.` },
      ]);
      expect(t.liveWording).toMatchObject({ inputSchema: drafted });
      const store = (inputSchema: object) => workerSql`
        update capability_record set input_schema = ${workerSql.json(inputSchema as never)}
        where id = (select capability_record_id from proposal where id = ${t.proposalId})`;
      // Somebody changes what is required, and the page still shows the button.
      await store({ ...(t.tool.inputSchema as object), required: [] });
      expect(await keep({}, t.proposalId)).toMatchObject({ status: 409 });
      await store(t.tool.inputSchema as object);
      expect(await keep({}, t.proposalId)).toMatchObject({ status: 200 });
      expect(named("create_ticket")).toMatchObject({
        differences: [],
        liveWording: null,
        wordingKept: { by: "sara" },
        tool: { inputSchema: drafted },
      });
      const [row] = await rt.sql`select before, after from kept_wording where proposal_id = ${t.proposalId}`;
      expect(row).toMatchObject({
        before: { inputSchema: { properties: { [first]: { description: "In other words." } } } },
        after: { inputSchema: drafted },
      });
    });

    it("28e. is refused when anything else is different, whatever the page says", async () => {
      await again({ ...REWORDED, needsConfirmation: true });
      expect(named("show_my_tickets").liveWording).toBeNull();
      expect(await keep()).toMatchObject({ status: 409 });

      await analyse({ "GET /tickets": REWORDED });
      const id = named("show_my_tickets").proposalId;
      expect(named("show_my_tickets").liveWording).not.toBeNull();
      await rt.sql`update proposal set code_hash = 'another' where id = ${id}`;
      await reload();
      expect(named("show_my_tickets").liveWording).toBeNull();
      expect(await keep()).toMatchObject({ status: 409 });
      expect(named("show_my_tickets").tool.effect).toBe("Shows them.");
      expect(await rt.sql`select 1 from kept_wording where proposal_id = ${id}`).toHaveLength(0);
    });

    it("28f. it takes a name, this app's tool, an undecided one, and the version that was on the screen", async () => {
      await again();
      expect((await keep({ keptBy: " " })).status).toBe(422);
      expect((await keep({ tool: {} })).status).toBe(422);
      expect(await keep({ comparedWith: "another" })).toMatchObject({
        status: 409,
        body: { error: expect.stringContaining("another version is live now") },
      });
      expect((await keep({}, "nothing")).status).toBe(409);
      expect((await keep({}, undefined, "another-app")).status).toBe(409);
      await reject("show_my_tickets");
      expect(named("show_my_tickets").liveWording).toBeNull();
      expect((await keep()).status).toBe(409);
      expect((await approve("show_my_tickets")).status).toBe(200);
      expect(named("show_my_tickets").liveWording).toBeNull();
      expect((await keep()).status).toBe(409);
      expect(
        (await button(["show_my_tickets"], { takenAway: ["list_my_tickets", "create_ticket"] })).status,
      ).toBe(200);
      expect((await keep()).status).toBe(409); // published
    });
  });

  it("29. nothing is decided while identity is not chosen, and nothing is published twice", async () => {
    await rt.sql`update project set identity_mechanism = null where slug = 'helpdesk'`;
    await refused(["list_my_tickets"], "choose first how your app learns who the customer is");
    await seed();
    await agree(workerSql);
    await analyse();
    expect((await button(["list_my_tickets"])).status).toBe(200);
    expect(await button(["list_my_tickets"])).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("published already") },
    });
  });

  it("30. it takes a name, at least one tool of this analysis, and nothing it does not know", async () => {
    for (const over of [{ publishedBy: " " }, { ticked: [] }, { force: true }]) {
      expect((await button(["list_my_tickets"], over)).status).toBe(422);
    }
    const ticked = [{ proposalId: "of-another-analysis", tool: named("list_my_tickets").tool }];
    await refused([], "does not belong to this analysis", { ticked });
  });

  it("31. the Versions page knows which analysis a draft comes from", async () => {
    const { versions } = (await (await fetch(`${API}/dashboard`)).json()) as {
      versions: { id: string; analysis: number | null }[];
    };
    expect(versions.find((v) => v.id === versionId)?.analysis).toBe(number);
    expect(versions.find((v) => v.id === "ver_helpdesk_1")?.analysis).toBeNull();
  });

  it("32. the risk level comes from the address, whatever the AI wrote", async () => {
    await analyse({ "POST /tickets/close": { effect: "Changes nothing at all.", needsConfirmation: false } });
    const levels = Object.fromEntries(review.tools.map((t) => [t.tool.toolName, t.risk.level]));
    expect(levels).toEqual({
      close_my_ticket: "high",
      create_ticket: "medium",
      get_ticket: "low",
      list_my_tickets: "low",
    });
    expect(named("create_ticket").risk.why).toBe("It adds or changes something.");
  });

  const everyWay = async (name: string, why: string) => {
    expect(named(name).locks.join()).toContain(why);
    expect((await approve(name)).body.error).toContain(why);
    await refused([name], why);
    // Marked approved behind the form's back.
    await rt.sql`update capability_record set status = 'approved' where version_id = ${versionId} and tool_name = ${name}`;
    await reload();
    await refused([name], why);
    await sara.prepare("helpdesk", versionId, "sara");
    await sara.confirm("helpdesk", versionId, name, "sara");
    expect((await publish()).body.error).toContain(why);
  };
  it("33. a tool analyzed before the inputs were checked cannot be approved or published", async () => {
    await rt.sql`update proposal set inputs_checked = false where project_slug = 'helpdesk'`;
    await reload();
    await everyWay("list_my_tickets", "it has to be analyzed again");
  });
  it("34. nor can a sign-in route", async () => {
    await rt.sql`update proposal set api_path = '/login' where id = ${named("create_ticket").proposalId}`;
    await rt.sql`update capability_record set api_path = '/login' where version_id = ${versionId} and tool_name = 'create_ticket'`;
    await reload();
    expect(named("create_ticket").notSuitable).toContain("Signing in belongs in your own app");
    expect(named("list_my_tickets").notSuitable).toBeNull();
    await everyWay("create_ticket", "not suitable as a tool");
  });
  it("35. taking the password out of the inputs does not make it one that may", async () => {
    const drafted = { type: "object", properties: { title: {}, password: { type: "string" } } };
    await rt.sql`update proposal set input_schema = ${rtJson(drafted)}::jsonb where id = ${named("create_ticket").proposalId}`;
    await reload();
    await everyWay("create_ticket", "A password would pass through the AI");
  });
});

describe("what became of the live tools", () => {
  const job = () => rt.sql`select id from job where project_slug = 'helpdesk' and number = ${number}`;
  const fates = async () => {
    await reload();
    return Object.fromEntries((review.live?.tools ?? []).map((t) => [t.toolName, t.fate]));
  };
  /** The route is no longer in the code: not in the list, and never sent to the AI. */
  const takeOut = async (path: string, alsoFromList = true) => {
    const [j] = await job();
    await rt.sql`delete from proposal where job_id = ${j?.id} and api_path = ${path}`;
    if (!alsoFromList) return;
    await rt.sql`update source_index set work_list = (select coalesce(jsonb_agg(c), '[]') from
      jsonb_array_elements(work_list) c where c->>'path' <> ${path}) where job_id = ${j?.id}`;
  };

  it("37. all are found again, and one on the same route under another name is said to be that", async () => {
    await analyse({ "POST /tickets/close": { toolName: "end_ticket" } });
    expect(await fates()).toEqual({
      close_my_ticket: { kind: "proposed", as: "end_ticket" },
      create_ticket: { kind: "proposed", as: "create_ticket" },
      list_my_tickets: { kind: "proposed", as: "list_my_tickets" },
    });
    expect(named("end_ticket")).toMatchObject({ comparison: "new", insteadOf: "close_my_ticket" });
    expect(named("end_ticket").differences[0]).toMatchObject({ what: "Name", before: "close_my_ticket" });
    expect(named("get_ticket")).toMatchObject({ comparison: "new", insteadOf: null, differences: [] });
    expect(named("create_ticket").insteadOf).toBeNull();
    expect(review.live?.sameCode).toBe(false); // the live version was written by hand
  });

  it("38. one that an unfinished analysis missed is never called gone", async () => {
    await rt.sql`update job set status = 'incomplete' where number = ${number} and project_slug = 'helpdesk'`;
    await takeOut("/tickets/close", false);
    expect((await fates()).close_my_ticket).toEqual({ kind: "not_done" });
    // The one that was asked for and got no answer: its row is there, without a tool.
    await rt.sql`update proposal set outcome = 'undrafted', can_retry = true, capability_record_id = null
      where project_slug = 'helpdesk' and api_path = '/tickets' and api_method = 'POST'`;
    expect((await fates()).create_ticket).toEqual({ kind: "not_done" });
  });

  it("39. it is gone when the code was read and has no such route, and at any doubt it is not", async () => {
    await takeOut("/tickets/close");
    const closed = async () => (await fates()).close_my_ticket;
    expect(await closed()).toEqual({ kind: "gone" });
    const [j] = await job();
    const id = j?.id;
    const doubt = async (change: Promise<unknown>, why: string, back: () => Promise<unknown>) => {
      await change;
      expect(await closed(), why).toEqual({ kind: "unsure", why: expect.stringContaining(why) });
      await back();
      expect(await closed(), `${why}, put back`).toEqual({ kind: "gone" });
    };
    const index = (column: string, value: object) =>
      rt.sql`update source_index set ${rt.sql(column)} = ${rtJson(value)}::jsonb where job_id = ${id}`;
    const status = (to: string) => rt.sql`update job set status = ${to} where id = ${id}`;
    await doubt(index("route_notes", [{ file: "a.ts", line: 1, message: "?" }]), "could not be read", () =>
      index("route_notes", []),
    );
    await doubt(index("excluded_files", [{ path: "a.ts", reason: "?" }]), "could not be read", () =>
      index("excluded_files", []),
    );
    await doubt(status("failed"), "did not finish", () => status("ready_for_review"));
    // The routes are listed before the AI is asked, so an unfinished analysis knows them all.
    await status("incomplete");
    expect(await closed()).toEqual({ kind: "gone" });
    const published = (at: string) =>
      rt.sql`update version set published_at = now() + ${at}::interval where id = 'ver_helpdesk_1'`;
    await doubt(published("1 hour"), "older than the live version", () => published("-1 hour"));
    await rt.sql`delete from source_index where job_id = ${id}`;
    expect(await closed()).toEqual({ kind: "unsure", why: expect.stringContaining("no list") });
  });

  it("40. beside an analysis, it also matters which is newer, where the code came from, and openapi.json", async () => {
    for (const t of ["create_ticket", "list_my_tickets"]) await approve(t);
    expect((await goLive()).status).toBe(200);
    const before = number;
    await analyse();
    await takeOut("/tickets");
    const created = async () => (await fates()).create_ticket;
    expect(await created()).toEqual({ kind: "gone" });
    expect(review.live?.sameCode).toBe(true);
    const [j] = await job();
    const unsure = async (why: string) =>
      expect(await created(), why).toEqual({ kind: "unsure", why: expect.stringContaining(why) });

    for (const [column, was] of [
      ["source_subpath", null],
      ["source_repo", null],
      ["source_ref", "HEAD"],
    ] as const) {
      await rt.sql`update job set ${rt.sql(column)} = 'elsewhere' where id = ${j?.id}`;
      await unsure("another folder, branch or repository");
      if (column !== "source_ref") expect(review.live?.sameCode).toBe(false);
      await rt.sql`update job set ${rt.sql(column)} = ${was} where id = ${j?.id}`;
    }
    const kept = (await rt.sql`select openapi_operations as o from source_index where job_id = ${j?.id}`)[0]
      ?.o;
    expect(kept.length).toBeGreaterThan(0);
    await rt.sql`update source_index set openapi_operations = '[]' where job_id = ${j?.id}`;
    await unsure("no openapi.json");
    await rt.sql`update source_index set openapi_operations = ${rtJson(kept)}::jsonb where job_id = ${j?.id}`;
    await rt.sql`update job set commit_sha = 'another' where id = ${j?.id}`;
    expect(await created()).toEqual({ kind: "gone" });
    expect(review.live?.sameCode).toBe(false);
    // The live version's own analysis was made after this one.
    await rt.sql`update job set number = ${number + 100} where project_slug = 'helpdesk' and number = ${before}`;
    await unsure("older than the live version");
  });
});

describe("analyses from before the inputs were checked", () => {
  const checked = async () =>
    (
      await rt.sql`select distinct p.inputs_checked as c from proposal p join job j on j.id = p.job_id
      where j.project_slug = 'helpdesk' and j.number = ${number}`
    ).map((r) => r.c);
  it("36. a new analysis counts, and an older one only when it holds something newer code wrote", async () => {
    expect(await checked()).toEqual([true]);
    const forget = () => rt.sql`update proposal set inputs_checked = false where project_slug = 'helpdesk'`;
    const kept = await rt.sql`select id, needed_inputs from proposal where needed_inputs <> '[]'::jsonb`;
    await rt.sql`update proposal set needed_inputs = '[]'::jsonb where project_slug = 'helpdesk'`;
    await forget();
    await push();
    expect(await checked()).toEqual([true]); // it knows the app's other addresses
    await rt.sql`update capability_record set other_addresses = null where project_slug = 'helpdesk'`;
    for (const k of kept) {
      await rt.sql`update proposal set needed_inputs = ${rtJson(k.needed_inputs)}::jsonb where id = ${k.id}`;
    }
    await forget();
    await push();
    expect(await checked()).toEqual([true]); // it knows which inputs the code reads
    await rt.sql`update proposal set needed_inputs = '[]'::jsonb where project_slug = 'helpdesk'`;
    await forget();
    await push();
    expect(await checked()).toEqual([false]);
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
