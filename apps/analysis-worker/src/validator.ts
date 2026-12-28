/**
 * The validator: what a draft must satisfy before a human is asked to read it.
 *
 * No AI here, and no database. These are the checks the product can make for itself, and
 * every one of them exists because the agent is capable of writing a confident, well-formed
 * record that is wrong in a way the developer cannot see by reading it.
 *
 * The first local demo run made the case concretely: every evidence path in every draft was
 * fabricated - `/fixture/helpdesk.ts`, `app.js`, `path/to/file.js`. None existed. The records
 * parsed, the schema was satisfied, and the citations led nowhere. A reviewer following those
 * links finds nothing and has no way to tell a fabricated line from a real one without
 * checking all of them by hand, which is exactly the work the product is meant to save.
 *
 * A draft that fails here is not discarded. It goes back to the agent with the problems
 * named, a bounded number of times - see review.ts.
 */

import { inputSchemaProblems } from "@packages/shared";
import type { EvidenceFile } from "./analyse.js";
import type { CandidateDraft } from "./discovery-agent.js";
import type { Candidate } from "./work-list.js";

export type Problem = {
  /** Which rule was broken, for counting and for tests. */
  kind:
    | "link-missing-file"
    | "link-unreadable-file"
    | "link-past-end-of-file"
    | "identity-input"
    | "no-link-to-source"
    | "unusable-input-schema"
    | "tool-name-taken";
  /** Addressed to the agent: it is handed back verbatim on a retry. */
  message: string;
};

export type Validation = { ok: true } | { ok: false; problems: Problem[] };

/**
 * Input names that mean "who is asking".
 *
 * The blueprint's rule is that the customer's identity is never an input: it comes from the
 * pass the platform verified, and a tool that accepts it as an argument is a tool an
 * assistant can lie to. The list is deliberately about the *caller*, not about people
 * mentioned in the data - `assignee_id` and `reporter_id` are fields of a ticket and are
 * fine, so they are not here. Anything matching is a blocking problem, not a warning.
 */
const IDENTITY_INPUT = [
  /^(customer|user|account|tenant|org|organisation|organization|workspace|member|owner)[-_]?id$/i,
  /^(customer|user|account|tenant|org|member)$/i,
  /^(caller|requester|requestor|principal|actor|subject|identity|whoami|me|my)([-_]?id)?$/i,
  /^(auth|bearer|access|api|id|refresh)[-_]?(token|key)$/i,
  /^(token|jwt|sub|uid|userid|username|user[-_]?name|login)$/i,
  /^(email|user[-_]?email|customer[-_]?email|email[-_]?address)$/i,
  /^(on[-_]?behalf[-_]?of|impersonate|as[-_]?user|run[-_]?as|act[-_]?as)$/i,
  /^(session|session[-_]?id|pass|credential|credentials)$/i,
];

/**
 * Names deliberately NOT treated as identity, with the reason, so nobody adds them in a hurry.
 *
 *   key           - a cache key, a config key, an idempotency key. Too often legitimate.
 *   assignee_id, reporter_id, author_id - facts about the record, not about who is asking.
 *   customer_name - a field of a ticket, not a claim about the caller.
 *
 * A validator that fails honest drafts is one developers learn to route around, and that
 * costs more than the handful of cases these would have caught.
 */

/**
 * The name with its decoration removed, so a match does not depend on spelling habits.
 *
 * Strips a leading `x_`, `x-` or `_`, and the anchors of a regular expression: a
 * `patternProperties` key is a pattern, not a name, and `^customer_id$` names exactly the
 * field we are trying to refuse.
 */
function bareName(name: string): string {
  return name
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/^(x[-_]|_)+/i, "");
}

/**
 * Every name in the schema that could be an input, whatever shape the schema is in.
 *
 * Reading only the keys under `properties` was not enough, and the review that found this is
 * the reason for the comment: `inputSchema` is `z.record(z.string(), z.unknown())`, so a bare
 * `{ "customer_id": { "type": "string" } }` with no `properties` wrapper is a VALID draft, and
 * that is the shape a model reaches for most readily. Nine shapes got through the old version,
 * including bare records, `patternProperties` and a `required` list naming a field the
 * properties block omitted.
 *
 * So this collects every key of every object, plus every string inside a `required` array, and
 * does not care which JSON Schema keyword it sits under. Schema keywords ("type", "items") get
 * collected too; that costs nothing, because no keyword looks like an identity field.
 */
function candidateNames(node: unknown, found: string[] = [], depth = 0, underRequired = false): string[] {
  if (depth > 12 || node === null || typeof node !== "object") {
    if (underRequired && typeof node === "string") found.push(node);
    return found;
  }
  if (Array.isArray(node)) {
    for (const item of node) candidateNames(item, found, depth + 1, underRequired);
    return found;
  }
  for (const [name, value] of Object.entries(node as Record<string, unknown>)) {
    found.push(name);
    candidateNames(value, found, depth + 1, name === "required");
  }
  return found;
}

