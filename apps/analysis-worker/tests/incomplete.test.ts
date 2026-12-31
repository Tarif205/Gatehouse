/**
 * Slice 4: an analysis that could not finish says so, and asks later for only what is missing.
 *
 * What these tests prove:
 *   - a limit in the middle makes the analysis "incomplete", with how many tools are done and why
 *   - a retry asks only for what is missing, of the same version of the code, and changes nothing
 *     about the tools and the decisions that were there
 *   - a retry goes past none of the rules: agreement, one analysis at a time, published versions
 *   - Groq's limit for the day stops the asking at once, and its limit for the minute does not
 *
 * No AI runs here. Model answers are recorded, and the database is the real one.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Analysis } from "../../request-handler/src/analyses.js";
import { makeSql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import type { Review } from "../../request-handler/src/reviewing.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { connect } from "../src/db.js";
import { paced } from "../src/groq-free.js";
import { failLostJobs, finishJob, StopAsking, WORKER_SILENT_SECONDS } from "../src/job-runner.js";
import { writeProposals } from "../src/proposal.js";
import { workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

const TODAY = "Groq's free limit for today is reached; the rest can continue tomorrow";
const ORDER = ["GET /tickets", "GET /tickets/{id}", "POST /tickets", "POST /tickets/close"];
let sql: ReturnType<typeof connect>;
let apiSql: ReturnType<typeof makeSql>;
let api: Server;

beforeAll(async () => {
  await push();
  sql = connect();
  apiSql = makeSql();
  api = createAccessApi(apiSql).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
});
beforeEach(async () => {
  await sql`delete from worker`;
  await sql`delete from job where status = 'submitted'`; // the queue is shared by all projects
  await seed();
  await agree(sql);
  await sql`insert into worker (id, provider, model_id, model_grade) values ('w', 'ollama', 'm', 'demo')`;
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await seed();
  await sql`delete from worker`;
  await new Promise((r) => api.close(r));
  await apiSql.end();
  await sql.end();
});

const base = () => `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/helpdesk`;
const get = async <T>(path: string) => (await (await fetch(`${base()}/${path}`)).json()) as T;
async function post(path: string, body: object = { requestedBy: "sara" }) {
  const res = await fetch(`${base()}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
const newest = async () => (await get<{ analyses: Analysis[] }>("analyses")).analyses[0] as Analysis;
const review = () => get<Review>("analyses/1/review");
const outcomes = async () =>
  Object.fromEntries(
    (await newest()).proposals.map((p) => [
      `${p.apiMethod} ${p.apiPath}`,
      p.canRetry ? "missing" : p.outcome,
    ]),
  );

type Answer = { object?: unknown; error?: Error; text?: string };
/** Runs the waiting job. The answers are for the operations it asks about, in order. */
async function work(
  answers: Answer[],
  opts: { grade?: "evidence" | "smoke-test-only"; modelId?: string } = {},
) {
  const { model, prompts } = recordedModel(answers);
  await workOnce(sql, "w", {
    repoPath: join(import.meta.dirname, "..", "..", ".."),
    model,
    provider: "ollama",
    drafter: { modelId: opts.modelId ?? "m", grade: opts.grade ?? "smoke-test-only" },
    limits: { maxSeconds: 60, maxCostUsd: 2 },
  });
  return prompts.map((p) => /form about: (\S+ \S+)/.exec(p.text)?.[1]);
}
const good = (operation: string) => ({ object: RECORDED[operation] });
/** Two answers, and then the limit of the day. */
async function stoppedHalfway() {
  await post("analyses");
  return await work([good("GET /tickets"), good("GET /tickets/{id}"), { error: new StopAsking(TODAY) }]);
}

it("1. the limit of the day: asking stops, and the analysis says what is done and what to do", async () => {
  const asked = await stoppedHalfway();
  expect(asked).toEqual(ORDER.slice(0, 3)); // the fourth was not even asked
  expect(await newest()).toMatchObject({
    status: "incomplete",
    failureReason: `2 of 4 tools done. ${TODAY}.`,
  });
  expect(await outcomes()).toEqual({
    "GET /tickets": "accepted",
    "GET /tickets/{id}": "accepted",
    "POST /tickets": "missing",
    "POST /tickets/close": "missing",
  });
});

