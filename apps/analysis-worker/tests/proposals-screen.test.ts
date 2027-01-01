/**
 * What the Proposals screen is given: a real job's results, through the real API.
 *
 * What these tests prove:
 *   - a demo's drafts are marked as a demo all the way from the job to the API, and a job that
 *     did not say who drafted it is never passed off as evidence
 *   - failures, findings and a second asking are shown, not hidden
 *   - a run is saved exactly as the API gives it, and only when it has finished
 *   - a project with analyses can still be seeded again
 *
 * No AI runs here. Model answers are recorded, and the database is the real one.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Analysis } from "../../request-handler/src/analyses.js";
import { makeSql } from "../../request-handler/src/db.js";
import { saveRun } from "../../request-handler/src/save-run.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { runOneJob } from "../src/analyse.js";
import { connect } from "../src/db.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

const APPS = join(import.meta.dirname, "..", "..");
let sql: ReturnType<typeof connect>;
/** The API reads through its own connection, as it does in real use. */
let apiSql: ReturnType<typeof makeSql>;
// Away from UTC, so that a time read in the wrong zone shows up on every machine.
process.env.TZ = "Asia/Tokyo";
let api: Server;
let folder: string;

beforeAll(async () => {
  sql = connect();
  await seed();
  await agree(sql);
  apiSql = makeSql();
  api = createAccessApi(apiSql, noSignIn).listen(0, "127.0.0.1");
  await new Promise((r) => api.once("listening", r));
  folder = await mkdtemp(join(tmpdir(), "gatehouse-saved-"));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
  await new Promise((r) => api.close(r));
  await sql`delete from version where status = 'draft' and project_slug = 'helpdesk'`;
  await sql`delete from job where requested_by = 'proposals-screen'`;
  await apiSql.end();
  await sql.end();
});

async function get(slug = "helpdesk") {
  const res = await fetch(
    `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/${slug}/analyses`,
  );
  return { status: res.status, body: (await res.json()) as { analyses: Analysis[]; error?: string } };
}

async function newJob() {
  const id = `job_${randomUUID()}`;
  const [row] = await sql`
    insert into job (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
    select ${id}, coalesce(max(number), 0) + 1, 'helpdesk', 'local-git', 'HEAD', ${sql.json({})},
      'running', 'proposals-screen'
    from job where project_slug = 'helpdesk' returning number`;
  return { id, number: Number(row?.number) };
}

type Options = Parameters<typeof runOneJob>[2];
async function run(answers: Parameters<typeof recordedModel>[0], opts: Partial<Options> = {}) {
  const job = await newJob();
  const out = await runOneJob(
    sql,
    {
      ...job,
      projectSlug: "helpdesk",
      sourceKind: "local-git",
      sourceRef: "HEAD",
      sourceSubpath: "fixtures/helpdesk",
      policies: {},
      status: "running",
      requestedBy: "proposals-screen",
      commitSha: null,
      progress: null,
      failureReason: null,
    },
    {
      repoPath: join(APPS, ".."),
      model: recordedModel(answers).model,
      provider: "ollama",
      limits: { maxSeconds: 600, maxCostUsd: 2 },
      ...opts,
    },
  );
  expect(out.ok).toBe(true);
  const analysis = (await get()).body.analyses.find((a) => a.id === job.id);
  if (!analysis) throw new Error("the API did not list the job");
  return analysis;
}
const good = Object.values(RECORDED).map((object) => ({ object }));

it("1. a demo job reaches the API marked as a demo, with its findings and its evidence", async () => {
  const a = await run(good, { drafter: { modelId: "free-model", grade: "smoke-test-only" } });
  expect(a).toMatchObject({ modelId: "free-model", modelGrade: "demo", status: "ready_for_review" });
  expect(a.commitSha).toMatch(/^[0-9a-f]{40}$/);
  expect(a.proposals.length).toBeGreaterThanOrEqual(4);
  // The list that no AI had a part in, with what only the code has and what is described as well.
  expect(a.found).toHaveLength(a.proposals.length);
  expect(a.found).toContainEqual(expect.objectContaining({ path: "/tickets/close", describedIn: null }));
  expect(a.found).toContainEqual(
    expect.objectContaining({
      path: "/tickets",
      file: "src/server.ts",
      line: expect.any(Number),
      describedIn: "src/openapi.json",
    }),
  );
  const findings = a.proposals.flatMap((p) => p.findings);
  expect(findings.some((f) => f.level === "blocking")).toBe(true);
  const cited = a.proposals.find((p) => p.evidence.length > 0)?.evidence[0];
  expect(cited).toMatchObject({ file: expect.any(String), line: expect.any(Number) });
});