/** Lines in the stripped text. The stripper preserves line count, so these still line up. */
function lineCount(text: string): number {
  return text.split("\n").length;
}

export function validateDraft(args: {
  draft: CandidateDraft;
  candidate: Candidate;
  /** The scanned index for this job - the only files that exist as far as we are concerned. */
  files: EvidenceFile[];
  /** Tool names already used by an accepted draft in this job. */
  taken?: ReadonlySet<string>;
}): Validation {
  const problems: Problem[] = [];
  const byPath = new Map(args.files.map((f) => [f.path, f]));

  // ---- 1. every link points at real, readable code -----------------------------------
  const links = [
    ...args.draft.evidence.map((e) => ({ file: e.file, line: e.line, what: "evidence" })),
    ...args.draft.findings.map((f) => ({ file: f.file, line: f.line, what: "finding" })),
  ];

  for (const link of links) {
    const file = byPath.get(link.file);
    if (!file) {
      problems.push({
        kind: "link-missing-file",
        message:
          `The ${link.what} cites "${link.file}", which is not a file in this repository copy. ` +
          `Cite only a path exactly as it appears in the file header you were shown.`,
      });
      continue;
    }
    if (file.text === undefined) {
      // Excluded or never read: a line number in it cannot be checked, so it cannot be cited.
      problems.push({
        kind: "link-unreadable-file",
        message:
          `The ${link.what} cites "${link.file}", which was not readable (${file.scan}${file.reason ? `: ${file.reason}` : ""}). ` +
          `Nothing in that file can be used as evidence.`,
      });
      continue;
    }
    const lines = lineCount(file.text);
    if (link.line > lines) {
      problems.push({
        kind: "link-past-end-of-file",
        message:
          `The ${link.what} cites "${link.file}" line ${link.line}, but that file has ${lines} lines. ` +
          `Use a line number from the numbers printed beside the source you were shown.`,
      });
    }
  }

  // ---- 2. the caller's identity is not an input ---------------------------------------
  const reported = new Set<string>();
  for (const name of candidateNames(args.draft.inputSchema)) {
    if (reported.has(name)) continue;
    if (IDENTITY_INPUT.some((pattern) => pattern.test(bareName(name)))) {
      reported.add(name);
      problems.push({
        kind: "identity-input",
        message:
          `The input "${name}" asks the caller to say who they are. The customer's identity is ` +
          `never an input: it comes from the pass the platform already verified. Remove it.`,
      });
    }
  }

  // ---- 3. the tool name is not already taken by another operation --------------------
  // A version may not hold two tools with the same name, and the database says so with a
  // unique index. Caught here, it is a sentence the agent can act on; left to the writer it
  // was an exception that discarded an entire job's analysis.
  if (args.taken?.has(args.draft.toolName)) {
    problems.push({
      kind: "tool-name-taken",
      message:
        `The name "${args.draft.toolName}" is already used by another operation in this ` +
        `analysis. Choose a name that describes THIS operation and is not already taken.`,
    });
  }

  // ---- 4. at least one link is to the file the agent was actually shown ---------------
  // Without this, a draft can cite a real file from elsewhere in the index and look sound
  // while having nothing to say about the operation it was asked about.
  const shown = args.candidate.evidence?.file ?? args.candidate.openApiFile;
  if (shown && args.draft.evidence.length > 0 && !args.draft.evidence.some((e) => e.file === shown)) {
    problems.push({
      kind: "no-link-to-source",
      message:
        `No evidence cites "${shown}", which is the file this operation was found in and the ` +
        `only source you were shown. At least one piece of evidence must come from it.`,
    });
  }

  // ---- 5. the product can use the input schema ----------------------------------------
  // The first saved demo run had three drafts of four whose inputs had no `properties`, and
  // all three passed. One that becomes no tool has no inputs to use, so it is not asked.
  if (!args.draft.notACustomerAction) {
    for (const why of inputSchemaProblems(args.draft.inputSchema, args.candidate.path)) {
      problems.push({ kind: "unusable-input-schema", message: `The inputSchema cannot be used: ${why}.` });
    }
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

/** The problems as the agent is told about them. */
export function problemsForAgent(problems: Problem[]): string {
  return [
    "Your previous answer was rejected. Fix exactly these problems and answer again:",
    ...problems.map((p, at) => `${at + 1}. ${p.message}`),
    "",
    "Do not add findings or evidence to compensate. Correct what is wrong and keep the rest.",
  ].join("\n");
}