it("2. a retry asks only for what is missing, and leaves tools and decisions as they were", async () => {
  await stoppedHalfway();
  const before = await review();
  const listed = before.tools.find((t) => t.tool.toolName === "list_my_tickets");
  // Renamed by the developer to what the AI will call the next one: that must be noticed.
  const tool = { ...listed?.tool, toolName: "create_ticket" };
  const identity = { type: "signed_token", header: "X-Id", audience: "helpdesk", ttlSeconds: 60 };
  const decision = { decision: "approve", decidedBy: "tom", tool, identity };
  expect((await post(`proposals/${listed?.proposalId}/decision`, decision)).status).toBe(200);
  await sql`update version set access_prepared = true where id = ${before.version?.id as string}`;

  expect((await post("analyses/1/retry")).status).toBe(202);
  expect((await newest()).status).toBe("submitted");
  const other = { object: { ...RECORDED["POST /tickets"], toolName: "open_ticket" } };
  const asked = await work([good("POST /tickets"), other, good("POST /tickets/close")]);
  expect(asked).toEqual(["POST /tickets", "POST /tickets", "POST /tickets/close"]);

  expect(await newest()).toMatchObject({ number: 1, status: "ready_for_review", failureReason: null });
  expect(Object.values(await outcomes())).toEqual(["accepted", "accepted", "accepted", "accepted"]);
  const after = await review();
  expect(after.version).toEqual(before.version);
  // All four in the same draft, not two in a second one: publishing that would drop the others.
  expect(
    await sql`select distinct version_id from capability_record where version_id in
    (select id from version where project_slug = 'helpdesk' and status = 'draft')`,
  ).toHaveLength(1);
  expect(after.tools.map((t) => `${t.tool.toolName} ${t.status}`).sort()).toEqual([
    "close_my_ticket proposed",
    "create_ticket approved",
    "get_ticket proposed",
    "open_ticket proposed",
  ]);
  const [version] = await sql`select access_prepared from version where id = ${before.version?.id as string}`;
  expect(version?.access_prepared).toBe(false); // it was compared without the new tools
});

it("3. a retry that is stopped too stays incomplete, counts on, and can be asked again", async () => {
  await stoppedHalfway();
  await post("analyses/1/retry");
  await work([good("POST /tickets"), { error: new StopAsking(TODAY) }]);
  expect(await newest()).toMatchObject({
    status: "incomplete",
    failureReason: `3 of 4 tools done. ${TODAY}.`,
  });
  await post("analyses/1/retry");
  expect(await work([good("POST /tickets/close")])).toEqual(["POST /tickets/close"]);
  expect((await newest()).status).toBe("ready_for_review");
});

it("4. an answer that never came is missing too, and the reason does not speak of tomorrow", async () => {
  await post("analyses");
  await work([{ text: "no" }, good("GET /tickets/{id}"), good("POST /tickets"), good("POST /tickets/close")]);
  expect(await newest()).toMatchObject({
    status: "incomplete",
    failureReason: "3 of 4 tools done. The AI gave no usable answer for the rest.",
  });
});

it("5. nothing answered at all: incomplete, and a retry makes the first draft version", async () => {
  await post("analyses");
  await work([{ error: new StopAsking(TODAY) }]);
  expect((await newest()).failureReason).toMatch(/^0 of 4 tools done/);
  expect((await review()).version).toBeNull();
  await post("analyses/1/retry");
  expect(await work(ORDER.map(good))).toEqual(ORDER);
  expect((await review()).tools).toHaveLength(4);
});

it("6. a retry reads the same version of the code as the first time", async () => {
  await stoppedHalfway();
  const { commitSha } = await newest();
  await sql`update job set source_ref = 'no-such-branch'`; // the branch moved on, or is gone
  await post("analyses/1/retry");
  await work([good("POST /tickets"), good("POST /tickets/close")]);
  expect(await newest()).toMatchObject({ status: "ready_for_review", commitSha });
});

it("7. a retry that goes wrong keeps what was there, and gives the reason", async () => {
  await stoppedHalfway();
  await post("analyses/1/retry");
  await sql`delete from ai_consent`; // no longer agreed to by the time the worker gets to it
  expect(await work([good("POST /tickets")])).toEqual([]);
  expect(await newest()).toMatchObject({ status: "incomplete" });
  expect((await newest()).failureReason).toContain("nobody has agreed yet");
  expect((await review()).tools).toHaveLength(2);

  // However it stops, also when a newer worker reads no route in the same code.
  for (const status of ["failed", "blocked", "not_supported", "no_routes"] as const) {
    await sql`update job set status = 'running'`;
    await finishJob(sql, (await newest()).id, { status, reason: "x" });
    expect((await newest()).status).toBe("incomplete");
  }

  await agree(sql);
  await post("analyses/1/retry");
  const ago = WORKER_SILENT_SECONDS + 5;
  await sql`delete from worker`;
  await sql`update job set status = 'running', claimed_at = now() - make_interval(secs => ${ago})`;
  await failLostJobs(sql);
  expect((await newest()).status).toBe("incomplete");
});

