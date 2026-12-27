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

export type JobStatus = "submitted" | "running" | "ready_for_review" | "failed";

export type Job = {
  id: string;
  number: number;
  projectSlug: string;
  sourceKind: string;
  sourceRef: string;
  sourceSubpath: string | null;
  commitSha: string | null;
  policies: Record<string, unknown>;
  status: JobStatus;
  progress: Record<string, unknown> | null;
  failureReason: string | null;
  requestedBy: string;
};

const asJob = (r: Record<string, unknown>): Job => ({
  id: r.id as string,
  number: r.number as number,
  projectSlug: r.project_slug as string,
  sourceKind: r.source_kind as string,
  sourceRef: r.source_ref as string,
  sourceSubpath: (r.source_subpath as string) ?? null,
  commitSha: (r.commit_sha as string) ?? null,
  policies: (r.policies ?? {}) as Record<string, unknown>,
  status: r.status as JobStatus,
  progress: (r.progress ?? null) as Record<string, unknown> | null,
  failureReason: (r.failure_reason as string) ?? null,
  requestedBy: r.requested_by as string,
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

export async function finishJob(
  sql: Sql,
  jobId: string,
  outcome: { status: "ready_for_review" } | { status: "failed"; reason: string },
) {
  await sql`
    UPDATE "job"
    SET status = ${outcome.status},
        failure_reason = ${outcome.status === "failed" ? outcome.reason : null},
        finished_at = now()
    WHERE id = ${jobId}`;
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

export class LimitWatch {
  private readonly startedAt = Date.now();
  private spentUsd = 0;
  private unmeasuredUsd = 0;
  constructor(private readonly limits: Limits) {}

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
