/**
 * Slice 7c: the validator, the bounded retry, and the proposal writer.
 *
 * What these tests prove:
 *   - a draft whose citations lead nowhere is rejected, which is the exact failure the first
 *     local demo run produced on every candidate
 *   - the caller's identity can never be an input, however it is spelled or nested
 *   - a rejected draft goes back to the agent with the problems named, a bounded number of
 *     times, and the correction is OUR text, outside the untrusted-repository boundary
 *   - what the job leaves behind: a draft version nobody can call, a proposal per candidate
 *     including the ones that failed, and not one access grant
 *
 * No AI runs here. Model answers are recorded, and the database is the real one.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EvidenceFile } from "../src/analyse.js";
import { runOneJob } from "../src/analyse.js";
import { connect } from "../src/db.js";
import type { DraftRecord } from "../src/draft-schema.js";
import { LimitWatch } from "../src/job-runner.js";
import { writeProposals } from "../src/proposal.js";
import { draftAndValidate, MAX_ATTEMPTS } from "../src/review.js";
import { validateDraft } from "../src/validator.js";
import type { Candidate } from "../src/work-list.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

const REPO = process
  .cwd()
  .replace(/\\/g, "/")
  .replace(/\/apps\/analysis-worker$/, "");

let sql: ReturnType<typeof connect>;
/** Draft versions these tests create. Deleted afterwards: a test that silently grows the
 *  database makes the next run's counts mean something different. */
const createdVersions: string[] = [];

const SOURCE = "src/server.ts";
/** 300 lines with one route in it, on lines 229 to 232: the only ones the agent is shown. */
const ROUTE = [
  'if (path === "/tickets/{id}" && method === "GET") {',
  "  const found = tickets.find((t) => t.id === id);",
  "  send(found);",
  "}",
];
const text = Array.from({ length: 300 }, (_, i) => ROUTE[i - 228] ?? `step(${i + 1});`).join("\n");

const files: EvidenceFile[] = [
  { path: SOURCE, bytes: text.length, text, scan: "clean", untrusted: true },
  { path: "src/other.ts", bytes: 40, text: "a\nb\nc", scan: "clean", untrusted: true },
  { path: "src/vendor.min.js", bytes: 900_000, scan: "excluded", reason: "binary", untrusted: true },
];

const candidate: Candidate = {
  method: "GET",
  path: "/tickets/{id}",
  foundIn: "code",
  notInOpenApi: true,
  evidence: { file: SOURCE, line: 229, rawPath: "/^\\/tickets\\/(\\d+)$/" },
};

/** A draft that should pass everything, as the baseline each case deviates from. */
function soundDraft(over: Partial<DraftRecord> = {}) {
  const base = RECORDED["GET /tickets/{id}"] as DraftRecord;
  return {
    ...base,
    evidence: [{ file: SOURCE, line: 229, supports: "the route is matched here" }],
    findings: [
      {
        level: "blocking" as const,
        message: "No ownership check: any customer can read any ticket.",
        file: SOURCE,
        line: 231,
      },
    ],
    inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    ...over,
    operation: { method: "GET", path: "/tickets/{id}" },
  };
}

const check = (over: Partial<DraftRecord> = {}) =>
  validateDraft({ draft: soundDraft(over), candidate, files });

beforeAll(async () => {
  sql = connect();
  await agree(sql);
});

afterAll(async () => {
  await sql`delete from ai_consent where agreed_by = 'test'`;
  if (createdVersions.length > 0) {
    await sql`DELETE FROM capability_record WHERE version_id IN ${sql(createdVersions)}`;
    await sql`DELETE FROM version WHERE id IN ${sql(createdVersions)}`;
  }
  await sql`DELETE FROM "job" WHERE project_slug = 'helpdesk' AND requested_by = 'slice7c'`;
  await sql.end();
});

