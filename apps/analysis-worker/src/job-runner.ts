/**
 * Step 1: claim a job, keep its progress, stop at the limits.
 *
 * Claiming is the part that has to be right. Two workers must never analyse the same job:
 * not because it would be slow, but because both would write a proposal for it. The claim
 * is a single statement - find one submitted job, lock the row, mark it running - so there
 * is no window between choosing and taking.
 *
 * What makes that safe is the row lock together with `status = 'submitted'`: a second
 * worker re-reads the row after the first commits, sees it is no longer submitted, and
 * takes nothing. `SKIP LOCKED` does NOT provide that safety - an earlier version of this
 * comment claimed it did, and a mutation check disproved it by deleting `SKIP LOCKED` and
 * leaving every test green. What it provides is that a second worker steps over a row being
 * claimed and picks up a DIFFERENT job instead of waiting for the first to finish.
 *
 * PostgreSQL does this job instead of a queue, as the blueprint decided.
 */

import type { Sql } from "./db.js";

/** How a job can end without a result: something broke, a possible secret was found, or no route was read. */
type Stopped = "failed" | "blocked" | "not_supported" | "no_routes";
export type JobStatus = "submitted" | "running" | "ready_for_review" | "incomplete" | Stopped;

export type Job = {
  id: string;
  number: number;
  projectSlug: string;
  sourceKind: string;
  sourceRef: string;
  sourceSubpath: string | null;
  /** For code from GitHub: the repository's name when the job was made, and its number. */
  sourceRepo?: string | null;
  sourceRepoId?: string | null;
  commitSha: string | null;
  policies: Record<string, unknown>;
  status: JobStatus;
  progress: Record<string, unknown> | null;
  failureReason: string | null;
  requestedBy: string;
  /** Set when somebody asked for the missing tools again. What was done already is then kept. */
  retriedBy?: string | null;
};

const asJob = (r: Record<string, unknown>): Job => ({
  id: r.id as string,
  number: r.number as number,
  projectSlug: r.project_slug as string,
  sourceKind: r.source_kind as string,
  sourceRef: r.source_ref as string,
  sourceSubpath: (r.source_subpath as string) ?? null,
  sourceRepo: (r.source_repo as string) ?? null,
  sourceRepoId: (r.source_repo_id as string) ?? null,
  commitSha: (r.commit_sha as string) ?? null,
  policies: (r.policies ?? {}) as Record<string, unknown>,
  status: r.status as JobStatus,
  progress: (r.progress ?? null) as Record<string, unknown> | null,
  failureReason: (r.failure_reason as string) ?? null,
  requestedBy: r.requested_by as string,
  retriedBy: (r.retried_by as string) ?? null,
});

/**
 * Takes the oldest submitted job, or returns undefined when there is none.
 *
 * `FOR UPDATE SKIP LOCKED` is what makes two workers safe; a test proves it by claiming
 * from two connections at the same moment, because an assertion that one worker gets one
 * job proves nothing when only one worker ever ran.
 */
export async function claimNextJob(sql: Sql, workerId: string): Promise<Job | undefined> {
  const rows = await sql`
    UPDATE "job" SET status = 'running', claimed_by = ${workerId}, claimed_at = now()
    WHERE id = (
      SELECT id FROM "job"
      WHERE status = 'submitted'
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *`;
  return rows[0] ? asJob(rows[0] as Record<string, unknown>) : undefined;
}

/** Saves how far the job has got, so a crash does not lose the work before it. */
export async function saveProgress(sql: Sql, jobId: string, progress: Record<string, unknown>) {
  await sql`UPDATE "job" SET progress = ${sql.json(progress as never)} WHERE id = ${jobId}`;
}

/**
 * True while this job is still ours to finish. Another worker may have given it up as lost, for
 * example after this computer slept, and results written then would belong to a failed job.
 */
export async function stillRunning(sql: Sql, jobId: string): Promise<boolean> {
  return (await sql`SELECT 1 FROM "job" WHERE id = ${jobId} AND status = 'running'`).length > 0;
}

/** How long a worker may be silent before it is taken for dead. It speaks every few seconds. */
export const WORKER_SILENT_SECONDS = 60;

