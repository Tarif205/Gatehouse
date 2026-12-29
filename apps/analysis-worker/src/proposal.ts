/**
 * The proposal writer: what the job leaves behind for the developer to read.
 *
 * Three things are written, and the split matters.
 *
 *   proposal  - one row per candidate operation, whatever happened to it. Accepted,
 *               rejected by the validator, dismissed as not a customer action, or never
 *               drafted at all. A candidate the agent could not handle is still reported:
 *               a gap the developer can see beats a gap nobody mentions.
 *   finding   - the problems the agent found in the operation itself, linked to the
 *               proposal that reported them.
 *   version   - a DRAFT version, with a capability record per accepted draft, at status
 *               'proposed'. Nothing here is live, approved, or reachable by a customer.
 *
 * What this code will not do, however convenient it would be:
 *
 *   - publish. A draft version has `published_at` null and status 'draft'. Making it live
 *     is slice 5's job and the developer's decision.
 *   - set access. No access_setting row is written. A new tool nobody has been granted is
 *     a tool nobody can call, which is the correct starting point.
 *   - choose an identity mechanism. It is written as `{"type":"unset"}`, which fails
 *     `resolveIdentityMechanism` and therefore fails check 2 for every caller in every
 *     environment. The developer chooses it during review. A worker that guessed here
 *     would be deciding how a customer is identified, which is not its business.
 *
 * And the one judgement call: a draft may answer "unknown" to the two risk questions, but
 * `capability_record` stores booleans. Unknown is written as the cautious answer -
 * needs_confirmation true, safe_to_repeat false - while the proposal keeps the literal
 * "unknown" so the developer can see it was never determined rather than decided.
 *
 * One implementation note that cost a test: jsonb columns are written with `tx.json(value)`,
 * never `${JSON.stringify(value)}::jsonb`. The second form double-encodes - postgres.js sends
 * the string as json and the cast is then a no-op, so the column ends up holding a JSON
 * *string* and every reader gets text where it expected an object.
 */

import { randomUUID } from "node:crypto";
import type { Sql } from "./db.js";
import type { CandidateDraft } from "./discovery-agent.js";
import { UNKNOWN } from "./draft-schema.js";
import type { ReviewedDraft } from "./review.js";
import type { NotShown } from "./route-code.js";
import type { Candidate } from "./work-list.js";

export type CandidateOutcome = {
  candidate: Candidate;
  reviewed: ReviewedDraft;
  /** Helpers the route uses that the AI was not shown. The developer is told, whatever the AI said. */
  notShown?: NotShown[];
};

export type WriteResult = {
  versionId?: string;
  versionNumber?: number;
  proposals: number;
  accepted: number;
  rejected: number;
  dismissed: number;
  undrafted: number;
  findings: number;
};

/** Unknown means nobody decided, so the record gets the answer that asks a human. */
function cautious(value: boolean | typeof UNKNOWN, whenUnknown: boolean): boolean {
  return value === UNKNOWN ? whenUnknown : value;
}

