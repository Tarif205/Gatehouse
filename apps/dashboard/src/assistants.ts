/** The shapes the demo assistants return (fixtures/assistant). They exist only locally. */
export type AssistantTool = {
  name: string;
  description?: string;
  inputSchema: unknown;
  _meta?: Record<string, unknown>;
};
/** Gatehouse's own tool, for a customer who may use nothing yet. */
export const isBuiltIn = (t: AssistantTool) => t._meta?.["com.gatehouse/built-in"] === true;
export type Question = {
  key: string;
  message: string;
  state: string;
  options: { label: string; content: Record<string, unknown> | null }[];
};
export type Step = {
  tool: string;
  args: Record<string, unknown>;
  chosenBy: string | null;
  text: string;
  recorded: { outcome: string; appCalled: boolean } | null;
  question?: Question;
};
/** One of the two places on the page. `id` is who signed in there, or null. */
export type DemoCustomer = { slot: string; id: string | null; tools: AssistantTool[] };
export type DemoState = { model: string | null; customers: DemoCustomer[] };

export async function assistant<T>(path: string, body?: object): Promise<T> {
  let r: Response;
  try {
    r = await fetch(
      "/demo/" + path,
      body && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  } catch {
    throw Error(NOT_RUNNING);
  }
  // A proxy with nobody behind it answers without JSON.
  const data = await r.json().catch(() => null);
  if (!data) throw Error(NOT_RUNNING);
  if (!r.ok) throw Error(data.error || "Request failed");
  return data;
}
export const NOT_RUNNING = "The demo assistants are not running. Start everything with: pnpm start:demo";

/** The words for what the product recorded. Anything unfamiliar is shown as it is. */
export function verdict(step: Step): { label: string; tone: string } {
  if (step.question) return { label: "Waiting for a yes", tone: "warning" };
  const outcome = step.recorded?.outcome;
  switch (outcome) {
    case "success":
      return { label: "Done", tone: "success" };
    case "repeat":
      return { label: "Already done, not repeated", tone: "" };
    case "refused":
      return { label: "Refused by Gatehouse", tone: "refused" };
    case "app_error":
      return { label: "Refused by the app", tone: "refused" };
    case undefined:
      return { label: "Not recorded", tone: "" };
    default:
      return { label: outcome.replaceAll("_", " "), tone: "warning" };
  }
}

type Field = { name: string; type: string; required: boolean };
/**
 * What was typed, in the types the tool asks for. An empty optional field is left out. A value
 * that does not fit is sent as typed: refusing it is the runtime's job, and seeing that is the point.
 */
export function toArgs(fields: Field[], form: FormData): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const f of fields) {
    const raw = String(form.get("arg:" + f.name) ?? "").trim();
    if (raw === "") continue;
    const number = (f.type === "integer" || f.type === "number") && !Number.isNaN(Number(raw));
    args[f.name] = number ? Number(raw) : f.type === "boolean" ? raw === "true" : raw;
  }
  return args;
}

/** An app's answer as rows to read, or null when it is not a record or a list of records. */
export function rows(text: string): [string, string][][] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((v) => typeof v === "object" && v !== null && !Array.isArray(v))) return null;
  return list.map((v) =>
    Object.entries(v as object)
      .filter(([, x]) => x !== null && x !== "")
      .map(([k, x]) => [k, typeof x === "object" ? JSON.stringify(x) : String(x)]),
  );
}
