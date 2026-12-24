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
    | "no-link-to-source";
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
  /^(customer|user|account|tenant|org|organisation|organization|workspace)[-_]?id$/i,
  /^(customer|user|account|tenant|org)$/i,
  /^(caller|requester|requestor|principal|actor|subject|identity|whoami)([-_]?id)?$/i,
  /^(auth|bearer|access|api)[-_]?(token|key)$/i,
  /^(email|user[-_]?email|customer[-_]?email)$/i,
  /^(on[-_]?behalf[-_]?of|impersonate|as[-_]?user|run[-_]?as|act[-_]?as)$/i,
  /^(jwt|session|session[-_]?id|pass)$/i,
];

/** Every property name in a JSON Schema, however deeply nested. */
function propertyNames(node: unknown, found: string[] = [], depth = 0): string[] {
  if (depth > 12 || node === null || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const item of node) propertyNames(item, found, depth + 1);
    return found;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const name of Object.keys(properties)) found.push(name);
  }
  // Walk everything, so a name nested under items/anyOf/$defs is still seen.
  for (const value of Object.values(record)) propertyNames(value, found, depth + 1);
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
  for (const name of propertyNames(args.draft.inputSchema)) {
    if (IDENTITY_INPUT.some((pattern) => pattern.test(name))) {
      problems.push({
        kind: "identity-input",
        message:
          `The input "${name}" asks the caller to say who they are. The customer's identity is ` +
          `never an input: it comes from the pass the platform already verified. Remove it.`,
      });
    }
  }

  // ---- 3. at least one link is to the file the agent was actually shown ---------------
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