export async function writeProposals(
  sql: Sql,
  args: { jobId: string; projectSlug: string },
  outcomes: CandidateOutcome[],
): Promise<WriteResult> {
  const accepted = outcomes.filter(
    (o): o is CandidateOutcome & { reviewed: Extract<ReviewedDraft, { ok: true }> } => o.reviewed.ok,
  );
  const toolWorthy = accepted.filter((o) => !o.reviewed.draft.notACustomerAction);

  const result: WriteResult = {
    proposals: 0,
    accepted: toolWorthy.length,
    rejected: 0,
    dismissed: accepted.length - toolWorthy.length,
    undrafted: 0,
    findings: 0,
  };

  await sql.begin(async (tx) => {
    // ---- a draft version, only if there is something to put in it ---------------------
    let versionId: string | undefined;
    if (toolWorthy.length > 0) {
      const [highest] = await tx`
        select coalesce(max(number), 0) as number from version where project_slug = ${args.projectSlug}`;
      const number = Number(highest?.number ?? 0) + 1;
      versionId = randomUUID();
      await tx`insert into version (id, project_slug, number, status, published_at)
        values (${versionId}, ${args.projectSlug}, ${number}, 'draft', null)`;
      result.versionId = versionId;
      result.versionNumber = number;
    }

    // ---- one proposal per candidate, whatever happened --------------------------------
    /** Names already written as a record. The database forbids a second; so do we, safely. */
    const written = new Set<string>();

    for (const { candidate, reviewed, notShown = [] } of outcomes) {
      const id = randomUUID();
      const draft = reviewed.ok || reviewed.rejected ? reviewed.draft : undefined;

      // The validator normally stops a collision and the agent renames it. If one arrives
      // anyway, it is demoted to a rejected proposal rather than inserted: the unique index
      // would abort the transaction, and one repeated name would then discard the whole job's
      // analysis - every finding on every other route with it. Found in review.
      const collides =
        reviewed.ok && !reviewed.draft.notACustomerAction && written.has(reviewed.draft.toolName);

      const outcome = collides
        ? "rejected"
        : reviewed.ok
          ? reviewed.draft.notACustomerAction
            ? "dismissed"
            : "accepted"
          : reviewed.rejected
            ? "rejected"
            : "undrafted";
      if (outcome === "rejected") result.rejected++;
      if (outcome === "undrafted") result.undrafted++;
      if (collides) result.accepted--;

      const problems: { kind: string; message: string }[] = collides
        ? [
            {
              kind: "tool-name-taken",
              message: `Another operation in this analysis was already recorded as "${(draft as CandidateDraft).toolName}".`,
            },
          ]
        : !reviewed.ok && reviewed.rejected
          ? reviewed.problems
          : [];
      const detail = !reviewed.ok && !reviewed.rejected ? reviewed.reason : null;

      await tx`insert into proposal (
        id, job_id, project_slug, api_method, api_path, tool_name, description, effect,
        input_schema, evidence, needs_confirmation, safe_to_repeat, not_a_customer_action,
        reason_not_a_customer_action, outcome, problems, attempts, detail, asked_again
      ) values (
        ${id}, ${args.jobId}, ${args.projectSlug}, ${candidate.method}, ${candidate.path},
        ${draft?.toolName ?? null}, ${draft?.description ?? null}, ${draft?.effect ?? null},
        ${draft ? tx.json(draft.inputSchema as Record<string, never>) : null},
        ${tx.json(draft?.evidence ?? [])},
        ${draft ? String(draft.needsConfirmation) : null},
        ${draft ? String(draft.safeToRepeat) : null},
        ${draft?.notACustomerAction ?? false},
        ${draft?.reasonNotACustomerAction ?? null},
        ${outcome}, ${tx.json(problems)}, ${reviewed.attempts}, ${detail},
        ${reviewed.askedAgain ?? false}
      )`;
      result.proposals++;

      // Findings are reported even for a rejected draft: "the agent said this but could not
      // back it up" is information, and a blocking finding is the developer's to judge.
      const unseen = notShown.map((n) => ({
        level: "warning",
        message: `The AI was not shown "${n.name}", which this uses: ${n.why}. Check yourself what it does, above all whether it keeps customers to their own data.`,
        file: n.file,
        line: n.line,
      }));
      for (const finding of [...(draft?.findings ?? []), ...(draft ? unseen : [])]) {
        await tx`insert into finding (id, proposal_id, level, message, file, line)
          values (${randomUUID()}, ${id}, ${finding.level}, ${finding.message}, ${finding.file}, ${finding.line})`;
        result.findings++;
      }

      // ---- the capability record, for accepted customer-facing drafts only -------------
      if (versionId && reviewed.ok && !reviewed.draft.notACustomerAction && !collides) {
        written.add(reviewed.draft.toolName);
        const d = reviewed.draft;
        const recordId = randomUUID();
        await tx`insert into capability_record (
          id, project_slug, version_id, tool_name, description, input_schema, connection_type,
          api_method, api_path, identity_mechanism, effect, needs_confirmation, safe_to_repeat, status
        ) values (
          ${recordId}, ${args.projectSlug}, ${versionId}, ${d.toolName}, ${d.description},
          ${tx.json(d.inputSchema as Record<string, never>)}, 'http', ${d.operation.method}, ${d.operation.path},
          ${tx.json({ type: "unset" })}, ${d.effect},
          ${cautious(d.needsConfirmation, true)}, ${cautious(d.safeToRepeat, false)}, 'proposed'
        )`;
        await tx`update proposal set capability_record_id = ${recordId} where id = ${id}`;
      }
    }
  });

  return result;
}
