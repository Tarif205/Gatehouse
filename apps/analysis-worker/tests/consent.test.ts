/**
 * Slice 3: no code goes to an AI service before a developer has agreed to that service.
 *
 * What these tests prove:
 *   - the API starts nothing without an agreement, and records who agreed, when, to what service
 *     and to which words
 *   - one agreement is enough, until the service or its notice changes, or a different project asks
 *   - the worker checks again for the service it really uses, however the job got there
 *
 * No AI runs here. Model answers are recorded, and the database is the real one.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { AI_SERVICES, type AiProvider, covers, noticeText } from "@packages/shared";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Analysis } from "../../request-handler/src/analyses.js";
import type { AnalysisSetup } from "../../request-handler/src/analysis-jobs.js";
import { makeSql } from "../../request-handler/src/db.js";
import { createAccessApi } from "../../request-handler/src/server.js";
import { noSignIn, signedInFetch } from "../../request-handler/tests/signed-in.js";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { connect } from "../src/db.js";
import { announce, workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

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
beforeEach(async () => {
  await sql`delete from worker`;
  await sql`delete from job where status = 'submitted'`; // the queue is shared by all projects
  await seed(); // makes the project anew, so nobody has agreed to anything
});
afterAll(async () => {
  await seed();
  await sql`delete from worker`;
  await new Promise((r) => api.close(r));
  await apiSql.end();
  await sql.end();
});

const url = () => `http://127.0.0.1:${(api.address() as AddressInfo).port}/projects/helpdesk/analyses`;
async function start(agreedNotice?: string, requestedBy = "sara") {
  const res = await fetch(url(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestedBy, agreedNotice }),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error };
}
const read = async () => (await (await fetch(url())).json()) as { analyses: Analysis[] } & AnalysisSetup;
const consents = () => sql`select project_slug, provider, notice, agreed_by from ai_consent order by id`;
/** The worker that is running now, in place of any other. */
async function workerWith(provider: AiProvider) {
  await sql`delete from worker`;
  const leave = await announce(sql, "w", { provider, modelId: "m", grade: "smoke-test-only" });
  await leave(); // stops its timer; the row is put back for this test
  await sql`insert into worker (id, provider, model_id, model_grade) values ('w', ${provider}, 'm', 'demo')`;
}
/** Runs the waiting job on a worker of this service, and counts what was sent. */
async function work(provider: AiProvider | undefined) {
  const { model, prompts } = recordedModel([{ object: RECORDED["GET /tickets"] }]);
  const done = await workOnce(sql, "w", {
    repoPath: join(import.meta.dirname, "..", "..", ".."),
    model,
    provider,
    limits: { maxSeconds: 60, maxCostUsd: 2 },
  });
  return { sent: prompts.length, out: done?.out };
}
const finishAll = () => sql`update job set status = 'failed' where status in ('submitted', 'running')`;

it("1. without an agreement nothing starts, and the website is given the notice to show", async () => {
  await workerWith("groq");
  expect(await read()).toMatchObject({ service: AI_SERVICES.groq, agreed: null });
  expect(await start()).toEqual({
    status: 409,
    error: "somebody has to agree first that code may be sent to Groq",
  });
  expect((await read()).analyses).toEqual([]);
  expect(await consents()).toEqual([]);
});

it("2. an agreement is recorded with who, when, the service and the exact words, and asked for once", async () => {
  await workerWith("groq");
  expect((await start(noticeText("groq"))).status).toBe(202);
  expect(await consents()).toEqual([
    { project_slug: "helpdesk", provider: "groq", notice: noticeText("groq"), agreed_by: "sara" },
  ]);
  const { agreed } = await read();
  expect(agreed).toMatchObject({ service: "Groq", by: "sara" });
  const [{ age }] = (await sql`
    select abs(extract(epoch from now() - agreed_at))::float as age from ai_consent`) as [{ age: number }];
  expect(age).toBeLessThan(60);

  await finishAll();
  expect((await start(undefined, "tom")).status).toBe(202);
  expect(await consents()).toHaveLength(1); // Tom started one; Sara's agreement still holds
});

