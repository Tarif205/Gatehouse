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

import { identityInputs, inputSchemaProblems, missingInputs, type NeededInput } from "@packages/shared";
import type { EvidenceFile } from "./analyse.js";
import type { CandidateDraft } from "./discovery-agent.js";
import { inputsRead } from "./inputs-read.js";
import { routeCode } from "./route-code.js";
import type { Candidate } from "./work-list.js";

export type Problem = {
  /** Which rule was broken, for counting and for tests. */
  kind:
    | "link-missing-file"
    | "link-unreadable-file"
    | "link-past-end-of-file"
    | "link-not-shown"
    | "identity-input"
    | "no-link-to-source"
    | "unusable-input-schema"
    | "missing-input"
    | "tool-name-taken";
  /** Addressed to the agent: it is handed back verbatim on a retry. */
  message: string;
};

export type Validation = { ok: true } | { ok: false; problems: Problem[] };

/** Lines in the stripped text. The stripper preserves line count, so these still line up. */
function lineCount(text: string): number {
  return text.split("\n").length;
}

/** What a tool for this operation cannot leave out. Kept with the proposal, for the look at approval. */
export function neededInputs(candidate: Candidate, files: EvidenceFile[]): NeededInput[] {
  return inputsRead(candidate, files)
    .inputs.filter((i) => i.need !== "optional")
    .map(({ name, need, file, line }) => ({ name, required: need === "needed", file, line }));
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

  const code = routeCode(args.candidate, args.files);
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
    } else if (code.ok && !code.shown.get(link.file)?.has(link.line)) {
      // It exists, but the agent never saw it, so whatever it says about that line is made up.
      problems.push({
        kind: "link-not-shown",
        message:
          `The ${link.what} cites "${link.file}" line ${link.line}, which you were not shown. ` +
          `Cite only lines whose number is printed beside the code you were shown.`,
      });
    }
  }

  // ---- 2. the caller's identity is not an input ---------------------------------------
  for (const name of identityInputs(args.draft.inputSchema)) {
    problems.push({
      kind: "identity-input",
      message:
        `The input "${name}" asks the caller to say who they are. The customer's identity is ` +
        `never an input: it comes from the pass the platform already verified. Remove it.`,
    });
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
        `No evidence cites "${shown}", which is the file this operation was found in. ` +
        `At least one piece of evidence must come from it.`,
    });
  }

  // ---- 5. the product can use the input schema ----------------------------------------
  // The first saved demo run had three drafts of four whose inputs had no `properties`, and
  // all three passed. One that becomes no tool has no inputs to use, so it is not asked.
  if (!args.draft.notACustomerAction) {
    for (const why of inputSchemaProblems(args.draft.inputSchema, args.candidate.path)) {
      problems.push({ kind: "unusable-input-schema", message: `The inputSchema cannot be used: ${why}.` });
    }
    // ---- 6. nothing the code reads is forgotten ----------------------------------------
    // A tool that closes a ticket passed all of the above without a ticket number: the code
    // reads it from the body, which only the code shows.
    for (const why of missingInputs(args.draft.inputSchema, neededInputs(args.candidate, args.files))) {
      problems.push({ kind: "missing-input", message: `The inputSchema misses an input: ${why}.` });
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
