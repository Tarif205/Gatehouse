/**
 * Starting an analysis. This only writes a job down; the worker finds it and does the work.
 *
 * What is read is the project's own setting. The request says who asked and which notice they agreed
 * to, and nothing else, so nobody can point the worker at another folder from a browser.
 */
import { randomUUID } from "node:crypto";
import {
  AI_SERVICES,
  type AiProvider,
  type AiService,
  covers,
  isAiProvider,
  noticeText,
} from "@packages/shared";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import type { Sql } from "./db.js";
import { type CodeSource, sourceOf } from "./projects.js";

export const startAnalysisSchema = z.strictObject({
  requestedBy: z.string().trim().min(1).max(100),
  /** The notice that was on the screen when the box was ticked, word for word. */
  agreedNotice: z.string().max(5000).optional(),
  /** The number of the repository that was on the screen with it. None for code on this computer. */
  agreedRepository: z.string().max(20).nullish(),
});
type Agreed = Omit<z.infer<typeof startAnalysisSchema>, "requestedBy">;

/** The service the worker that is alive now sends code to. Undefined when none is, or it does not say. */
async function currentProvider(sql: Sql | TransactionSql): Promise<AiProvider | undefined> {
  const [worker] = await sql`
    select provider from worker where seen_at > now() - interval '30 seconds' order by seen_at desc limit 1`;
  return isAiProvider(worker?.provider) ? worker.provider : undefined;
}

type Agreement = { provider: AiProvider; by: string; at: string };
/**
 * The project's newest agreement, if it still holds: for the service in use now, for what its notice
 * says today, and for this repository. With no worker the service in use is not known, and the worker checks later.
 */
async function agreement(
  sql: Sql | TransactionSql,
  projectSlug: string,
  current: AiProvider | undefined,
  repositoryId: string | null,
): Promise<Agreement | undefined> {
  const [row] = await sql`
    select provider, notice, source_repo_id as "repositoryId", agreed_by, agreed_at from ai_consent where project_slug = ${projectSlug}
    order by id desc limit 1`;
  if (!row || !isAiProvider(row.provider)) return undefined;
  if (!covers(row, current ?? row.provider, repositoryId)) return undefined;
  return { provider: row.provider, by: row.agreed_by, at: row.agreed_at.toISOString() };
}

/** Records an agreement given just now, if one is needed. The reason to refuse, or undefined. */
async function whyNotAgreed(
  tx: TransactionSql,
  projectSlug: string,
  by: string,
  repositoryId: string | null,
  agreed: Agreed,
): Promise<string | undefined> {
  const provider = await currentProvider(tx);
  if (await agreement(tx, projectSlug, provider, repositoryId)) return undefined;
  if (!provider) {
    return "no analysis worker is running, so it is not known which AI service would read the code";
  }
  const { name } = AI_SERVICES[provider];
  const { agreedNotice } = agreed;
  if (agreedNotice === undefined) return `somebody has to agree first that code may be sent to ${name}`;
  // The service or its notice changed while the page was open. That is not what they agreed to.
  if (agreedNotice !== noticeText(provider)) {
    return `what you agreed to has changed; read the notice about ${name} again`;
  }
  // Another repository was connected while the page was open.
  if ((agreed.agreedRepository ?? null) !== repositoryId) {
    return "another repository is connected now; read again which code would be sent";
  }
  await tx`
    insert into ai_consent (project_slug, provider, notice, agreed_by, source_repo_id)
    values (${projectSlug}, ${provider}, ${agreedNotice}, ${by}, ${repositoryId})`;
  return undefined;
}

/**
 * Asks again for the tools an incomplete analysis is missing. The same analysis goes back to the
 * worker, which reads the same version of the code and leaves alone what is there already.
 */