/**
 * Fails every running job whose worker has gone silent, so it neither runs for ever nor keeps a
 * project from being analysed again. It is not started again: a person should see it stopped.
 */
export async function failLostJobs(sql: Sql): Promise<number> {
  const lost = await sql`
    UPDATE "job" j SET status = CASE WHEN retried_by IS NULL THEN 'failed' ELSE 'incomplete' END,
      finished_at = now(), failure_reason = 'the worker stopped before this analysis finished; start it again'
    WHERE j.status = 'running'
      AND coalesce(j.claimed_at, j.created_at) < now() - make_interval(secs => ${WORKER_SILENT_SECONDS})
      AND NOT EXISTS (SELECT 1 FROM "worker" w WHERE w.id = j.claimed_by
        AND w.seen_at > now() - make_interval(secs => ${WORKER_SILENT_SECONDS}))
    RETURNING j.id`;
  return lost.length;
}

/**
 * Ends a job. One that was asked again for its missing tools cannot fail as a whole: the tools it
 * already had are still there to review, so it goes back to being incomplete, with the reason.
 */
export async function finishJob(
  sql: Sql,
  jobId: string,
  /** "blocked": a possible secret was found, so nothing was sent. A developer has to act. */
  outcome: { status: "ready_for_review" } | { status: "incomplete" | Stopped; reason: string },
) {
  await sql`
    UPDATE "job"
    SET status = CASE WHEN retried_by IS NOT NULL AND ${outcome.status}::text <> 'ready_for_review'
          THEN 'incomplete' ELSE ${outcome.status}::text END,
        failure_reason = ${outcome.status === "ready_for_review" ? null : outcome.reason},
        finished_at = now()
    WHERE id = ${jobId} AND status = 'running'`;
}

/**
 * The limits, watched at every step. 7a has no AI and so no cost to speak of, but the shape
 * exists now so that step 4 cannot be added without a limit already around it.
 */
export type Limits = {
  maxSeconds: number;
  maxCostUsd: number;
  /**
   * Refuse a call that COULD pass the cost limit, not only one made after it was passed.
   * Without this the limit is checked between calls and the last call may overshoot it.
   */
  neverExceedCost?: boolean;
};

/** The service answers no more questions for now. Asking again only costs time. */
export class StopAsking extends Error {}

export class LimitWatch {
  private stopped: string | undefined;
  private readonly startedAt = Date.now();
  private spentUsd = 0;
  private unmeasuredUsd = 0;
  constructor(private readonly limits: Limits) {}

  /** Ends the asking for the rest of the job, whatever the other limits say. */
  stop(reason: string) {
    this.stopped = reason;
  }

  spend(usd: number) {
    this.spentUsd += usd;
  }

  /**
   * A call that came back without a token count. It may have been billed, so its worst case is
   * held against the limit - but kept out of `spent`, which only reports what was measured.
   */
  holdUnmeasured(usd: number) {
    this.unmeasuredUsd += usd;
  }

  get unmeasured() {
    return this.unmeasuredUsd;
  }

  /** How long a call may still take. A limit only checked between calls cannot stop a hung one. */
  get remainingMs() {
    return Math.max(1, Math.ceil(this.limits.maxSeconds * 1000 - (Date.now() - this.startedAt)));
  }

  get elapsedSeconds() {
    return (Date.now() - this.startedAt) / 1000;
  }

  get spent() {
    return this.spentUsd;
  }

  /** The reason to stop, or undefined to carry on. */
  exceeded(nextCallAtMostUsd = 0): string | undefined {
    if (this.stopped) return this.stopped;
    if (this.elapsedSeconds > this.limits.maxSeconds) {
      return `limit reached: more than ${this.limits.maxSeconds}s`;
    }
    if (this.spentUsd > this.limits.maxCostUsd) {
      return `limit reached: more than $${this.limits.maxCostUsd}`;
    }
    const couldReach = this.spentUsd + this.unmeasuredUsd + nextCallAtMostUsd;
    if (this.limits.neverExceedCost && couldReach > this.limits.maxCostUsd) {
      return `limit reached: the next call could pass $${this.limits.maxCostUsd}`;
    }
    return undefined;
  }
}
