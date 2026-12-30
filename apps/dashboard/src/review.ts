/** The shapes GET /projects/:slug/analyses/:number/review returns. The request handler owns them (reviewing.ts). */
export type Identity =
  | { type: "signed_token"; header: string; audience: string; ttlSeconds: number }
  | { type: "forwarded_token"; header: string; scheme: string }
  | { type: "header"; name: string };
export type ReviewedTool = {
  proposalId: string;
  status: string;
  /** Why approval is locked, whatever is edited. */
  locks: string[];
  /** The parts of its address that are filled in for each call. */
  addressInputs: string[];
  tool: {
    toolName: string;
    description: string;
    effect: string;
    inputSchema: unknown;
    needsConfirmation: boolean;
    safeToRepeat: boolean;
  };
  identity: Identity | null;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
};
export type Review = {
  version: { id: string; number: number; status: string } | null;
  suggestedIdentity: Identity | null;
  tools: ReviewedTool[];
};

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
  const identity: Identity =
    text("identity") === "forwarded_token"
      ? { type: "forwarded_token", header: text("header"), scheme: "Bearer" }
      : { type: "signed_token", header: text("header"), audience: text("audience"), ttlSeconds: 60 };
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
    identity,
    ...(form.get("ownership") !== null && { ownershipChecked: true }),
  };
}