describe("slice 7c - the validator", () => {
  it("1. OURS: a sound draft passes", () => {
    expect(check()).toEqual({ ok: true });
  });

  it("2. OURS: a fabricated file path is rejected - the demo's actual failure", () => {
    // The first local demo cited /fixture/helpdesk.ts, app.js and path/to/file.js. Every one
    // of those drafts satisfied the schema. None of the paths existed.
    for (const file of ["/fixture/helpdesk.ts", "app.js", "path/to/file.js", "src/Server.ts"]) {
      const out = check({ evidence: [{ file, line: 10, supports: "here" }] });
      expect(out.ok, file).toBe(false);
      if (out.ok) continue;
      expect(out.problems.map((p) => p.kind)).toContain("link-missing-file");
    }
  });

  it("3. OURS: a line past the end of the file is rejected", () => {
    const out = check({ evidence: [{ file: SOURCE, line: 301, supports: "here" }] });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems[0]?.kind).toBe("link-past-end-of-file");
    // The agent is told the real length, so the retry has something to work with.
    expect(out.problems[0]?.message).toContain("300 lines");
  });

  it("4. OURS: a citation into a file we could not read is rejected, not trusted", () => {
    // An excluded file was never shown to the agent, so a line number in it is invention.
    const out = check({ evidence: [{ file: "src/vendor.min.js", line: 2, supports: "here" }] });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems[0]?.kind).toBe("link-unreadable-file");
    expect(out.problems[0]?.message).toContain("binary");
  });

  it("5. OURS: a finding's citation is checked too, not just the evidence", () => {
    const out = check({
      findings: [{ level: "warning", message: "something", file: "nowhere.ts", line: 3 }],
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems[0]?.message).toContain("finding");
  });

  it("6. OURS: the caller's identity can never be an input, however spelled", () => {
    const names = [
      "customer_id",
      "customerId",
      "user_id",
      "userId",
      "account_id",
      "tenant_id",
      "caller",
      "requester_id",
      "principal",
      "actor",
      "subject",
      "identity",
      "auth_token",
      "api_key",
      "email",
      "on_behalf_of",
      "as_user",
      "run_as",
      "jwt",
      "session_id",
    ];
    for (const name of names) {
      const out = check({ inputSchema: { type: "object", properties: { [name]: { type: "string" } } } });
      expect(out.ok, name).toBe(false);
      if (out.ok) continue;
      expect(
        out.problems.map((p) => p.kind),
        name,
      ).toContain("identity-input");
    }
  });

  it("6a. OURS: identity is caught whatever SHAPE the schema is in", () => {
    // From a review of this slice: the first version read only the keys under `properties`,
    // and nine shapes walked straight through. `inputSchema` is z.record(z.string(), unknown),
    // so a bare `{ customer_id: {...} }` with no wrapper is a VALID draft - and it is the
    // shape a model reaches for most readily. A rule that only holds for the shape its author
    // pictured is not a rule.
    const shapes: [string, Record<string, unknown>][] = [
      ["a bare record with no properties wrapper", { customer_id: { type: "string" } }],
      ["a patternProperties regex naming it", { type: "object", patternProperties: { "^customer_id$": {} } }],
      ["a required list the properties block omits", { type: "object", required: ["customer_id"] }],
      ["a decorated name", { type: "object", properties: { x_customer_id: {} } }],
    ];
    for (const [label, inputSchema] of shapes) {
      const out = check({ inputSchema });
      expect(out.ok, label).toBe(false);
      if (out.ok) continue;
      expect(
        out.problems.map((p) => p.kind),
        label,
      ).toContain("identity-input");
    }
  });

  it("6b. OURS: a nested identity input is found too", () => {
    const out = check({
      inputSchema: {
        type: "object",
        properties: {
          filter: { type: "object", properties: { customer_id: { type: "string" } } },
          items: { type: "array", items: { type: "object", properties: { user_id: { type: "string" } } } },
        },
      },
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems.filter((p) => p.kind === "identity-input")).toHaveLength(2);
  });

  it("6c. OURS: fields that are data, not the caller, are left alone", () => {
    // The false-positive guard. A ticket's assignee is a fact about the ticket; refusing it
    // would make the validator a nuisance that developers learn to work around.
    const out = check({
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          ticket_id: { type: "string" },
          assignee_id: { type: "string" },
          reporter_id: { type: "string" },
          customer_name: { type: "string" },
          author_id: { type: "string" },
          // A cache key, a config key, an idempotency key: too often legitimate to refuse.
          key: { type: "string" },
          title: { type: "string" },
        },
        required: ["id"],
      },
    });
    expect(out).toEqual({ ok: true });
  });

  it("6d. OURS: a tool name already used in this job is a fixable problem", () => {
    // A version may not hold two tools with the same name - the database says so with a unique
    // index. Before this check, a repeated name reached the writer and the insert aborted the
    // whole transaction, discarding every proposal and finding in the job. Found in review.
    const out = validateDraft({
      draft: soundDraft({ toolName: "read_ticket" }),
      candidate,
      files,
      taken: new Set(["read_ticket"]),
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems[0]?.kind).toBe("tool-name-taken");
    // A name nobody has taken is still fine.
    expect(
      validateDraft({
        draft: soundDraft({ toolName: "read_ticket" }),
        candidate,
        files,
        taken: new Set(["something_else"]),
      }),
    ).toEqual({ ok: true });
  });

  it("7. OURS: a draft that cites only an unrelated real file is rejected", () => {
    // Every path exists and every line is in range, so checks 1 and 2 pass. The draft still
    // has nothing to say about the operation it was asked about.
    const out = check({ evidence: [{ file: "src/other.ts", line: 2, supports: "here" }] });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.problems.map((p) => p.kind)).toEqual(["link-not-shown", "no-link-to-source"]);
  });

  it("7b. a real line of the right file is rejected if the agent was never shown it", () => {
    const out = check({ evidence: [{ file: SOURCE, line: 10, supports: "here" }] });
    expect(out.ok || out.problems.map((p) => p.kind)).toEqual(["link-not-shown"]);
    expect(out.ok || out.problems[0]?.message).toContain("you were not shown");
  });
});

