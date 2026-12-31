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
