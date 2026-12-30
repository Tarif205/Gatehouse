/**
 * Draft, check, and send it back - a bounded number of times.
 *
 * The loop is bounded for two reasons, and the second matters more than the first. The cheap
 * one is money: an agent that cannot satisfy the validator will not satisfy it on the tenth
 * attempt either, and each attempt is a paid request. The real one is that an unbounded
 * "try again until it passes" turns the validator into a thing the agent negotiates with,
 * and the point of the validator is that it does not negotiate. After the last attempt the
 * draft is recorded as rejected, with the problems, and a human reads that instead.
 *
 * A rejected candidate is not a failed job. It is a candidate the developer is told about.
 */

import type { EvidenceFile } from "./analyse.js";
import { type CandidateDraft, type DraftArgs, type DraftOutcome, draftCandidate } from "./discovery-agent.js";
import { whyUnusable } from "./draft-schema.js";
import type { LimitWatch } from "./job-runner.js";
import { type Problem, problemsForAgent, validateDraft } from "./validator.js";
import type { Candidate } from "./work-list.js";

/** Three attempts: the first answer, and two chances to fix what was named. */
export const MAX_ATTEMPTS = 3;

export type ReviewedDraft = Reviewed & {
  /** An answer did not fit the form and was asked for once more, so that nobody hides it. */
  askedAgain?: boolean;
};

type Reviewed =
  | { ok: true; draft: CandidateDraft; attempts: number; firstDraft?: CandidateDraft }
  /** The agent answered, repeatedly, and the answer never satisfied the validator. */
  | {
      ok: false;
      rejected: true;
      draft: CandidateDraft;
      problems: Problem[];
      attempts: number;
      firstDraft?: CandidateDraft;
    }
  /** No answer at all: a refusal, an unparseable reply, a provider outage, or a limit. */
  | {
      ok: false;
      rejected: false;
      reason: string;
      stoppedByLimit?: boolean;
      cannotAsk?: boolean;
      attempts: number;
      /** Present if an earlier attempt did answer before the outage or the limit. */
      firstDraft?: CandidateDraft;
    };

export type ReviewArgs = Omit<DraftArgs, "corrections"> & {
  candidate: Candidate;
  files: EvidenceFile[];
  watch?: LimitWatch;
  maxAttempts?: number;
  /** Tool names already accepted in this job, so a collision is a fixable problem. */
  taken?: ReadonlySet<string>;
  /**
   * Ask once more when the answer does not fit the form at all. For the demo only: free models
   * sometimes miss it. The acceptance run must not set this, because there an unusable answer is
   * part of the result.
   */
  askAgainIfUnusable?: boolean;
  /** Told what happened on each attempt, so a run can show the loop rather than hide it. */
  onAttempt?: (
    at: number,
    result: "accepted" | "rejected" | "no-answer" | "asked-again",
    problems: Problem[],
    /** The answer itself, so that one the validator threw away can still be judged. */
    answer: DraftOutcome,
  ) => void;
};

export async function draftAndValidate(args: ReviewArgs): Promise<ReviewedDraft> {
  let askedAgain = false;
  const reviewed = await attempts(args, () => {
    askedAgain = true;
  });
  return askedAgain ? { ...reviewed, askedAgain } : reviewed;
}

async function attempts(args: ReviewArgs, onAskAgain: () => void): Promise<Reviewed> {
  const maxAttempts = args.maxAttempts ?? MAX_ATTEMPTS;
  let corrections: string | undefined;
  let last: { draft: CandidateDraft; problems: Problem[] } | undefined;
  /**
   * The model's FIRST answer, kept whatever happens to it afterwards. The acceptance run
   * scores it separately from what survives the validator: one number says how good the
   * model is, the other says how good the product is, and averaging them hides both.
   */
  let firstDraft: CandidateDraft | undefined;
  let askedAgain = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let out = await draftCandidate({ ...args, corrections });

    if (args.askAgainIfUnusable && !askedAgain && !out.ok && out.unusableText !== undefined) {
      askedAgain = true;
      onAskAgain();
      args.onAttempt?.(attempt, "asked-again", [], out);
      out = await draftCandidate({ ...args, corrections });
    }

    if (!out.ok) {
      args.onAttempt?.(attempt, "no-answer", [], out);
      // A limit or an outage ends the candidate: retrying cannot help, and on a limit it is
      // forbidden. Any earlier rejected draft is still reported rather than thrown away.
      if (out.stoppedByLimit || !last) {
        return {
          ok: false,
          rejected: false,
          reason:
            out.unusableText === undefined ? out.reason : `${out.reason} ${whyUnusable(out.unusableText)}`,
          stoppedByLimit: out.stoppedByLimit,
          cannotAsk: out.cannotAsk,
          firstDraft,
          attempts: attempt,
        };
      }
      return {
        ok: false,
        rejected: true,
        draft: last.draft,
        problems: last.problems,
        attempts: attempt,
        firstDraft,
      };
    }

    // An answer to a second asking is not the model's first answer, so then there is none.
    if (attempt === 1 && !askedAgain) firstDraft = out.draft;

    const checked = validateDraft({
      draft: out.draft,
      candidate: args.candidate,
      files: args.files,
      taken: args.taken,
    });
    if (checked.ok) {
      args.onAttempt?.(attempt, "accepted", [], out);
      return { ok: true, draft: out.draft, attempts: attempt, firstDraft };
    }

    args.onAttempt?.(attempt, "rejected", checked.problems, out);
    last = { draft: out.draft, problems: checked.problems };
    corrections = problemsForAgent(checked.problems);
  }

  // Exhausted. `last` is set: the loop only ends here after a rejected answer.
  const final = last as { draft: CandidateDraft; problems: Problem[] };
  return {
    ok: false,
    rejected: true,
    draft: final.draft,
    problems: final.problems,
    attempts: maxAttempts,
    firstDraft,
  };
}