it("8. only an incomplete analysis can be retried, one at a time, by somebody with a name", async () => {
  await stoppedHalfway();
  expect((await post("analyses/1/retry", { requestedBy: " " })).status).toBe(422);
  expect((await post("analyses/9/retry")).error).toContain("no such analysis");
  await post("analyses"); // a second analysis is waiting
  expect((await post("analyses/1/retry")).error).toContain("analysis 2 has not finished yet");
  await sql`update job set status = 'failed' where number = 2`;
  expect((await post("analyses/2/retry")).error).toContain("not missing any tools");
  const both = await Promise.all([post("analyses/1/retry"), post("analyses/1/retry")]);
  expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
  expect((await sql`select retried_by from job where number = 1`)[0]?.retried_by).toBe("sara");
});

it("9. a retry needs the same agreement as an analysis", async () => {
  await stoppedHalfway();
  await sql`delete from ai_consent`;
  expect((await post("analyses/1/retry")).error).toContain("somebody has to agree first");
  expect((await newest()).status).toBe("incomplete");
});

it("10. nothing is added to a version that was published, also when that happens meanwhile", async () => {
  await stoppedHalfway();
  const id = (await review()).version?.id as string;
  await sql`update version set status = 'superseded' where id = ${id}`;
  expect((await post("analyses/1/retry")).error).toContain("has been published");
  await sql`update version set status = 'draft' where id = ${id}`;
  await post("analyses/1/retry");
  await sql`update version set status = 'superseded' where id = ${id}`;
  await work([good("POST /tickets"), good("POST /tickets/close")]);
  expect((await newest()).failureReason).toContain("has been published");
  expect(await sql`select 1 from capability_record where version_id = ${id}`).toHaveLength(2);
});

it("11. one demo makes the whole analysis a demo, and both models are named", async () => {
  await stoppedHalfway();
  await post("analyses/1/retry");
  await work([good("POST /tickets"), good("POST /tickets/close")], { grade: "evidence", modelId: "real" });
  expect(await newest()).toMatchObject({ modelGrade: "demo", modelId: "m and real" });
});

it("12. an operation that cannot be sent is no reason to try again", async () => {
  await stoppedHalfway();
  // As the worker writes it when the code is too long for one question.
  await sql`update proposal set can_retry = false where api_path = '/tickets/close'`;
  await post("analyses/1/retry");
  expect(await work([good("POST /tickets")])).toEqual(["POST /tickets"]);
  expect((await newest()).status).toBe("ready_for_review");
});

it("12b. nor is one whose code cannot be sent, where it comes from", async () => {
  const [job] =
    await sql`insert into job (id, number, project_slug, source_kind, source_ref, policies, status,
    requested_by) values ('too-long', 1, 'helpdesk', 'local-git', 'HEAD', '{}'::jsonb, 'running', 'x') returning id`;
  const none = { ok: false, rejected: false, attempts: 1 } as const;
  const about = (path: string) => ({ method: "GET", path, foundIn: "code", notInOpenApi: true }) as const;
  const written = await writeProposals(sql, { jobId: job?.id, projectSlug: "helpdesk" }, [
    { candidate: about("/long"), reviewed: { ...none, reason: "too long to send", cannotAsk: true } },
    { candidate: about("/later"), reviewed: { ...none, reason: TODAY, stoppedByLimit: true } },
  ]);
  expect(written).toMatchObject({ undrafted: 2, left: 1, total: 2 });
});

const answer = (status: number, message: string, headers: Record<string, string> = {}) =>
  vi.fn(async () => new Response(JSON.stringify({ error: { message } }), { status, headers }));
it.each([
  ["the words", "Rate limit reached on tokens per day (TPD): Limit 200000", {}],
  ["the short words", "Limit reached (RPD)", {}],
  ["no requests left today", "Too many requests", { "x-ratelimit-remaining-requests": "0" }],
  ["a wait of many minutes", "Too many requests", { "retry-after": "900" }],
])("13. Groq's limit for the day is known by %s", async (_by, message, headers) => {
  await expect(paced(answer(429, message, headers), 0)("http://x")).rejects.toThrow(StopAsking);
});
it("14. its limit for the minute is not, and neither is another error", async () => {
  const minute = answer(429, "Rate limit reached on tokens per minute (TPM)", {
    "retry-after": "40",
    "x-ratelimit-remaining-requests": "61",
  });
  const res = await paced(minute, 0)("http://x");
  expect(res.status).toBe(429);
  expect(await res.text()).toContain("per minute"); // still there to read
  expect((await paced(answer(500, "try again another day"), 0)("http://x")).status).toBe(500);
});
