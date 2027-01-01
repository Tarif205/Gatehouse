/**
 * Starting an analysis from the website, and the worker program that runs it.
 *
 * What these tests prove:
 *   - a request makes one job, with the project's own source, and never a second while one is open
 *   - the browser cannot choose what is read
 *   - a waiting job goes submitted, running, ready for review, and its results are at the API
 *   - a job whose worker died is failed with a reason, and one whose worker is alive is not
 *   - results of a job that was given up are not written
 *   - the worker program refuses a model that costs money
 *
 * No AI runs here. Model answers are recorded, and the database is the real one.
 */
import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Analysis } from "../../request-handler/src/analyses.js";
import type { AnalysisSetup } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { connect } from "../src/db.js";
import { claimNextJob, failLostJobs, finishJob, WORKER_SILENT_SECONDS } from "../src/job-runner.js";
import { announce, workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

const ROOT = join(import.meta.dirname, "..", "..", "..");
const FREE = { provider: "ollama", modelId: "free-model", grade: "smoke-test-only" } as const;
let sql: ReturnType<typeof connect>;
let apiSql: ReturnType<typeof makeSql>;
let api: Server;

beforeAll(async () => {
  await push();
  sql = connect();
  apiSql = makeSql();
  api = createAccessApi(apiSql, noSignIn).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
});
afterAll(async () => {
  await seed();
  await sql`delete from worker`;
  await new Promise((r) => api.close(r));
  await apiSql.end();
  await sql.end();
});
beforeEach(async () => {
  await sql`delete from worker`;
  await sql`delete from job where status = 'submitted'`; // the queue is shared by all projects
  await seed();
  await agree(sql);
});

const url = (slug = "helpdesk") =>
  `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/${slug}/analyses`;
async function start(body: object = { requestedBy: "sara" }, slug?: string) {
  const res = await fetch(url(slug), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { number?: number; error?: string } };
}
const read = async () => (await (await fetch(url())).json()) as { analyses: Analysis[] } & AnalysisSetup;
const newest = async () => (await read()).analyses[0] as Analysis;
/** Recorded answers in the order the worker asks. */
const model = (before: () => Promise<void> = async () => {}) => {
  const recorded = recordedModel(
    Object.keys(RECORDED)
      .sort()
      .map((route) => ({ object: RECORDED[route] })),
  ).model;
  const answer = recorded.doGenerate.bind(recorded);
  recorded.doGenerate = async (options) => {
    await before();
    return answer(options);
  };
  return recorded;
};
const options = (m = model()) => ({
  repoPath: ROOT,
  model: m,
  provider: "ollama" as const,
  drafter: FREE,
  limits: { maxSeconds: 600, maxCostUsd: 2 },
});
const silent = async (id: string) => {
  const ago = WORKER_SILENT_SECONDS + 5;
  await sql`update job set claimed_at = now() - make_interval(secs => ${ago}) where claimed_by = ${id}`;
  await sql`update worker set seen_at = now() - make_interval(secs => ${ago}) where id = ${id}`;
};

it("1. a request becomes one waiting job, with the source the project was set up with", async () => {
  expect(await start()).toEqual({ status: 202, body: { ok: true, number: 1 } });
  expect(await newest()).toMatchObject({
    number: 1,
    status: "submitted",
    requestedBy: "sara",
    modelGrade: null,
  });
  const [job] =
    await sql`select source_kind, source_ref, source_subpath, policies from job where status = 'submitted'`;
  expect(job).toEqual({
    source_kind: "local-git",
    source_ref: "HEAD",
    source_subpath: "fixtures/helpdesk",
    policies: { summary: "Customers may create tickets and see only their own." },
  });
});

it("2. the browser cannot choose what is read", async () => {
  expect((await start({ requestedBy: "sara", sourceSubpath: "../secrets" })).status).toBe(422);
  expect((await read()).analyses).toEqual([]);
});

it("3. two clicks at once make one job, and another is possible once it has finished", async () => {
  const both = await Promise.all([start(), start()]);
  expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
  await claimNextJob(sql, "w");
  expect((await start()).body.error).toContain("analysis 1 has not finished yet"); // running counts too
  const [job] = await sql`select id from job where status = 'running'`;
  await finishJob(sql, job?.id, { status: "failed", reason: "x" });
  expect((await start()).body.number).toBe(2);
});

it("3b. a click that arrives while another is still being written waits for it", async () => {
  let second: ReturnType<typeof start> | undefined;
  await sql.begin(async (tx) => {
    await tx`select 1 from project where slug = 'helpdesk' for update`;
    await tx`insert into job (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
      values ('first-click', 1, 'helpdesk', 'local-git', 'HEAD', '{}'::jsonb, 'submitted', 'sara')`;
    second = start();
    await new Promise((done) => setTimeout(done, 500));
  });
  expect(await second).toMatchObject({
    status: 409,
    body: { error: expect.stringContaining("not finished") },
  });
});

it("4. a project without code, or no project at all, starts nothing", async () => {
  await sql`update project set source_ref = null where slug = 'helpdesk'`;
  expect(await start()).toMatchObject({
    status: 409,
    body: { error: expect.stringContaining("no code connected") },
  });
  expect((await read()).source).toBeNull();
  expect((await start(undefined, "nobody")).status).toBe(404);
});

it("5. the worker takes it from submitted to running to ready, and the results are there", async () => {
  await start();
  const seen: unknown[] = [];
  const watching = model(async () => {
    const a = await newest();
    seen.push([a.status, a.progress?.done, a.progress?.of]);
  });
  const done = await workOnce(sql, "w", options(watching));
  expect(done?.out.ok).toBe(true);
  expect(seen).toEqual([0, 1, 2, 3].map((n) => ["running", n, 4]));
  const a = await newest();
  expect(a).toMatchObject({ status: "ready_for_review", modelId: "free-model", modelGrade: "demo" });
  expect(a.proposals).toHaveLength(4);
  expect(await workOnce(sql, "w", options())).toBeUndefined(); // nothing is waiting any more
});

it("6. a job that fails says why", async () => {
  await sql`update project set source_ref = 'no-such-branch' where slug = 'helpdesk'`;
  await start();
  await workOnce(sql, "w", options());
  const a = await newest();
  expect(a.status).toBe("failed");
  expect(a.failureReason).toContain("no-such-branch");
});

it("7. a job whose worker died is failed with a reason, and the project is free again", async () => {
  await start();
  const leave = await announce(sql, "dead", FREE);
  await claimNextJob(sql, "dead");
  expect(await failLostJobs(sql)).toBe(0); // it has just spoken
  await sql`delete from worker where id = 'dead'`;
  expect(await failLostJobs(sql)).toBe(0); // just taken, so its worker gets time to speak
  await sql`insert into worker (id, model_id, model_grade) values ('dead', 'free-model', 'demo')`;
  await silent("dead");
  expect(await failLostJobs(sql)).toBe(1);
  expect(await newest()).toMatchObject({
    status: "failed",
    failureReason: expect.stringContaining("the worker stopped"),
  });
  expect((await start()).status).toBe(202);
  await leave();
  // Had it only been slow, its late ending would not undo that.
  const [lost] = await sql`select id from job where status = 'failed'`;
  await finishJob(sql, lost?.id, { status: "ready_for_review" });
  expect(await sql`select status from job where id = ${lost?.id}`).toEqual([{ status: "failed" }]);
});

it("8. a long job is not taken for lost while its worker is alive", async () => {
  await start();
  const leave = await announce(sql, "slow", FREE);
  await claimNextJob(sql, "slow");
  await sql`update job set claimed_at = now() - interval '20 minutes' where claimed_by = 'slow'`;
  expect(await failLostJobs(sql)).toBe(0);
  await leave();
  expect(await failLostJobs(sql)).toBe(1); // gone without a word
});

it("9. the worker clears lost jobs before it looks for new ones", async () => {
  await start();
  await claimNextJob(sql, "dead");
  await silent("dead");
  await workOnce(sql, "w", options());
  expect((await newest()).status).toBe("failed");
});

it("10. results of a job that was given up are not written, and it stays failed", async () => {
  await start();
  const slept = model(async () => {
    await silent("w");
    await failLostJobs(sql);
  });
  const done = await workOnce(sql, "w", options(slept));
  expect(done?.out).toMatchObject({ ok: false, reason: expect.stringContaining("given up") });
  const a = await newest();
  expect(a).toMatchObject({ status: "failed", proposals: [] });
  expect(a.failureReason).toContain("the worker stopped");
  expect(await sql`select 1 from version where project_slug = 'helpdesk' and status = 'draft'`).toHaveLength(
    0,
  );
});

it("11. the API says whether a worker is there, and which model it has", async () => {
  expect((await read()).worker).toBeNull();
  const leave = await announce(sql, "w", FREE);
  expect(await read()).toMatchObject({
    worker: { modelId: "free-model", modelGrade: "demo" },
    service: { name: "Ollama" },
    source: { ref: "HEAD", subpath: "fixtures/helpdesk" },
  });
  await silent("w");
  expect((await read()).worker).toBeNull();
  await leave();
});

it("12. the worker program refuses a model that costs money, before it takes a job", () => {
  const out = spawnSync(
    process.execPath,
    [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "src/worker.ts"],
    {
      cwd: join(ROOT, "apps", "analysis-worker"),
      encoding: "utf8",
      timeout: 20_000, // it would otherwise wait for work for ever
      env: { ...process.env, MODEL_PROVIDER: "anthropic", MODEL_ID: "", ANTHROPIC_API_KEY: "not-a-key" },
    },
  );
  expect(out.status).toBe(2);
  expect(out.stderr).toContain("refusing to run");
});
