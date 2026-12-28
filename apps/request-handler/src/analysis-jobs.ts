/**
 * Starting an analysis. This only writes a job down; the worker finds it and does the work.
 *
 * What is read is the project's own setting. The request says who asked and nothing else, so
 * nobody can point the worker at another folder from a browser.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Sql } from "./db.js";

export const startAnalysisSchema = z.strictObject({ requestedBy: z.string().trim().min(1).max(100) });

export async function startAnalysis(
  sql: Sql,
  projectSlug: string,
  requestedBy: string,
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
};

export async function analysisSetup(sql: Sql, projectSlug: string): Promise<AnalysisSetup> {
  const [project] = await sql`select source_ref, source_subpath from project where slug = ${projectSlug}`;
  const [worker] = await sql`
    select model_id, model_grade from worker where seen_at > now() - interval '30 seconds'
    order by seen_at desc limit 1`;
  return {
    source: project?.source_ref ? { ref: project.source_ref, subpath: project.source_subpath } : null,
    worker: worker ? { modelId: worker.model_id, modelGrade: worker.model_grade } : null,
  };
}