it("2. only the evidence model is recorded as evidence", async () => {
  const a = await run(good, { drafter: { modelId: "the-real-one", grade: "evidence" } });
  expect(a.modelGrade).toBe("evidence");
});

it("3. a job that did not say who drafted it says so, and is not called evidence", async () => {
  const a = await run(good);
  expect(a).toMatchObject({ modelId: null, modelGrade: null });
});

it("4. an unusable answer is shown with the reason, and a second asking is not hidden", async () => {
  const unusable = { object: { toolName: 7 } } as unknown as (typeof good)[number];
  const once = await run([unusable], { askAgainIfUnusable: true });
  for (const p of once.proposals) {
    expect(p).toMatchObject({ outcome: "undrafted", askedAgain: true, toolName: null });
    expect(p.detail).toContain("toolName");
  }
  const never = await run([unusable]);
  expect(never.proposals.every((p) => p.askedAgain === false)).toBe(true);
});

it("10. times are the real ones, wherever the computer is", async () => {
  const before = Date.now();
  const a = await run(good);
  for (const at of [a.createdAt, a.finishedAt as string]) {
    expect(Math.abs(Date.parse(at) - before)).toBeLessThan(60_000);
  }
});

it("5. each analysis has only its own proposals, newest analysis first", async () => {
  await run(good);
  const { analyses } = (await get()).body;
  const numbers = analyses.map((a) => a.number);
  expect(numbers).toEqual([...numbers].sort((a, b) => b - a));
  const ids = analyses.flatMap((a) => a.proposals.map((p) => p.id));
  expect(new Set(ids).size).toBe(ids.length);
  const [{ n }] = (await sql`select count(*)::int as n from proposal p join job j on j.id = p.job_id
    where j.project_slug = 'helpdesk'`) as unknown as [{ n: number }];
  expect(ids).toHaveLength(n);
  const shown = analyses.flatMap((x) => x.proposals.flatMap((p) => p.findings)).length;
  const [f] = await sql`select count(*)::int as n from finding`;
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBe(f?.n);
});

it("6. a project that does not exist is a 404, not an empty list", async () => {
  expect(await get("nobody")).toMatchObject({ status: 404, body: { error: "Project not found" } });
});

it("7. the saved run is exactly what the API gives, and only for a finished analysis", async () => {
  const a = await run(good, { drafter: { modelId: "free-model", grade: "smoke-test-only" } });
  const file = join(folder, "saved.json");
  await saveRun(apiSql, "helpdesk", a.number, file);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
    savedAt: expect.any(String),
    project: "helpdesk",
    analysis: a,
  });
  const unfinished = await newJob();
  await expect(saveRun(apiSql, "helpdesk", unfinished.number, file)).rejects.toThrow('"running"');
  await expect(saveRun(apiSql, "helpdesk", 999_999, file)).rejects.toThrow("no analysis number");
});

it("8. the demo job refuses a model that costs money, before it touches anything", () => {
  const out = spawnSync(
    process.execPath,
    [join(APPS, "..", "node_modules", "tsx", "dist", "cli.mjs"), "src/demo-job.ts"],
    {
      cwd: join(APPS, "analysis-worker"),
      encoding: "utf8",
      env: { ...process.env, MODEL_PROVIDER: "anthropic", MODEL_ID: "", ANTHROPIC_API_KEY: "not-a-key" },
    },
  );
  expect(out.status).toBe(2);
  expect(out.stderr).toContain("[demo - not evidence] refusing to run");
});

it("9. a project that has been analysed can still be seeded again", async () => {
  await newJob();
  await seed();
  expect((await get()).body.analyses).toEqual([]);
});
