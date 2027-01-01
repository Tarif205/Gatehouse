/**
 * DEV-ONLY. The customer's side of the MCP link: what any AI assistant does to use the tools.
 *
 * It talks to the real tool runtime over HTTP and decides nothing. Whatever it is refused, the
 * runtime refused. Its pass comes from signing in (sign-in.ts).
 */
if (process.env.NODE_ENV === "production") {
  throw new Error("The demo assistant must never run in production.");
}

/** The pass does not count any more, for example because the connection was ended. */
export class NotSignedIn extends Error {}

const VERSION = "2026-07-28";

export type Tool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  /** Says when a tool is Gatehouse's own and not the app's. */
  _meta?: Record<string, unknown>;
};
export type Question = {
  key: string;
  message: string;
  /** Sealed by the runtime. It goes back with the answer, unread. */
  state: string;
  /** The answers the runtime will accept, with what a person reads on each. */
  options: { label: string; content: Record<string, unknown> | null }[];
};
export type Reply = { kind: "answer"; ok: boolean; text: string } | { kind: "question"; question: Question };

type Wire = {
  error?: { message?: string } | string;
  result?: {
    tools?: Tool[];
    isError?: boolean;
    content?: { text?: string }[];
    resultType?: string;
    requestState?: string;
    inputRequests?: Record<string, { params?: { message?: string; requestedSchema?: Schema } }>;
  };
};
type Schema = {
  properties?: Record<string, { type?: string; oneOf?: { const: string; title: string }[] }>;
};

async function send(
  runtimeUrl: string,
  app: string,
  pass: string,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
): Promise<NonNullable<Wire["result"]>> {
  const res = await fetch(`${runtimeUrl}/${encodeURIComponent(app)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${pass}`,
      "mcp-protocol-version": VERSION,
      "mcp-method": method,
      ...(params.name ? { "mcp-name": String(params.name) } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "gatehouse-demo-assistant", version: "0.0.0" },
          // "I can put a question to the person": without it, a risky action is only refused.
          "io.modelcontextprotocol/clientCapabilities": { elicitation: { create: {} } },
        },
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401) throw new NotSignedIn();
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const body = JSON.parse(line ? line.slice(5) : text) as Wire;
  if (!body.result) {
    const why = typeof body.error === "string" ? body.error : body.error?.message;
    throw new Error(why ?? `the tool runtime answered ${res.status}`);
  }
  return body.result;
}

/** The tools this customer may use right now. */
export async function listTools(runtimeUrl: string, app: string, pass: string): Promise<Tool[]> {
  return (await send(runtimeUrl, app, pass, "tools/list", {})).tools ?? [];
}

export async function callTool(
  runtimeUrl: string,
  app: string,
  pass: string,
  call: { tool: string; args: Record<string, unknown> },
  answer?: { key: string; state: string; content: Record<string, unknown> | null },
): Promise<Reply> {
  const result = await send(runtimeUrl, app, pass, "tools/call", {
    name: call.tool,
    arguments: call.args,
    ...(answer && {
      requestState: answer.state,
      inputResponses: {
        [answer.key]: answer.content ? { action: "accept", content: answer.content } : { action: "decline" },
      },
    }),
  });
  const [asked] = Object.entries(result.inputRequests ?? {});
  if (result.resultType === "input_required" && asked) {
    const [key, request] = asked;
    return {
      kind: "question",
      question: {
        key,
        message: request.params?.message ?? "",
        state: result.requestState ?? "",
        options: options(request.params?.requestedSchema),
      },
    };
  }
  return {
    kind: "answer",
    ok: !result.isError,
    text: (result.content ?? []).map((c) => c.text ?? "").join("\n"),
  };
}

/** The runtime asks for one yes, or for one choice of several. */
function options(schema: Schema | undefined): Question["options"] {
  const [field] = Object.entries(schema?.properties ?? {});
  const no = { label: "No, don't", content: null };
  if (!field) return [no];
  const [name, value] = field;
  if (value.type === "boolean") return [{ label: "Yes, do it", content: { [name]: true } }, no];
  return [...(value.oneOf ?? []).map((o) => ({ label: o.title, content: { [name]: o.const } })), no];
}