export async function retryAnalysis(
  sql: Sql,
  projectSlug: string,
  number: number,
  requestedBy: string,
  agreed: Agreed = {},
): Promise<{ ok: true; number: number } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    const [project] = await tx`select source_repo_id from project where slug = ${projectSlug} for update`;
    if (!project) return { ok: false as const, reason: "no such app" };
    const [job] = await tx`
      select id, status, source_repo_id from job where project_slug = ${projectSlug} and number = ${number}`;
    if (!job) return { ok: false as const, reason: "no such analysis for this app" };
    if (job.status !== "incomplete") {
      return {
        ok: false as const,
        reason: `analysis ${number} is not missing any tools that can be retried`,
      };
    }
    const [open] = await tx`
      select number from job where project_slug = ${projectSlug} and status in ('submitted', 'running') limit 1`;
    if (open) return { ok: false as const, reason: `analysis ${open.number} has not finished yet` };
    // The same analysis reads the same code, and that is not the code of this project any more.
    if (job.source_repo_id !== project.source_repo_id) {
      return {
        ok: false as const,
        reason: `analysis ${number} read other code than is connected now; analyze again`,
      };
    }
    // Nothing may be added to a version customers can use, or used to.
    const [published] = await tx`
      select v.number from proposal p join capability_record r on r.id = p.capability_record_id
        join version v on v.id = r.version_id
      where p.job_id = ${job.id} and v.status <> 'draft' limit 1`;
    if (published) {
      return {
        ok: false as const,
        reason: `version ${published.number} from this analysis has been published, so nothing can be added to it; analyze again`,
      };
    }
    const refused = await whyNotAgreed(tx, projectSlug, requestedBy, project.source_repo_id, agreed);
    if (refused) return { ok: false as const, reason: refused };
    await tx`
      update job set status = 'submitted', retried_by = ${requestedBy}, failure_reason = null, progress = null,
        finished_at = null, claimed_by = null, claimed_at = null
      where id = ${job.id}`;
    return { ok: true as const, number };
  });
}

export async function startAnalysis(
  sql: Sql,
  projectSlug: string,
  requestedBy: string,
  agreed: Agreed = {},
): Promise<{ ok: true; number: number } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    // Locked, so two clicks cannot both find that nothing is running.
    const [project] = await tx`
      select source_kind, source_repo, source_repo_id, source_ref, source_subpath, source_policy from project where slug = ${projectSlug} for update`;
    if (!project) return { ok: false as const, reason: "no such app" };
    if (!project.source_ref) {
      return { ok: false as const, reason: "this app has no code connected, so there is nothing to analyze" };
    }
    const [open] = await tx`
      select number from job where project_slug = ${projectSlug} and status in ('submitted', 'running') limit 1`;
    if (open) return { ok: false as const, reason: `analysis ${open.number} has not finished yet` };

    const refused = await whyNotAgreed(tx, projectSlug, requestedBy, project.source_repo_id, agreed);
    if (refused) return { ok: false as const, reason: refused };

    const [row] = await tx`
      insert into job (id, number, project_slug, source_kind, source_repo, source_repo_id, source_ref,
        source_subpath, policies, status, requested_by)
      select ${randomUUID()}, coalesce(max(number), 0) + 1, ${projectSlug}, ${project.source_kind},
        ${project.source_repo}, ${project.source_repo_id}, ${project.source_ref}, ${project.source_subpath}, ${tx.json({ summary: project.source_policy ?? "" })}, 'submitted', ${requestedBy}
      from job where project_slug = ${projectSlug} returning number`;
    return { ok: true as const, number: Number(row?.number) };
  });
}

export type AnalysisSetup = {
  /** What an analysis would read. Null when no code is connected. */
  source: CodeSource | null;
  /** A worker heard from in the last half minute, or null when a job would only wait. */
  worker: { modelId: string; modelGrade: string } | null;
  /** Where that worker sends the code, and what the developer is told about it. */
  service: AiService | null;
  /** Who agreed to it. Null when somebody still has to. */
  agreed: { service: string; by: string; at: string } | null;
};

export async function analysisSetup(sql: Sql, projectSlug: string): Promise<AnalysisSetup> {
  const [project] = await sql`
    select source_repo, source_repo_id, source_ref, source_subpath from project where slug = ${projectSlug}`;
  const [worker] = await sql`
    select model_id, model_grade from worker where seen_at > now() - interval '30 seconds'
    order by seen_at desc limit 1`;
  const provider = await currentProvider(sql);
  const agreed = await agreement(sql, projectSlug, provider, project?.source_repo_id ?? null);
  return {
    source: sourceOf(project),
    worker: worker ? { modelId: worker.model_id, modelGrade: worker.model_grade } : null,
    service: provider ? AI_SERVICES[provider] : null,
    agreed: agreed ? { service: AI_SERVICES[agreed.provider].name, by: agreed.by, at: agreed.at } : null,
  };
}
