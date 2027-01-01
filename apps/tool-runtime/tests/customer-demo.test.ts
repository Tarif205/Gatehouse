/**
 * The demo assistants behind the Customer demo page, against the real thing.
 *
 * The assistants, the tool runtime, the developer API and HelpDesk all run and talk over HTTP. Only
 * the AI model is replaced, by one that says what a test tells it to.
 *
 * What these tests prove:
 *   - Alice's calls work, Bob is refused where he has no access, and the app never hears of it
 *   - a risky action asks first, a no does nothing, and only the person can say yes
 *   - an AI model is offered only the tools its customer may use, and picking another gets it nowhere
 *   - the page acts only as the two who signed in, and only from the page itself
 *   - signing in goes the real way, and ends when somebody ends it
 *   - what is shown as the result is what the product recorded
 */
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { type AskModel, groq, MODEL } from "../../../fixtures/assistant/src/model.js";
import { createAssistant, type Step } from "../../../fixtures/assistant/src/server.js";
import type { Passes } from "../../../fixtures/assistant/src/sign-in.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { buildNodeServer } from "../src/server.js";
import {
  HELPDESK_PORT,
  hd,
  REQUEST_HANDLER_PORT,
  runtime,
  sara,
  startHelpDesk,
  startRequestHandler,
} from "./helpers.js";
import { signedInAs, signedInFetch } from "../../request-handler/tests/signed-in.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

let helpdesk: ChildProcess;
let handler: ChildProcess;
let rt: ReturnType<typeof runtime>;
let runtimeServer: Server;
const servers: Server[] = [];

