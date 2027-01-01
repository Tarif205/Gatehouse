/**
 * ============================================================================
 *  DEV-ONLY - NOT PART OF THE PRODUCT
 * ============================================================================
 * The two assistants on the dashboard's Customer demo page.
 *
 * In real life Alice and Bob each use their own AI assistant, somewhere else, after signing in.
 * This stands in for both. It has no rights of its own: every call goes through the real tool
 * runtime with that customer's pass, and gets the same answers any assistant would.
 *
 * Only the developer who owns the project can use it: each request is checked with the product's own
 * API, with the sign-in of the person who sent it.
 *
 *   POST /demo/call  a tool the person picked. No AI is involved.
 *   POST /demo/ask   their own words. A free AI model picks the tool, when a key is set.
 *
 * What this does NOT prove: that a customer signed in, or how a real assistant would behave.
 * ============================================================================
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { type AskModel, groq, MODEL } from "./model.js";
import { Refused } from "./refused.js";
import { callTool, listTools, type Question, type Reply, type Tool } from "./runtime-client.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("The demo assistant must never run in production.");
}

/** Made-up people. Nobody else can be impersonated here, even locally. */
export const CUSTOMERS = ["alice", "bob"] as const;
type Customer = (typeof CUSTOMERS)[number];

/** What the product itself wrote down about a call, so the page shows a record and not a guess. */
export type Recorded = { outcome: string; appCalled: boolean } | null;
export type Step = {
  tool: string;
  args: Record<string, unknown>;
  /** The model that chose this call, or null when the person picked it. */
  chosenBy: string | null;
  text: string;
  recorded: Recorded;
  question?: Question;
};

const MAX_CALLS = 3;
const TOO_LONG = 500;

export function createAssistant(opts: { runtimeUrl: string; accessUrl: string; ask?: AskModel }) {
  const fromApi = (app: string, page: string, cookie: string) =>
    fetch(`${opts.accessUrl}/projects/${encodeURIComponent(app)}/${page}`, { headers: { cookie } });

  /** The app that was named, when the person who asks owns it. The product's API decides that. */
  async function ownApp(raw: unknown, cookie: string): Promise<string> {
    const app = appName(raw);
    const res = await fromApi(app, "settings", cookie);
    if (res.ok) return app;
    const { error } = (await res.json()) as { error: string };
    throw new Refused(res.status, error);
  }

  /** What the product recorded for the call just made, read back from its own API. */
  async function recorded(
    app: string,
    customer: string,
    tool: string,
    since: number,
    cookie: string,
  ): Promise<Recorded> {
    try {
      const res = await fromApi(app, "dashboard", cookie);
      const { calls } = (await res.json()) as {
        calls: {
          customer_id: string;
          tool_name: string;
          outcome: string;
          app_called: boolean;
          created_at: string;
        }[];
      };
      const call = calls.find(
        (c) => c.customer_id === customer && c.tool_name === tool && Date.parse(c.created_at) >= since - 1000,
      );
      return call ? { outcome: call.outcome, appCalled: call.app_called } : null;
    } catch {
      return null; // unknown, and shown as unknown
    }
  }

  async function run(
    cookie: string,
    app: string,
    customer: Customer,
    call: { tool: string; args: Record<string, unknown> },
    chosenBy: string | null,
    answer?: Parameters<typeof callTool>[4],
  ): Promise<Step> {
    const since = Date.now();
    const reply: Reply = await callTool(opts.runtimeUrl, app, customer, call, answer);
    const step = { ...call, chosenBy, recorded: await recorded(app, customer, call.tool, since, cookie) };
    return reply.kind === "question"
      ? { ...step, text: "", question: reply.question }
      : { ...step, text: reply.text };
  }

  async function ask(cookie: string, app: string, customer: Customer, message: string) {
    if (!opts.ask) throw new Refused(409, "No AI model is set up here. Pick a tool instead.");
    const tools = await listTools(opts.runtimeUrl, app, customer);
    const steps: Step[] = [];
    const history: Parameters<AskModel>[0]["history"] = [];
    for (;;) {
      const next = await opts.ask({ customer, message, tools, history, mayCall: steps.length < MAX_CALLS });
      if (next.kind === "say") return { steps, text: next.text };
      const step = await run(cookie, app, customer, next, MODEL);
      steps.push(step);
      // A question is for the person. The model is not told it was asked, and cannot answer it.
      if (step.question) return { steps, text: null };
      history.push({ tool: next.tool, args: next.args, result: step.text });
    }
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname === "/health") return json(res, 200, { ok: true });
      const cookie = req.headers.cookie ?? "";
      if (req.method === "GET" && url.pathname === "/demo/state") {
        const app = await ownApp(url.searchParams.get("app"), cookie);
        const customers = await Promise.all(
          CUSTOMERS.map(async (id) => ({ id, tools: await listTools(opts.runtimeUrl, app, id) })),
        );
        return json(res, 200, { model: opts.ask ? MODEL : null, customers: customers satisfies State[] });
      }
      if (req.method !== "POST") return json(res, 404, { error: "not found" });

      const body = await readJson(req);
      const app = await ownApp(body.app, cookie);
      const customer = CUSTOMERS.find((c) => c === body.customer);
      if (!customer) throw new Refused(422, "the customer must be alice or bob");
      if (url.pathname === "/demo/call") {
        if (typeof body.tool !== "string" || !isObject(body.args)) throw new Refused(422, "pick a tool");
        const answer = isObject(body.answer) ? (body.answer as Parameters<typeof callTool>[4]) : undefined;
        const chosenBy = body.chosenBy === MODEL ? MODEL : null;
        return json(
          res,
          200,
          await run(cookie, app, customer, { tool: body.tool, args: body.args }, chosenBy, answer),
        );
      }
      if (url.pathname === "/demo/ask") {
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message || message.length > TOO_LONG)
          throw new Refused(422, `write 1 to ${TOO_LONG} characters`);
        return json(res, 200, await ask(cookie, app, customer, message));
      }
      return json(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof Refused) return json(res, err.status, { error: err.message });
      const refused = (err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED";
      return json(res, 502, {
        error: refused
          ? "A part of Gatehouse is not running. Start everything with: pnpm start:demo"
          : (err as Error).message,
      });
    }
  });
}
type State = { id: Customer; tools: Tool[] };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function appName(raw: unknown): string {
  if (typeof raw === "string" && /^[a-z0-9][a-z0-9_-]*$/i.test(raw)) return raw;
  throw new Refused(422, "name the app");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  // Another website can post a form here without asking, but not JSON.
  if (req.headers["content-type"] !== "application/json") throw new Refused(415, "send JSON");
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 100_000) throw new Refused(413, "too long");
  }
  try {
    const body: unknown = JSON.parse(raw);
    if (isObject(body)) return body;
  } catch {}
  throw new Refused(422, "send a JSON object");
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.DEMO_ASSISTANT_PORT ?? 4003);
  const key = process.env.GROQ_API_KEY;
  createAssistant({
    runtimeUrl: `http://127.0.0.1:${process.env.TOOL_RUNTIME_PORT || 8420}`,
    accessUrl: `http://127.0.0.1:${process.env.REQUEST_HANDLER_PORT || 8421}`,
    ask: key ? groq(key) : undefined,
  }).listen(port, "127.0.0.1", () =>
    console.log(`[assistant] demo - not evidence: http://127.0.0.1:${port}, ${key ? MODEL : "no AI model"}`),
  );
}