describe("slice 7c - sending it back", () => {
  const review = (
    recordings: { object?: unknown; error?: Error }[],
    over?: Partial<{ maxAttempts: number; watch: LimitWatch }>,
  ) => {
    const rec = recordedModel(recordings);
    const seen: { at: number; result: string }[] = [];
    return {
      rec,
      seen,
      run: () =>
        draftAndValidate({
          model: rec.model,
          candidate,
          files,
          policy: "Customers may see only their own tickets.",
          onAttempt: (at, result) => seen.push({ at, result }),
          ...over,
        }),
    };
  };

  const bad = soundDraft({ evidence: [{ file: "invented.ts", line: 9, supports: "here" }] });

  it("8. OURS: a rejected draft goes back, and a corrected answer is accepted", async () => {
    const { rec, seen, run } = review([{ object: bad }, { object: soundDraft() }]);
    const out = await run();
    expect(out.ok).toBe(true);
    expect(out.attempts).toBe(2);
    expect(seen).toEqual([
      { at: 1, result: "rejected" },
      { at: 2, result: "accepted" },
    ]);
    // The second prompt names the problem, in our words.
    expect(rec.prompts[1]?.text).toContain("Your previous answer was rejected");
    expect(rec.prompts[1]?.text).toContain('"invented.ts"');
    expect(rec.prompts[0]?.text).not.toContain("Your previous answer was rejected");
  });

  it("9. OURS: the correction is ours, and sits outside the untrusted file", async () => {
    const { rec, run } = review([{ object: bad }, { object: soundDraft() }]);
    await run();
    const sent = rec.prompts[1]?.text ?? "";
    // Repository text and platform text must never be confusable. The correction carries its
    // own source attribute and begins after the file block closes.
    expect(sent).toContain('<correction source="the platform\'s validator">');
    expect(sent.indexOf("</file>")).toBeLessThan(sent.indexOf("<correction"));
    expect(sent).toContain('content="untrusted-repository-text"');
  });

  it("10. OURS: the loop is bounded - it does not negotiate forever", async () => {
    const { rec, run } = review([{ object: bad }, { object: bad }, { object: bad }, { object: bad }]);
    const out = await run();
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.rejected).toBe(true);
    expect(out.attempts).toBe(MAX_ATTEMPTS);
    // Exactly three paid requests, not four, not until-it-passes.
    expect(rec.calls()).toBe(MAX_ATTEMPTS);
    if (!out.rejected) return;
    expect(out.problems[0]?.kind).toBe("link-missing-file");
  });

  it("10b. OURS: a limit reached mid-loop is reported as a limit, not as a rejection", async () => {
    // Found by mutation: dropping `stoppedByLimit` from the early return still passed, because
    // no test had a rejected draft FOLLOWED by a limit. It matters - the caller stops the whole
    // job on stoppedByLimit, so losing it means the job keeps spending after the budget is gone.
    const watch = new LimitWatch({ maxSeconds: 3600, maxCostUsd: 0.001 });
    const { rec } = review([{ object: bad }, { object: soundDraft() }], { watch });
    const out = await (async () =>
      draftAndValidate({
        model: rec.model,
        candidate,
        files,
        policy: "p",
        watch,
        pricePerMTok: { input: 4, output: 20 },
      }))();
    expect(out.ok).toBe(false);
    if (out.ok) return;
    // The first answer was rejected and the budget then ran out. The limit is what gets
    // reported, so the job above us stops instead of paying for the next candidate.
    expect(out.rejected).toBe(false);
    if (out.rejected) return;
    expect(out.stoppedByLimit).toBe(true);
    expect(rec.calls()).toBe(1);
  });

  it("11. OURS: a spent limit stops the loop instead of retrying into it", async () => {
    const watch = new LimitWatch({ maxSeconds: 0, maxCostUsd: 10 });
    await new Promise((r) => setTimeout(r, 1100));
    const { rec, run } = review([{ object: bad }, { object: soundDraft() }], { watch });
    const out = await run();
    expect(out.ok).toBe(false);
    if (out.ok || out.rejected) return;
    expect(out.stoppedByLimit).toBe(true);
    expect(rec.calls()).toBe(0);
  });
});