async function open(server: Server): Promise<string> {
  servers.push(server.listen(0, "127.0.0.1"));
  await new Promise((r) => server.once("listening", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
let runtimeUrl: string;
const WEBSITE = "http://127.0.0.1:5173";
const PEOPLE: Record<string, string> = { first: "alice", second: "bob" };
/** Alice and Bob, signed in already. How that goes is in customer-sign-in.test.ts. */
const both = {
  of: async (app: string, slot: string) => {
    const customerId = PEOPLE[slot] as string;
    return { customerId, pass: await mintPass(customerId, app) };
  },
} as Passes;
const start = (ask?: AskModel, at = runtimeUrl, passes = both) =>
  open(
    createAssistant({
      runtimeUrl: at,
      accessUrl: `http://localhost:${REQUEST_HANDLER_PORT}`,
      website: WEBSITE,
      passes,
      ask,
    }),
  );
const slotOf = (customer: string) =>
  customer === "alice" ? "first" : customer === "bob" ? "second" : customer;
let url: string;

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  handler = await startRequestHandler();
  rt = runtime();
  runtimeServer = buildNodeServer(rt.fetchHandler);
  runtimeUrl = await open(runtimeServer);
  url = await start();
});
afterAll(async () => {
  await seed();
  for (const s of servers) s.close();
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
  handler.kill();
});
beforeEach(async () => {
  await hd.reset();
  await seed();
});
afterEach(() => vi.unstubAllGlobals());

async function post<T = Step>(path: string, body: object, base = url) {
  const res = await fetch(`${base}/demo/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app: "helpdesk", ...body }),
  });
  return { status: res.status, body: (await res.json()) as T & { error?: string } };
}
const call = async (customer: string, tool: string, args: object = {}, more: object = {}) =>
  (await post("call", { slot: slotOf(customer), tool, args, ...more })).body;
const tickets = async () => (await hd.tickets()) as { id: number; owner: string; closed?: boolean }[];
const yes = (step: Step, at = 0) => ({
  answer: {
    key: step.question?.key,
    state: step.question?.state,
    content: step.question?.options[at]?.content,
  },
});

describe("a tool the person picked", () => {
  it("1. works for Alice, and is refused for Bob without the app hearing of it", async () => {
    const made = await call("alice", "create_ticket", { title: "Printer on fire" });
    expect(made).toMatchObject({ chosenBy: null, recorded: { outcome: "success", appCalled: true } });
    expect(JSON.parse(made.text)).toMatchObject({ title: "Printer on fire", owner: "alice" });

    await hd.clearLog();
    const refused = await call("bob", "create_ticket", { title: "Mine too" });
    expect(refused).toMatchObject({ recorded: { outcome: "refused", appCalled: false } });
    expect(refused.question).toBeUndefined();
    expect(await hd.requests()).toEqual([]);
    expect(await tickets()).toHaveLength(1);
  });

  it("2. shows each customer only their own", async () => {
    await call("alice", "create_ticket", { title: "Private" });
    expect((await call("alice", "list_my_tickets")).text).toContain("Private");
    const bobs = await call("bob", "list_my_tickets");
    expect(bobs.recorded).toEqual({ outcome: "success", appCalled: true });
    expect(JSON.parse(bobs.text)).toEqual([]);
  });

  it("3. a risky action asks first, with what will happen, and acts only on a yes", async () => {
    const { id } = JSON.parse((await call("alice", "create_ticket", { title: "Close me" })).text);
    await hd.clearLog();
    const asked = await call("alice", "close_my_ticket", { ticketId: id });
    expect(asked.question?.message).toContain(`ticketId: ${id}`);
    expect(asked.question?.options.map((o) => o.label)).toEqual(["Yes, do it", "No, don't"]);
    expect(await hd.requests()).toEqual([]);

    const declined = await call("alice", "close_my_ticket", { ticketId: id }, yes(asked, 1));
    expect(declined.recorded?.appCalled).toBe(false);
    expect((await tickets())[0]?.closed).toBeFalsy();

    const done = await call("alice", "close_my_ticket", { ticketId: id }, yes(asked));
    expect(done.recorded).toEqual({ outcome: "success", appCalled: true });
    expect((await tickets())[0]?.closed).toBe(true);
  });

  it("4. access given or taken away counts from the next call and shows in the list", async () => {
    const may = async (customer: string) => {
      const state = (await (await fetch(`${url}/demo/state?app=helpdesk`)).json()) as {
        model: string | null;
        customers: { id: string; tools: { name: string }[] }[];
      };
      expect(state.model).toBeNull();
      return state.customers.find((c) => c.id === customer)?.tools.map((t) => t.name);
    };
    expect(await may("alice")).toContain("create_ticket");
    expect(await may("bob")).toEqual(["list_my_tickets"]);
    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
    });
    expect(await may("alice")).not.toContain("create_ticket");
    expect((await call("alice", "create_ticket", { title: "x" })).recorded?.outcome).toBe("refused");
  });

  it("5. can only be one of the two, and only from a page that sends JSON", async () => {
    expect((await post("call", { slot: "alice", tool: "list_my_tickets", args: {} })).status).toBe(422);
    const form = await fetch(`${url}/demo/call`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({
        app: "helpdesk",
        slot: "first",
        tool: "create_ticket",
        args: { title: "x" },
      }),
    });
    expect(form.status).toBe(415);
    expect((await post("call", { app: "../admin", slot: "first", tool: "x", args: {} })).status).toBe(422);
    expect(await tickets()).toEqual([]);
  });

  it("5b. only for the developer whose project it is, so nothing is called for anybody else", async () => {
    expect((await fetch(`${url}/demo/state?app=helpdesk`)).status).toBe(200); // now it has an owner
    const sql = rt.sql as unknown as Parameters<typeof signedInAs>[0];
    const other = await signedInAs(sql, "omar", "http://demo-test");
    for (const [cookie, status] of [
      ["", 401],
      [other, 404],
    ] as const) {
      const as = { headers: { "content-type": "application/json", cookie } };
      const state = await globalThis.fetch(`${url}/demo/state?app=helpdesk`, as);
      expect(state.status).toBe(status);
      const body = { app: "helpdesk", slot: "first", tool: "create_ticket", args: { title: "x" } };
      const made = await globalThis.fetch(`${url}/demo/call`, {
        ...as,
        method: "POST",
        body: JSON.stringify(body),
      });
      expect(made.status).toBe(status);
    }
    expect(await tickets()).toEqual([]);
    await rt.sql`delete from developer where issuer = 'http://demo-test'`;
  });

  it("6. says plainly that the runtime is not running, or that there is no AI", async () => {
    const lost = await start(undefined, "http://127.0.0.1:9");
    expect((await post("call", { slot: "first", tool: "x", args: {} }, lost)).status).toBe(502);
    const none = await post("ask", { slot: "first", message: "hello" });
    expect(none).toMatchObject({ status: 409, body: { error: expect.stringContaining("No AI model") } });
  });

  it("15. shows only this customer's own, new record, and says nothing when there is none", async () => {
    const row = (customer_id: string, tool_name: string, minutesAgo: number) => ({
      customer_id,
      tool_name,
      outcome: "success",
      app_called: true,
      created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    });
    let calls = [row("bob", "list_my_tickets", 0), row("alice", "create_ticket", 0)];
    const records = createServer((_req, res) => res.end(JSON.stringify({ calls })));
    const at = await open(
      createAssistant({ runtimeUrl, accessUrl: await open(records), website: WEBSITE, passes: both }),
    );
    const list = async () =>
      (await post("call", { slot: "first", tool: "list_my_tickets", args: {} }, at)).body.recorded;
    expect(await list()).toBeNull();
    calls = [row("alice", "list_my_tickets", 5)];
    expect(await list()).toBeNull();
    calls = [row("alice", "list_my_tickets", 0)];
    expect(await list()).toEqual({ outcome: "success", appCalled: true });
  });
});

describe("their own words, through an AI model", () => {
  type Asked = Parameters<AskModel>[0];
  type Next = Awaited<ReturnType<AskModel>>;
  /** Says these things in order, and keeps what it was asked. */
  const model = (...next: Next[]) => {
    const asked: Asked[] = [];
    const ask: AskModel = async (q) => {
      asked.push({ ...q, history: [...q.history] });
      return next[Math.min(asked.length, next.length) - 1] as Next;
    };
    return { ask, asked };
  };
  const say = (text: string): Next => ({ kind: "say", text });
  const use = (tool: string, args: Record<string, unknown> = {}): Next => ({ kind: "call", tool, args });
  const talk = async (m: { ask: AskModel }, customer: string, message = "please") =>
    await post<{ steps: Step[]; text: string | null }>(
      "ask",
      { slot: slotOf(customer), message },
      await start(m.ask),
    );

  it("7. the model picks, the runtime acts, and the model reads the answer", async () => {
    const m = model(use("create_ticket", { title: "From words" }), say("I made it."));
    const { body } = await talk(m, "alice", "my printer is on fire");
    expect(body.text).toBe("I made it.");
    expect(body.steps).toMatchObject([
      { tool: "create_ticket", chosenBy: MODEL, recorded: { outcome: "success", appCalled: true } },
    ]);
    expect(m.asked[0]?.message).toBe("my printer is on fire");
    expect(m.asked[1]?.history[0]?.result).toContain("From words");
  });

  it("8. it is offered only what its customer may use, and picking another gets it nowhere", async () => {
    const m = model(use("create_ticket", { title: "x" }), say("It was refused."));
    const { body } = await talk(m, "bob");
    expect(m.asked[0]?.tools.map((t) => t.name)).toEqual(["list_my_tickets"]);
    expect(body.steps[0]?.recorded).toEqual({ outcome: "refused", appCalled: false });
    expect(await tickets()).toEqual([]);
  });

  it("9. a question goes to the person: the model is not asked again and cannot say yes", async () => {
    const { id } = JSON.parse((await call("alice", "create_ticket", { title: "Close me" })).text);
    const m = model(
      use("close_my_ticket", { ticketId: id }),
      use("close_my_ticket", { ticketId: id, confirm: true }),
    );
    const { body } = await talk(m, "alice");
    expect(m.asked).toHaveLength(1);
    expect(body.text).toBeNull();
    expect(body.steps[0]?.question).toBeDefined();
    expect((await tickets())[0]?.closed).toBeFalsy();
  });

  it("10. it cannot go on for ever", async () => {
    const m = model(use("list_my_tickets"), use("list_my_tickets"), use("list_my_tickets"), say("Enough."));
    const { body } = await talk(m, "alice");
    expect(m.asked.map((q) => q.mayCall)).toEqual([true, true, true, false]);
    expect(body.steps).toHaveLength(3);
  });

  it("11. an empty or endless message is not sent to anybody", async () => {
    const m = model(say("hi"));
    expect((await talk(m, "alice", " ")).status).toBe(422);
    expect((await talk(m, "alice", "x".repeat(501))).status).toBe(422);
    expect(m.asked).toEqual([]);
  });
});

describe("the free model's side", () => {
  const ask = (reply: () => Response, q: Partial<Parameters<AskModel>[0]> = {}) => {
    const sent: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return reply();
    });
    const tools = [
      { name: "a_tool", description: "Does it", inputSchema: { type: "object", properties: {} } },
    ];
    const result = groq("the-key")({
      customer: "alice",
      message: "hello",
      tools,
      history: [],
      mayCall: true,
      ...q,
    });
    return { result, body: () => JSON.parse(String(sent[0]?.init.body)) };
  };
  const said = (message: object) => () => Response.json({ choices: [{ message }] });

  it("12. sends the words and the tools, and never who the customer is", async () => {
    const { result, body } = ask(said({ content: " Hi. " }));
    expect(await result).toEqual({ kind: "say", text: "Hi." });
    expect(body()).toMatchObject({
      model: MODEL,
      tool_choice: "auto",
      tools: [{ function: { name: "a_tool" } }],
    });
    expect(JSON.stringify(body())).not.toContain("alice");
    const last = ask(said({ content: "x" }), { mayCall: false });
    await last.result;
    expect(last.body().tool_choice).toBe("none");
  });

  it("13. reads one call, and refuses one it cannot read", async () => {
    const calls = (args: string) => said({ tool_calls: [{ function: { name: "a_tool", arguments: args } }] });
    expect(await ask(calls('{"id":1}')).result).toEqual({ kind: "call", tool: "a_tool", args: { id: 1 } });
    await expect(ask(calls("{id")).result).rejects.toThrow("nobody can read");
  });

  it("14. says when the free limit is reached, and never repeats what the provider said", async () => {
    await expect(ask(() => new Response("x", { status: 429 })).result).rejects.toThrow("reached its limit");
    const broken = ask(() => new Response("bad key the-key", { status: 401 })).result;
    await expect(broken).rejects.toThrow("could not answer (401)");
    await expect(broken).rejects.not.toThrow("the-key");
  });
});