it("3. another service asks again, also when going back to the first", async () => {
  await agree(sql, "groq");
  await workerWith("anthropic");
  expect(await read()).toMatchObject({ service: { name: "Anthropic" }, agreed: null });
  expect((await start()).error).toContain("sent to Anthropic");
  // The page was open since before the change, so what was ticked was about Groq.
  expect((await start(noticeText("groq"))).error).toContain("read the notice about Anthropic again");
  expect(await consents()).toHaveLength(1);
  expect((await start(noticeText("anthropic"))).status).toBe(202);

  await finishAll();
  await workerWith("groq");
  expect((await start()).status).toBe(409);
});

it("4. a notice that says something else now asks again", async () => {
  await agree(sql, "groq");
  await sql`update ai_consent set notice = 'We send almost nothing.'`;
  await workerWith("groq");
  expect((await read()).agreed).toBeNull();
  expect((await start()).status).toBe(409);
});

it("5. an agreement for one project says nothing about another", async () => {
  await sql`insert into project ${sql({ slug: "consent-other", name: "x", api_base_url: "http://x", app_key_secret_name: "x" })}`;
  try {
    await agree(sql, "groq", "consent-other");
    await workerWith("groq");
    expect((await start()).status).toBe(409);
  } finally {
    await sql`delete from project where slug = 'consent-other'`;
  }
});

it("6. a request that is refused for another reason records no agreement", async () => {
  await workerWith("groq");
  await sql`update project set source_ref = null where slug = 'helpdesk'`;
  expect((await start(noticeText("groq"))).status).toBe(409);
  expect(await consents()).toEqual([]);
});

it("7. with no worker, or one that does not say its service, there is nothing to agree to", async () => {
  expect((await start(noticeText("groq"))).error).toContain("not known which AI service");
  await sql`insert into worker (id, model_id, model_grade) values ('old', 'm', 'demo')`;
  expect(await read()).toMatchObject({ service: null, agreed: null });
  expect((await start(noticeText("groq"))).error).toContain("not known which AI service");
  expect(await consents()).toEqual([]);
});

it("8. the worker sends nothing to a service that was not agreed to, however the job got there", async () => {
  const wait =
    () => sql`insert into job (id, number, project_slug, source_kind, source_ref, source_subpath, policies,
      status, requested_by)
    select gen_random_uuid(), coalesce(max(number), 0) + 1, 'helpdesk', 'local-git', 'HEAD', 'fixtures/helpdesk',
      '{}'::jsonb, 'submitted', 'x' from job where project_slug = 'helpdesk'`;
  await wait(); // nobody agreed at all
  expect(await work("groq")).toMatchObject({ sent: 0, out: { ok: false } });
  await agree(sql, "ollama");
  await wait(); // agreed to another service, as when it changes while a job is waiting
  expect(await work("groq")).toMatchObject({ sent: 0, out: { ok: false } });
  await agree(sql, "groq");
  await wait(); // a program that forgets to say which service it uses
  expect(await work(undefined)).toMatchObject({ sent: 0, out: { ok: false } });

  const [last] = (await read()).analyses;
  expect(last?.status).toBe("failed");
  expect((await read()).analyses[1]?.failureReason).toContain("may be sent to Groq, so nothing was sent");

  await wait();
  expect((await work("groq")).sent).toBeGreaterThan(0);
});

it("9. an agreement has to name the service and carry its words, both", () => {
  expect(covers({ provider: "groq", notice: noticeText("groq") }, "groq", null)).toBe(true);
  expect(covers({ provider: "ollama", notice: noticeText("groq") }, "groq", null)).toBe(false);
  expect(covers({ provider: "groq", notice: noticeText("ollama") }, "groq", null)).toBe(false);
  expect(covers(undefined, "groq", null)).toBe(false);
});