describe("slice 7c - what the job leaves behind", () => {
  async function job(): Promise<string> {
    const id = `job_${randomUUID()}`;
    const [{ next }] = (await sql`
      SELECT COALESCE(MAX(number), 0) + 1 AS next FROM "job" WHERE project_slug = 'helpdesk'`) as [
      { next: number },
    ];
    await sql`
      INSERT INTO "job" (id, number, project_slug, source_kind, source_ref, policies, status, requested_by)
      VALUES (${id}, ${next}, 'helpdesk', 'local-git', 'HEAD', ${sql.json({})}, 'running', 'slice7c')`;
    return id;
  }

  it("12. OURS: an accepted draft becomes a DRAFT version nobody can call", async () => {
    const jobId = await job();
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: true, draft: soundDraft(), attempts: 1 } },
    ]);
    createdVersions.push(out.versionId as string);
    expect(out.accepted).toBe(1);
    const [version] =
      await sql`select status, published_at from version where id = ${out.versionId as string}`;
    expect(version?.status).toBe("draft");
    expect(version?.published_at).toBeNull();

    const records = await sql`select * from capability_record where version_id = ${out.versionId as string}`;
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe("proposed");
    // The operation is the worker's, never a field the model filled in.
    expect(records[0]?.api_method).toBe("GET");
    expect(records[0]?.api_path).toBe("/tickets/{id}");
    // Identity is left unset ON PURPOSE: unset fails resolveIdentityMechanism, so the tool
    // refuses every caller until the developer chooses. A guess here would be the worker
    // deciding how a customer is identified.
    expect(records[0]?.identity_mechanism).toEqual({ type: "unset" });

    // And nothing was granted to anybody.
    const grants =
      await sql`select count(*)::int as n from access_setting where version_id = ${out.versionId as string}`;
    expect(grants[0]?.n).toBe(0);
  });

  it('13. OURS: "unknown" is stored as the cautious answer, and kept as unknown', async () => {
    const jobId = await job();
    const draft = soundDraft({ needsConfirmation: "unknown", safeToRepeat: "unknown" });
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: true, draft, attempts: 1 } },
    ]);
    createdVersions.push(out.versionId as string);
    const [record] = await sql`select needs_confirmation, safe_to_repeat from capability_record
      where version_id = ${out.versionId as string}`;
    // Unknown means nobody decided, so the record asks a human and refuses a repeat.
    expect(record?.needs_confirmation).toBe(true);
    expect(record?.safe_to_repeat).toBe(false);

    const [proposal] =
      await sql`select needs_confirmation, safe_to_repeat from proposal where job_id = ${jobId}`;
    // The proposal keeps the word, so review can tell "undetermined" from "decided: yes".
    expect(proposal?.needs_confirmation).toBe("unknown");
    expect(proposal?.safe_to_repeat).toBe("unknown");
  });

  it("14. OURS: a rejected candidate is reported, with no capability record", async () => {
    const jobId = await job();
    const [{ n: before }] = (await sql`select count(*)::int as n from capability_record`) as [{ n: number }];
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      {
        candidate,
        reviewed: {
          ok: false,
          rejected: true,
          draft: soundDraft({ evidence: [{ file: "invented.ts", line: 9, supports: "x" }] }),
          problems: [{ kind: "link-missing-file", message: "cites invented.ts" }],
          attempts: 3,
        },
      },
    ]);
    expect(out.rejected).toBe(1);
    expect(out.versionId).toBeUndefined();
    const [proposal] = await sql`select outcome, problems, attempts from proposal where job_id = ${jobId}`;
    expect(proposal?.outcome).toBe("rejected");
    expect(proposal?.attempts).toBe(3);
    const problems = (proposal?.problems ?? []) as { kind: string }[];
    expect(problems[0]?.kind).toBe("link-missing-file");
    // Counted as a change, not as an absolute: other tests in this file legitimately create
    // records, and an absolute zero here would only pass on a freshly wiped database.
    const [{ n: after }] = (await sql`select count(*)::int as n from capability_record`) as [{ n: number }];
    expect(after).toBe(before);
  });

  it("15. OURS: a candidate that was never drafted is still reported", async () => {
    const jobId = await job();
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: false, rejected: false, reason: "the model refused", attempts: 1 } },
    ]);
    expect(out.undrafted).toBe(1);
    const [proposal] = await sql`select outcome, detail, tool_name from proposal where job_id = ${jobId}`;
    // A gap the developer can see beats a gap nobody mentions.
    expect(proposal?.outcome).toBe("undrafted");
    expect(proposal?.detail).toBe("the model refused");
    expect(proposal?.tool_name).toBeNull();
  });

  it("16. OURS: findings are written against the proposal that reported them", async () => {
    const jobId = await job();
    await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: true, draft: soundDraft(), attempts: 1 } },
    ]);
    const findings = await sql`select f.level, f.message, f.file, f.line from finding f
      join proposal p on p.id = f.proposal_id where p.job_id = ${jobId}`;
    expect(findings).toHaveLength(1);
    expect(findings[0]?.level).toBe("blocking");
    expect(findings[0]?.message).toContain("ownership");
    expect(findings[0]?.file).toBe(SOURCE);
  });

  it("16b. OURS: in a mixed job, only the accepted candidate becomes a tool", async () => {
    // Found by mutation: letting rejected drafts through into capability_record passed every
    // test, because no job in the suite had an accepted AND a rejected candidate at once -
    // with nothing accepted there is no version, so the bad branch was never reached.
    const jobId = await job();
    const other: Candidate = { method: "POST", path: "/tickets", foundIn: "openapi", notInOpenApi: false };
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: true, draft: soundDraft(), attempts: 1 } },
      {
        candidate: other,
        reviewed: {
          ok: false,
          rejected: true,
          draft: soundDraft({
            toolName: "create_ticket",
            evidence: [{ file: "invented.ts", line: 1, supports: "x" }],
          }),
          problems: [{ kind: "link-missing-file", message: "cites invented.ts" }],
          attempts: 3,
        },
      },
    ]);
    createdVersions.push(out.versionId as string);
    expect(out.accepted).toBe(1);
    expect(out.rejected).toBe(1);

    const records = await sql`select tool_name, api_path from capability_record
      where version_id = ${out.versionId as string}`;
    // One record, for the accepted candidate only. A draft that could not back up its own
    // citations does not become something a customer can call.
    expect(records).toHaveLength(1);
    expect(records[0]?.api_path).toBe("/tickets/{id}");
    expect(records.map((r) => r.tool_name)).not.toContain("create_ticket");
  });

  it("16c. OURS: the whole job runs through to proposals, and finishes ready for review", async () => {
    // The pipeline, not the parts: claim-less but otherwise real - fetch, read, draft,
    // validate, write. The model is recorded, so this stays free and offline.
    const jobId = await job();
    const [row] = await sql`select id, number, project_slug, source_kind, source_ref,
      source_subpath, policies, status, requested_by from "job" where id = ${jobId}`;
    const rec = recordedModel(
      // One recording per candidate; the last repeats, which is what the four HelpDesk
      // candidates need. Every answer cites a real file, so none should be rejected.
      Object.values(RECORDED).map((object) => ({ object })),
    );
    const out = await runOneJob(
      sql,
      {
        id: jobId,
        number: Number(row?.number),
        projectSlug: "helpdesk",
        sourceKind: "local-git",
        sourceRef: "HEAD",
        sourceSubpath: "fixtures/helpdesk",
        policies: { summary: "Customers may create tickets and see only their own." },
        status: "running",
        requestedBy: "slice7c",
        commitSha: null,
        progress: null,
        failureReason: null,
      },
      { repoPath: REPO, model: rec.model, provider: "ollama", limits: { maxSeconds: 600, maxCostUsd: 2 } },
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.written?.proposals).toBe(out.read.workList.candidates.length);
    if (out.written?.versionId) createdVersions.push(out.written.versionId);

    // The job is finished, and finished as something a human must now look at.
    const [finished] = await sql`select status, finished_at from "job" where id = ${jobId}`;
    expect(finished?.status).toBe("ready_for_review");
    expect(finished?.finished_at).not.toBeNull();

    // And the version it left behind is a draft that no customer has been granted.
    if (out.written?.versionId) {
      const [v] = await sql`select status from version where id = ${out.written.versionId}`;
      expect(v?.status).toBe("draft");
      const [g] =
        await sql`select count(*)::int as n from access_setting where version_id = ${out.written.versionId}`;
      expect(g?.n).toBe(0);
    }
  });

  it("16d. OURS: a budget spent mid-job still reports every candidate it never reached", async () => {
    const jobId = await job();
    const [row] = await sql`select number from "job" where id = ${jobId}`;
    const rec = recordedModel(Object.values(RECORDED).map((object) => ({ object })));
    const out = await runOneJob(
      sql,
      {
        id: jobId,
        number: Number(row?.number),
        projectSlug: "helpdesk",
        sourceKind: "local-git",
        sourceRef: "HEAD",
        sourceSubpath: "fixtures/helpdesk",
        policies: { summary: "x" },
        status: "running",
        requestedBy: "slice7c",
        commitSha: null,
        progress: null,
        failureReason: null,
      },
      // Enough budget to start, not enough to finish: one recorded answer costs $0.056 at
      // these prices, so the first candidate exhausts it and the rest cannot be drafted.
      // (An already-spent budget is a different case: the job fails before reading, in 7a.)
      {
        repoPath: REPO,
        model: rec.model,
        provider: "ollama",
        limits: { maxSeconds: 600, maxCostUsd: 0.01 },
        pricePerMTok: { input: 4, output: 20 },
      },
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    if (out.written?.versionId) createdVersions.push(out.written.versionId);
    const candidates = out.read.workList.candidates.length;

    // Every candidate is accounted for, including the ones the budget never reached.
    expect(out.written?.proposals).toBe(candidates);
    expect(out.written?.undrafted).toBeGreaterThan(0);
    // And we stopped paying: fewer model calls than candidates.
    expect(rec.calls()).toBeLessThan(candidates);

    const undrafted = await sql`select detail from proposal
      where job_id = ${jobId} and outcome = 'undrafted'`;
    expect(undrafted.length).toBe(out.written?.undrafted);
    // The row says why, so the developer is not left guessing at a silent gap.
    expect(undrafted[0]?.detail).toMatch(/limit/i);
  });

  it("16g. OURS: the job carries taken names from one candidate to the next", async () => {
    // Found by mutation during review: deleting the line that records an accepted tool name
    // left every test green, because the writer's safety net demotes a duplicate too - so the
    // proposals looked identical either way. What differs is whether the AGENT was ever told:
    // wired, it is rejected by the validator and given its three chances to rename; unwired,
    // it is accepted and silently demoted afterwards, having never been asked.
    const jobId = await job();
    const [row] = await sql`select number from "job" where id = ${jobId}`;
    // One recording, repeated: every candidate answers with the same tool name, each citing
    // the file it is actually shown (all four HelpDesk candidates are shown src/server.ts).
    const rec = recordedModel([
      {
        object: {
          ...(RECORDED["GET /tickets/{id}"] as DraftRecord),
          toolName: "same_name",
          // Line 128 reads the customer, which runs before every route.
          evidence: [{ file: "src/server.ts", line: 128, supports: "the caller is read here" }],
          findings: [],
        },
      },
    ]);
    const out = await runOneJob(
      sql,
      {
        id: jobId,
        number: Number(row?.number),
        projectSlug: "helpdesk",
        sourceKind: "local-git",
        sourceRef: "HEAD",
        sourceSubpath: "fixtures/helpdesk",
        policies: { summary: "x" },
        status: "running",
        requestedBy: "slice7c",
        commitSha: null,
        progress: null,
        failureReason: null,
      },
      { repoPath: REPO, model: rec.model, provider: "ollama", limits: { maxSeconds: 600, maxCostUsd: 5 } },
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    if (out.written?.versionId) createdVersions.push(out.written.versionId);

    expect(out.written?.accepted).toBe(1);
    const rejected = await sql`select attempts, problems from proposal
      where job_id = ${jobId} and outcome = 'rejected'`;
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) {
      // Three attempts, not one: the agent was told the name was taken and had its chances.
      expect(r.attempts).toBe(MAX_ATTEMPTS);
      expect((r.problems as { kind: string }[])[0]?.kind).toBe("tool-name-taken");
    }
  });

  it("16e. OURS: a repeated tool name costs one proposal, not the whole job", async () => {
    // The writer's safety net. The validator normally prevents this; if one slips through,
    // demoting the duplicate must not take the other candidates' analysis with it.
    const jobId = await job();
    const other = (p: string): Candidate => ({ method: "GET", path: p, foundIn: "code", notInOpenApi: true });
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      {
        candidate: other("/a"),
        reviewed: { ok: true, draft: soundDraft({ toolName: "same_name" }), attempts: 1 },
      },
      {
        candidate: other("/b"),
        reviewed: { ok: true, draft: soundDraft({ toolName: "same_name" }), attempts: 1 },
      },
      {
        candidate: other("/c"),
        reviewed: { ok: true, draft: soundDraft({ toolName: "other_name" }), attempts: 1 },
      },
    ]);
    if (out.versionId) createdVersions.push(out.versionId);

    // Every candidate still reported, and every finding still kept.
    expect(out.proposals).toBe(3);
    expect(out.accepted).toBe(2);
    expect(out.rejected).toBe(1);
    expect(out.findings).toBe(3);

    const rows = await sql`select api_path, outcome from proposal where job_id = ${jobId} order by api_path`;
    expect(rows.map((r) => r.outcome)).toEqual(["accepted", "rejected", "accepted"]);
    // One record per name, so the unique index is never tested in anger.
    const records =
      await sql`select tool_name from capability_record where version_id = ${out.versionId as string}`;
    expect(records.map((r) => r.tool_name).sort()).toEqual(["other_name", "same_name"]);
  });

  it("16f. OURS: in a mixed job, a dismissed candidate still becomes no tool", async () => {
    // Found by mutation during review: dropping the notACustomerAction guard left all tests
    // green, because test 17 has ONLY a dismissed candidate - no accepted draft means no
    // version, so the branch that would create the record was never reached. The same blind
    // spot had already been fixed for rejected drafts and not carried across.
    const jobId = await job();
    const health: Candidate = { method: "GET", path: "/healthz", foundIn: "code", notInOpenApi: true };
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      { candidate, reviewed: { ok: true, draft: soundDraft(), attempts: 1 } },
      {
        candidate: health,
        reviewed: {
          ok: true,
          draft: soundDraft({
            toolName: "health_check",
            notACustomerAction: true,
            reasonNotACustomerAction: "a health check",
          }),
          attempts: 1,
        },
      },
    ]);
    createdVersions.push(out.versionId as string);
    expect(out.accepted).toBe(1);
    expect(out.dismissed).toBe(1);
    const records =
      await sql`select tool_name from capability_record where version_id = ${out.versionId as string}`;
    expect(records).toHaveLength(1);
    expect(records.map((r) => r.tool_name)).not.toContain("health_check");
  });

  it("17. OURS: a dismissed candidate writes no tool and no version", async () => {
    const jobId = await job();
    const out = await writeProposals(sql, { jobId, projectSlug: "helpdesk" }, [
      {
        candidate,
        reviewed: {
          ok: true,
          draft: soundDraft({ notACustomerAction: true, reasonNotACustomerAction: "a health check" }),
          attempts: 1,
        },
      },
    ]);
    expect(out.dismissed).toBe(1);
    expect(out.accepted).toBe(0);
    expect(out.versionId).toBeUndefined();
    const [proposal] =
      await sql`select outcome, reason_not_a_customer_action from proposal where job_id = ${jobId}`;
    // Still recorded: the developer can see what was considered and dismissed.
    expect(proposal?.outcome).toBe("dismissed");
    expect(proposal?.reason_not_a_customer_action).toBe("a health check");
  });
});
