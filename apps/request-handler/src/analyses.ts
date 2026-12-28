/**
 * What an analysis found, for the developer to read. Reading only: approving is another step.
 *
 * Where the code is cited, only file names, line numbers and the agent's own words are here.
 * The developer's source is never stored (blueprint section 11), so there is none to show.
 */
import type { Sql } from "./db.js";

export type Finding = { level: "blocking" | "warning"; message: string; file: string; line: number };
export type Proposal = {
  id: string;
  apiMethod: string;
  apiPath: string;
  toolName: string | null;
  description: string | null;
  effect: string | null;
  inputSchema: unknown;
  evidence: { file: string; line: number; supports: string }[];
  /** "true", "false", or "unknown" when the evidence did not settle it. */
  needsConfirmation: string | null;
  safeToRepeat: string | null;
  outcome: "accepted" | "rejected" | "dismissed" | "undrafted";
  reasonDismissed: string | null;
  problems: { kind: string; message: string }[];
  attempts: number;
  askedAgain: boolean;
  detail: string | null;
  findings: Finding[];
};
export type Analysis = {
  id: string;
  number: number;
  status: string;
  progress: { step?: string; candidate?: string; done?: number; of?: number } | null;
  failureReason: string | null;
  commitSha: string | null;
  sourceSubpath: string | null;
  /** Null when it was not recorded. A reader must treat that as not evidence. */
  modelId: string | null;
  modelGrade: "evidence" | "demo" | null;
  requestedBy: string;
  createdAt: string;
  finishedAt: string | null;
  proposals: Proposal[];
};

/** The latest analyses of one project, newest first. Undefined when there is no such project. */
export async function listAnalyses(
  sql: Sql,
  projectSlug: string,
  opts: { number?: number } = {},
): Promise<Analysis[] | undefined> {
  const [project] = await sql`select 1 from project where slug = ${projectSlug}`;
  if (!project) return undefined;
  const jobs = await sql`
    select id, number, status, progress, failure_reason, commit_sha, source_subpath, model_id,
      model_grade, requested_by, created_at, finished_at
    from job where project_slug = ${projectSlug}
      ${opts.number === undefined ? sql`` : sql`and number = ${opts.number}`}
    order by number desc limit 20`;
  const ids = jobs.map((j) => j.id as string);
  const proposals = await sql`
    select * from proposal where job_id in ${sql(ids.length > 0 ? ids : [""])}
    order by api_path, api_method`;
  const findings = await sql`
    select f.* from finding f join proposal p on p.id = f.proposal_id
    where p.job_id in ${sql(ids.length > 0 ? ids : [""])}
    order by f.level, f.file, f.line`; // "blocking" sorts before "warning"

  return jobs.map((j) => ({
    id: j.id,
    number: j.number,
    status: j.status,
    progress: j.progress,
    failureReason: j.failure_reason,
    commitSha: j.commit_sha,
    sourceSubpath: j.source_subpath,
    modelId: j.model_id,
    modelGrade: j.model_grade,
    requestedBy: j.requested_by,
    createdAt: j.created_at.toISOString(),
    finishedAt: j.finished_at?.toISOString() ?? null,
    proposals: proposals
      .filter((p) => p.job_id === j.id)
      .map((p) => ({
        id: p.id,
        apiMethod: p.api_method,
        apiPath: p.api_path,
        toolName: p.tool_name,
        description: p.description,
        effect: p.effect,
        inputSchema: p.input_schema,
        evidence: p.evidence,
        needsConfirmation: p.needs_confirmation,
        safeToRepeat: p.safe_to_repeat,
        outcome: p.outcome,
        reasonDismissed: p.reason_not_a_customer_action,
        problems: p.problems,
        attempts: p.attempts,
        askedAgain: p.asked_again,
        detail: p.detail,
        findings: findings
          .filter((f) => f.proposal_id === p.id)
          .map((f) => ({ level: f.level, message: f.message, file: f.file, line: f.line })),
      })),
  }));
}
