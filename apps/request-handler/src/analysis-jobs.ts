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

export const startAnalysisSchema = z.strictObject({
  requestedBy: z.string().trim().min(1).max(100),
  /** The notice that was on the screen when the box was ticked, word for word. */
  agreedNotice: z.string().max(5000).optional(),
});

/** The service the worker that is alive now sends code to. Undefined when none is, or it does not say. */
async function currentProvider(sql: Sql | TransactionSql): Promise<AiProvider | undefined> {
  const [worker] = await sql`
    select provider from worker where seen_at > now() - interval '30 seconds' order by seen_at desc limit 1`;
  return isAiProvider(worker?.provider) ? worker.provider : undefined;
}

type Agreement = { provider: AiProvider; by: string; at: string };
/**
 * The project's newest agreement, if it still holds: for the service in use now and for what its
 * notice says today. With no worker the service in use is not known, and the worker checks later.
 */
async function agreement(
  sql: Sql | TransactionSql,
  projectSlug: string,
  current: AiProvider | undefined,
): Promise<Agreement | undefined> {
  const [row] = await sql`
    select provider, notice, agreed_by, agreed_at from ai_consent where project_slug = ${projectSlug}
    order by id desc limit 1`;
  if (!row || !isAiProvider(row.provider) || !covers(row, current ?? row.provider)) return undefined;
  return { provider: row.provider, by: row.agreed_by, at: row.agreed_at.toISOString() };
}

export async function startAnalysis(
  sql: Sql,
  projectSlug: string,
  requestedBy: string,
  agreedNotice?: string,
): Promise<{ ok: true; number: number } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    // Locked, so two clicks cannot both find that nothing is running.
    const [project] = await tx`
      select source_ref, source_subpath, source_policy from project where slug = ${projectSlug} for update`;
    if (!project) return { ok: false as const, reason: "no such app" };
    if (!project.source_ref) {
      return { ok: false as const, reason: "this app has no code connected, so there is nothing to analyze" };
    }
    const [open] = await tx`
      select number from job where project_slug = ${projectSlug} and status in ('submitted', 'running') limit 1`;
    if (open) return { ok: false as const, reason: `analysis ${open.number} has not finished yet` };

    const provider = await currentProvider(tx);
    if (!(await agreement(tx, projectSlug, provider))) {
      if (!provider) {
        return {
          ok: false as const,
          reason: "no analysis worker is running, so it is not known which AI service would read the code",
        };
      }
      const { name } = AI_SERVICES[provider];
      if (agreedNotice === undefined) {
        return { ok: false as const, reason: `somebody has to agree first that code may be sent to ${name}` };
      }
      // The service or its notice changed while the page was open. That is not what they agreed to.
      if (agreedNotice !== noticeText(provider)) {
        return {
          ok: false as const,
          reason: `what you agreed to has changed; read the notice about ${name} again`,
        };
      }
      await tx`
        insert into ai_consent (project_slug, provider, notice, agreed_by)
        values (${projectSlug}, ${provider}, ${agreedNotice}, ${requestedBy})`;
    }

    const [row] = await tx`
      insert into job (id, number, project_slug, source_kind, source_ref, source_subpath, policies, status,
        requested_by)
      select ${randomUUID()}, coalesce(max(number), 0) + 1, ${projectSlug}, 'local-git', ${project.source_ref},
        ${project.source_subpath}, ${tx.json({ summary: project.source_policy ?? "" })}, 'submitted', ${requestedBy}
      from job where project_slug = ${projectSlug} returning number`;
    return { ok: true as const, number: Number(row?.number) };
  });
}

export type AnalysisSetup = {
  /** What an analysis would read. Null when no code is connected. */
  source: { ref: string; subpath: string | null } | null;
  /** A worker heard from in the last half minute, or null when a job would only wait. */
  worker: { modelId: string; modelGrade: string } | null;
  /** Where that worker sends the code, and what the developer is told about it. */
  service: AiService | null;
  /** Who agreed to it. Null when somebody still has to. */
  agreed: { service: string; by: string; at: string } | null;
};

export async function analysisSetup(sql: Sql, projectSlug: string): Promise<AnalysisSetup> {
  const [project] = await sql`select source_ref, source_subpath from project where slug = ${projectSlug}`;
  const [worker] = await sql`
    select model_id, model_grade from worker where seen_at > now() - interval '30 seconds'
    order by seen_at desc limit 1`;
  const provider = await currentProvider(sql);
  const agreed = await agreement(sql, projectSlug, provider);
  return {
    source: project?.source_ref ? { ref: project.source_ref, subpath: project.source_subpath } : null,
    worker: worker ? { modelId: worker.model_id, modelGrade: worker.model_grade } : null,
    service: provider ? AI_SERVICES[provider] : null,
    agreed: agreed ? { service: AI_SERVICES[agreed.provider].name, by: agreed.by, at: agreed.at } : null,
  };
}
