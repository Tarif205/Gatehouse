/** The shapes GET /projects/:slug/analyses/:number/review returns. The request handler owns them (reviewing.ts). */
export type Identity =
  | { type: "signed_token"; header: string; audience: string; ttlSeconds: number }
  | { type: "forwarded_token"; header: string; scheme: string }
  | { type: "header"; name: string };
export type ReviewedTool = {
  proposalId: string;
  status: string;
  /** Why this can never be a tool, such as a sign-in route. Also the first of `locks`. */
  notSuitable: string | null;
  /** Why approval is locked, whatever is edited. */
  locks: string[];
  /** What has to be answered in the form first. Empty when a tick alone is enough. */
  open: string[];
  /** From a fixed rule, never from the AI. */
  risk: { level: "low" | "medium" | "high"; why: string };
  /** Beside the version that is live now. */
  comparison: "new" | "changed" | "unchanged";
  /** The live tool on the same route under another name. For its customers this is a new tool. */
  insteadOf: string | null;
  /** From the live tool to this one. */
  differences: { what: string; before: string; after: string }[];
  /** The live tool's words, when nothing else is different, not even the code. */
  liveWording: { toolName: string; effect: string; description: string; inputSchema: unknown } | null;
  /** Who put those back last. */
  wordingKept: { by: string; at: string } | null;
  /** The parts of its address that are filled in for each call. */
  addressInputs: string[];
  /** The one of those that says who the customer is. Only the customer's pass can fill it in. */
  customerInAddress: string | null;
  tool: {
    toolName: string;
    description: string;
    effect: string;
    inputSchema: unknown;
    needsConfirmation: boolean;
    safeToRepeat: boolean;
  };
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
};
/** What an analysis knows about a tool that is live now (changes.ts in the request handler). */
export type Fate =
  | { kind: "proposed"; as: string }
  | { kind: "not_done" }
  | { kind: "no_tool"; why: string }
  | { kind: "gone" }
  | { kind: "unsure"; why: string };
export type Review = {
  version: { id: string; number: number; status: string } | null;
  /** Whether somebody chose how the app learns who the customer is. Nothing is published before. */
  identityChosen: boolean;
  /** What publishing replaces. Null when nothing is live. */
  live: {
    id: string;
    number: number;
    toolNames: string[];
    tools: { toolName: string; fate: Fate }[];
    /** Analyzed from the same code as the live version. */
    sameCode: boolean;
  } | null;
  tools: ReviewedTool[];
};
/** The one Publish button. Each tool goes along as it was on the screen, so nothing else can go live. */
export type PublishBody = {
  publishedBy: string;
  ticked: { proposalId: string; tool: ReviewedTool["tool"] }[];
  comparedWith: string | null;
  confirmedChanges: string[];
  takenAway: string[];
};

/** Puts the words of the live tool back on this one. */
export type KeepWordingBody = { keptBy: string; comparedWith: string };

export type DecisionBody = { decision: string; decidedBy: string; [field: string]: unknown };

/**
 * The form as the request the server expects. It throws a sentence for the developer when an
 * answer is missing or the inputs are not JSON; every other rule is the server's.
 */
export function approval(form: FormData) {
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const yesNo = (name: string, question: string) => {
    const value = text(name);
    if (value !== "yes" && value !== "no") throw Error(`Choose an answer for "${question}".`);
    return value === "yes";
  };
  let inputSchema: unknown;
  try {
    inputSchema = JSON.parse(text("inputs"));
  } catch {
    throw Error("The inputs are not valid JSON. Check for a missing comma, quote or bracket.");
  }
  return {
    decision: "approve" as const,
    decidedBy: text("actor"),
    tool: {
      toolName: text("name"),
      description: text("description"),
      effect: text("effect"),
      inputSchema,
      needsConfirmation: yesNo("confirm", "Ask the customer first?"),
      safeToRepeat: yesNo("repeat", "Safe to do twice?"),
    },
    ...(form.get("ownership") !== null && { ownershipChecked: true }),
    ...(form.get("fillFromPass") !== null && { fillFromPass: true }),
  };
}
