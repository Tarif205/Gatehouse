import type { CodeSource } from "./Repository";

/** The shape GET /projects/:slug/analyses returns. The request handler owns it (analyses.ts). */
export type Finding = { level: string; message: string; file: string; line: number };
export type Proposal = {
  id: string;
  apiMethod: string;
  apiPath: string;
  toolName: string | null;
  description: string | null;
  effect: string | null;
  inputSchema: unknown;
  evidence: { file: string; line: number; supports: string }[];
  needsConfirmation: string | null;
  safeToRepeat: string | null;
  outcome: string;
  reasonDismissed: string | null;
  problems: { kind: string; message: string }[];
  attempts: number;
  askedAgain: boolean;
  detail: string | null;
  /** No answer yet, and it may be asked for again. Missing from a saved run. */
  canRetry?: boolean;
  findings: Finding[];
};
/** `file` is where it is in the code, `describedIn` the openapi.json that has it. */
export type Found = {
  method: string;
  path: string;
  file?: string | null;
  line?: number | null;
  describedIn?: string | null;
};
export type Analysis = {
  id: string;
  number: number;
  status: string;
  progress: { step?: string; candidate?: string; done?: number; of?: number } | null;
  failureReason: string | null;
  commitSha: string | null;
  sourceSubpath: string | null;
  /** On GitHub, as owner/name. Null for code on this computer, and missing from a saved run. */
  sourceRepository?: string | null;
  modelId: string | null;
  modelGrade: string | null;
  requestedBy: string;
  createdAt: string;
  finishedAt: string | null;
  /** What stopped a "blocked" analysis. Missing from a saved run, which was never blocked. */
  secrets?: PossibleSecret[];
  /** Every operation in the code, listed without AI. Null when the code was not read; missing from a saved run. */
  found?: Found[] | null;
  /** Routes that are in the code and could not be read. Missing from a saved run. */
  notRead?: { file: string; line: number; message: string }[];
  proposals: Proposal[];
};
/** Where it is and what kind. The value is never sent here. */
export type PossibleSecret = {
  id: number;
  file: string;
  line: number;
  type: string;
  canClear: boolean;
  cleared: boolean;
  /** In a test file, by a fixed rule about its name and folder. */
  inTest: boolean;
};
/** What an analysis would read, and whether a worker is there to run it (analysis-jobs.ts). */
export type Setup = {
  source: CodeSource | null;
  worker: { modelId: string; modelGrade: string } | null;
  /** Where the worker sends the code, and what to tell the developer about it. */
  service: { name: string; notice: readonly string[]; link?: string } | null;
  /** Who agreed to that. Null when somebody still has to. */
  agreed: { service: string; by: string; at: string } | null;
};
export type SavedRun = { savedAt: string; project: string; analysis: Analysis };

/** An analysis that a secret stopped, and a tool with a problem, must not be called the same. */
export const STATUSES: Record<string, string> = {
  submitted: "Waiting to start",
  running: "Running",
  ready_for_review: "Ready for review",
  incomplete: "Incomplete",
  failed: "Failed",
  blocked: "Stopped: possible secret",
  not_supported: "Not supported yet",
  no_routes: "No routes found",
};
export const isUnfinished = (a: Analysis) => a.status === "running" || a.status === "submitted";
/** No route was read, so there is nothing to do here. That is not a failure. */
export const nothingBroke = (a: Analysis) => a.status === "not_supported" || a.status === "no_routes";
export const when = (iso: string) => new Date(iso).toLocaleString();

/** Which analysis this is, and what it read. */
export const sourceLine = (a: Analysis, isSaved = false) =>
  `${isSaved ? "Saved copy of run" : "Analysis"} ${a.number}, ${when(a.createdAt)}. Read ` +
  `${a.sourceRepository ? `${a.sourceRepository}, ` : ""}${a.sourceSubpath || "the whole repository"}` +
  `${a.commitSha ? ` at commit ${a.commitSha.slice(0, 7)}` : ""}.`;

export const NO_WORKER =
  "No analysis worker is running, so this would only wait. Start one with: pnpm dev:worker";
export const DEMO_LABEL = "demo – not evidence";

/**
 * Everything is labelled a demo unless the record says "evidence" outright. A missing or
 * unfamiliar grade is not proof of anything, so it gets the label too.
 */
export const isDemo = (a: Pick<Analysis, "modelGrade">) => a.modelGrade !== "evidence";

/** Blocking first, whatever order they arrived in: those stop a tool from being approved. */
export const blockingFirst = (findings: Finding[]) =>
  [...findings].sort((a, b) => Number(b.level === "blocking") - Number(a.level === "blocking"));

export type Input = { name: string; type: string; required: boolean };
/**
 * The top-level inputs of a JSON Schema. A model drafted it and our checks do not require the
 * shape, so names without a usable form are reported as that. Saying "none" would hide them.
 */
export function inputs(schema: unknown): { usable: Input[]; unusable: string[] } {
  const s = schema as { properties?: unknown; required?: unknown } | null;
  if (!s || typeof s !== "object") return { usable: [], unusable: [] };
  if (!s.properties || typeof s.properties !== "object") {
    return { usable: [], unusable: Object.keys(s).filter((k) => k !== "type" && k !== "required") };
  }
  const required = Array.isArray(s.required) ? s.required : [];
  const usable = Object.entries(s.properties).map(([name, p]) => ({
    name,
    type: typeof p?.type === "string" ? p.type : "any",
    required: required.includes(name),
  }));
  return { usable, unusable: [] };
}
