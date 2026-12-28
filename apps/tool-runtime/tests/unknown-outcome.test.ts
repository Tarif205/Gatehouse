/**
 * An action that may already have happened is never done again by accident (blueprint 13.1).
 *
 * The app here is a stub with NO duplicate rule of its own, so one action per request it
 * receives: whatever keeps the count at one is ours. Every retry carries a DIFFERENT
 * request ID, because that is what an agent app that does not mark repeats sends.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, callToolModern, runtime } from "./helpers.js";

type Mode = "ok" | "held" | "slow" | "late" | "empty" | "hang" | "drop" | number;
let mode: Mode = "ok";
let acted = 0;
/** The Idempotency-Key of every request the app received. */
let keys: string[] = [];
let onActed: (() => void) | undefined;
/** What a "held" answer waits for. */
let held: Promise<void> = Promise.resolve();
let app: Server;
let rt: ReturnType<typeof runtime>;
let alice: string;
const fingerprintKey = process.env.INPUT_FINGERPRINT_KEY;
let child: ChildProcess | undefined;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };

const TIMEOUT_MS = 500;
const INPUTS = { title: "Once only", description: "x" };
const viaTest = (r: Request) => rt.fetchHandler(r);
const create = (requestId: string, send: (r: Request) => Promise<Response> = viaTest) =>
  callTool(send, { app: "helpdesk", pass: alice, tool: "create_ticket", args: INPUTS, requestId });

type Reply = Awaited<ReturnType<typeof callTool>>;
const text = (r: Reply) =>
  String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");
const json = (r: Reply) => JSON.parse(text(r)) as Record<string, unknown>;
const claims = async () =>
  (await rt.sql`select * from action_claim order by first_sent_at`) as unknown as {
    id: string;
    status: string;
    settled_by: string | null;
    replaced_by: string | null;
    attempt: number;
  }[];
const statuses = async () => (await claims()).map((c) => c.status);

/** The same call from an assistant that can put a question to the person. */
const askable = (more: Partial<Parameters<typeof callToolModern>[1]> = {}) =>
  callToolModern(viaTest, {
    app: "helpdesk",
    pass: alice,
    tool: "create_ticket",
    args: INPUTS,
    canElicit: true,
    ...more,
  });
/** What the person was asked, and the sealed state that goes back with the answer. */
function question(r: Reply, key = "earlier") {
  const res = r.payload?.result as {
    inputRequests?: Record<string, { params: { message: string } }>;
    requestState?: string;
  };
  expect(res?.inputRequests?.[key], `not asked "${key}": ${r.raw}`).toBeDefined();
  return { message: res.inputRequests![key]!.params.message, state: res.requestState! };
}
const choose = (choice: "run_again" | "already_happened", state: string, more = {}) =>
  askable({
    requestState: state,
    inputResponses: { earlier: { action: "accept", content: { choice } } },
    ...more,
  });
/** Leaves one action unknown, and the app healthy again. */
async function leaveUnknown(how: Mode = "hang", requestId = "U-1") {
  mode = how;
  await create(requestId);
  mode = "ok";
  expect(acted).toBe(1);
  expect(await statuses()).toEqual(["unknown"]);
}

beforeAll(async () => {
  app = createServer(async (req, res) => {
    for await (const _ of req); // the whole request arrived...
    keys.push(String(req.headers["idempotency-key"]));
    const id = ++acted; // ...and was acted on, whatever happens to the answer
    onActed?.();
    if (mode === "hang") return;
    if (mode === "drop") return void req.socket.destroy();
    if (mode === "empty") return void res.writeHead(204).end();
    if (typeof mode === "number") return void res.writeHead(mode).end("{}");
    if (mode === "slow") await sleep(300);
    if (mode === "held") await held;
    if (mode === "late") await sleep(TIMEOUT_MS + 700);
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  process.env.APP_CALL_TIMEOUT_MS = String(TIMEOUT_MS);
  await push();
  await seed();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  child?.kill("SIGKILL");
  await rt.close();
  await rt.sql.end();
  app.closeAllConnections();
  app.close();
  process.env.HELPDESK_BASE_URL = before.url;
  if (before.timeout === undefined) delete process.env.APP_CALL_TIMEOUT_MS;
  else process.env.APP_CALL_TIMEOUT_MS = before.timeout;
});

beforeEach(async () => {
  mode = "ok";
  acted = 0;
  keys = [];
  delete process.env.IN_PROGRESS_WAIT_MS;
  process.env.APP_CALL_TIMEOUT_MS = String(TIMEOUT_MS);
  process.env.INPUT_FINGERPRINT_KEY = fingerprintKey;
  onActed = undefined;
  await seed();
});

describe("an action that may have happened is not done again", () => {
  it("1. after a timeout", async () => {
    mode = "hang";
    await create("A-1");
    mode = "ok";
    expect(text(await create("A-2"))).toMatch(/never learned whether it completed/);
    expect(acted).toBe(1);
  });

  it("2. after a dropped connection", async () => {
    mode = "drop";
    await create("B-1");
    mode = "ok";
    expect(text(await create("B-2"))).toMatch(/never learned whether it completed/);
    expect(acted).toBe(1);
  });

  it("3. after the runtime process dies between sending and recording", async () => {
    // A real process, really killed, at the moment the app has acted.
    const port = 4103;
    const root = join(import.meta.dirname, "..", "..", "..");
    child = spawn(
      process.execPath,
      [join(root, "node_modules/tsx/dist/cli.mjs"), join(root, "apps/tool-runtime/src/server.ts")],
      { env: { ...process.env, PORT: undefined, TOOL_RUNTIME_PORT: String(port) }, stdio: "ignore" },
    );
    const overHttp = async (r: Request) =>
      fetch(`http://localhost:${port}${new URL(r.url).pathname}`, {
        method: "POST",
        headers: r.headers,
        body: await r.text(),
      });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      up = await fetch(`http://localhost:${port}/health`).then(
        (r) => r.ok,
        () => false,
      );
      if (!up) await sleep(200);
    }
    expect(up, "the separate runtime process never started").toBe(true);
    const { pid } = child;
    mode = "hang";
    const died = once(child, "exit");
    onActed = () => {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"]);
      else child?.kill("SIGKILL");
    };
    await create("C-1", overHttp).catch(() => undefined);
    expect(acted).toBe(1);
    await died;
    expect(
      await fetch(`http://localhost:${port}/health`).then(
        () => "up",
        () => "down",
      ),
    ).toBe("down");

    onActed = undefined;
    mode = "ok";
    await create("C-2");
    expect(acted).toBe(1);

    // Once its time is up the lost attempt is written down as unknown, and still blocks.
    await rt.sql`update action_claim set deadline_at = now() - interval '1 second'`;
    expect(text(await create("C-3"))).toMatch(/never learned whether it completed/);
    expect(acted).toBe(1);
    const [lost] = await rt.sql`select outcome, app_called from action_record where request_id = 'C-1'`;
    expect(lost).toEqual({ outcome: "outcome_unknown", app_called: true });
  });

  it("4. when two identical requests arrive at once", async () => {
    mode = "slow";
    await Promise.all([create("D-1"), create("D-2")]);
    expect(acted).toBe(1);
  });

  it("5. after a success whose answer was empty", async () => {
    mode = "empty";
    await create("E-1");
    await create("E-2");
    expect(acted).toBe(1);
  });
});

describe("what an answer proves", () => {
  it.each([500, 502, 503, 504])("6. a %i proves nothing, so it blocks", async (status) => {
    await leaveUnknown(status);
    await create("U-2");
    expect(acted).toBe(1);
  });

  it("7. a tool whose app documents its 503 may opt out, for 503 only", async () => {
    await rt.sql`update capability_record set unavailable_means_not_processed = true`;
    mode = 503;
    await create("F-1");
    expect(await statuses()).toEqual(["failed"]);
    mode = "ok";
    await create("F-2");
    expect(acted).toBe(2);

    await seed();
    await rt.sql`update capability_record set unavailable_means_not_processed = true`;
    acted = 0;
    await leaveUnknown(500);
    await create("U-2");
    expect(acted).toBe(1);
  });

  it("8. a refusal, or never connecting, proves it did not happen, so a retry goes through", async () => {
    mode = 422;
    await create("G-1");
    await rt.sql`update project set api_base_url = 'http://localhost:1'`;
    expect(text(await create("G-2"))).toMatch(/Nothing was changed/);
    await rt.sql`update project set api_base_url = ${process.env.HELPDESK_BASE_URL!}`;
    mode = "ok";
    expect(json(await create("G-3"))).toEqual({ id: 2 });
    expect(await statuses()).toEqual(["failed", "released", "done"]);
  });
});

describe("the block", () => {
  it("9. an unknown claim keeps the unique slot exactly like one in progress, and never expires", async () => {
    await leaveUnknown();
    const copy = () => rt.sql`
      insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
        inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, deadline_at)
      select gen_random_uuid()::text, project_slug, customer_id, tool_name, checks, 'other',
        inputs_fingerprint, inputs_fingerprint_key_id, 'other', 'in_progress', now()
      from action_claim limit 1`;
    for (const status of ["in_progress", "unknown"]) {
      await rt.sql`update action_claim set status = ${status}`;
      await expect(copy(), status).rejects.toThrow(/action_claim_open_idx/);
    }

    await rt.sql`update action_claim set first_sent_at = now() - interval '10 years',
      deadline_at = now() - interval '10 years'`;
    await rt.sql`update action_record set created_at = now() - interval '10 years'`;
    await create("U-2");
    expect(acted).toBe(1);
  });

  it("9b. decisions for one customer and tool are made one at a time", async () => {
    // Held here so the order does not depend on luck: nothing may be decided meanwhile.
    const name = JSON.stringify(["gatehouse.action", "helpdesk", "alice", "create_ticket"]);
    let pending: Promise<Reply> | undefined;
    await rt.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
      pending = create("LOCK-1");
      await sleep(400);
      expect(acted).toBe(0);
    });
    await pending;
    expect(acted).toBe(1);
  });

  it("10. a second request waits a limited time, then says so without sending", async () => {
    process.env.IN_PROGRESS_WAIT_MS = "150";
    // The first one cannot finish before the second is answered, however busy this computer is.
    process.env.APP_CALL_TIMEOUT_MS = "20000";
    let release = () => {};
    held = new Promise((done) => {
      release = done;
    });
    mode = "held";
    const first = create("H-1");
    while (acted === 0) await sleep(5);
    const second = await create("H-2");
    release();
    expect(text(second)).toMatch(/still in progress/);
    expect(second.payload?.result).toMatchObject({ isError: true });
    expect(json(await first)).toEqual({ id: 1 });
    expect(acted).toBe(1);
  });

  it("11. a request that waited gets the first one's answer, even with no repeat window", async () => {
    await rt.sql`update capability_record set repeat_window_seconds = 0`;
    mode = "slow";
    const first = create("I-1");
    while (acted === 0) await sleep(5);
    expect(json(await create("I-2"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
    await first;
    // And that second request ID now means the same action, for good.
    expect(json(await create("I-2"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
    expect(acted).toBe(1);
  });

  it("12. after a fingerprint key change, only the same customer and tool are refused", async () => {
    await rt.sql`update access_setting set allowed = true`;
    await leaveUnknown();
    process.env.INPUT_FINGERPRINT_KEY = randomBytes(32).toString("base64url");

    expect(text(await create("K-1"))).toMatch(/never learned/);
    // Other inputs too: under a new key nobody can tell whether they are the same.
    const other = { title: "Something else" };
    expect(text((await askable({ args: other, canElicit: false })) as Reply)).toMatch(/never learned/);
    expect(question(await askable({ args: other })).message).toMatch(/cannot tell whether it was this same/);
    expect(acted).toBe(1);

    const bob = await mintPass("bob", "helpdesk");
    expect(json(await askable({ pass: bob }))).toEqual({ id: 2 });
    const close = { tool: "close_my_ticket", args: { ticketId: 5 } };
    const { state } = question(await askable(close), "confirm");
    const yes = { confirm: { action: "accept", content: { confirm: true } } };
    expect(json(await askable({ ...close, requestState: state, inputResponses: yes }))).toEqual({ id: 3 });
  });

  it("13. nothing is sent when the claim cannot be saved, and the database's words stay inside", async () => {
    await rt.sql`alter table action_claim add constraint test_refuses check (false) not valid`;
    try {
      const said = text(await create("L-1"));
      expect(said).toMatch(/was not sent/);
      expect(said).not.toMatch(/insert|constraint|claim/i);
      expect(acted).toBe(0);
    } finally {
      await rt.sql`alter table action_claim drop constraint test_refuses`;
    }
  });
});

describe("a late answer", () => {
  const settle = () => sleep(1_100);

  it("14. settles its own unknown claim, and later repeats get that answer", async () => {
    mode = "late";
    expect(text(await create("M-1"))).toMatch(/never learned/);
    expect(await statuses()).toEqual(["unknown"]);
    await settle();
    expect((await claims())[0]).toMatchObject({ status: "done", settled_by: "app" });
    const sends = await rt.sql`select outcome, detail from action_record where app_called`;
    expect(sends).toEqual([
      { outcome: "success", detail: "late answer: status 201; first recorded as unknown" },
    ]);
    expect(json(await create("M-2"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
    expect(acted).toBe(1);
  });

  it.each(["already_happened", "run_again"] as const)(
    "15. cannot overwrite a person who said %s",
    async (choice) => {
      mode = "late";
      await create("N-1");
      mode = "ok";
      const { state } = question(await askable());
      await choose(choice, state);
      const before = await claims();
      expect(before[0]).toMatchObject({ status: choice, settled_by: "customer" });
      await settle();
      expect(await claims()).toEqual(before);
      expect(acted).toBe(choice === "run_again" ? 2 : 1);
      const late = await rt.sql`select 1 from action_record
        where detail like 'no answer within%; an answer arrived too late%'`;
      expect(late, "the late answer is not on record").toHaveLength(1);
      const sends = await rt.sql`select 1 from action_record where app_called`;
      expect(sends, "not one record per send").toHaveLength(acted);
    },
  );

  it("16. cannot settle a newer send of the same action", async () => {
    await rt.sql`update capability_record set app_honours_request_id = true, idempotency_window_seconds = 3600`;
    mode = "late";
    await create("O-1");
    mode = "hang";
    await create("O-2");
    expect((await claims())[0]).toMatchObject({ status: "unknown", attempt: 2 });
    await sleep(700);
    expect((await claims())[0]).toMatchObject({ status: "unknown", attempt: 2 });
  });
});

describe("a person decides", () => {
  it("17. is asked with the time and details, and can run it again", async () => {
    await leaveUnknown();
    const { message, state } = question(await askable());
    expect(message).toMatch(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/);
    expect(message).toContain("Once only");
    expect(acted).toBe(1);
    expect(json(await choose("run_again", state))).toEqual({ id: 2 });
    expect(new Set(keys).size, "the app would have returned the old one").toBe(2);
    const [old, next] = await claims();
    expect(old).toMatchObject({ status: "run_again", settled_by: "customer", replaced_by: next?.id });
    expect(next?.status).toBe("done");
  });

  it("18. 'run it again' chosen by two people together acts once", async () => {
    await leaveUnknown();
    const one = question(await askable()).state;
    const two = question(await askable()).state;
    mode = "slow";
    const both = await Promise.all([choose("run_again", one), choose("run_again", two)]);
    expect(acted).toBe(2); // the first send, and one more
    expect(both.map((r) => json(r)).filter((r) => r.alreadyDone)).toHaveLength(1);
  });

  it("19. a used 'run it again' never acts later, whatever became of the action it started", async () => {
    await rt.sql`update capability_record set repeat_window_seconds = 0`;
    await leaveUnknown();
    const { state } = question(await askable());
    mode = 422;
    await choose("run_again", state); // the app says no this time
    mode = "ok";
    expect(text(await choose("run_again", state))).toMatch(/already been used/);
    expect(acted).toBe(2);
  });

  it("20. 'it already happened' sends nothing and lifts the block", async () => {
    await rt.sql`update capability_record set repeat_window_seconds = 0`;
    await leaveUnknown();
    const { state } = question(await askable());
    expect(json(await choose("already_happened", state)).alreadyDone).toBe(true);
    expect(acted).toBe(1);
    await create("P-2");
    expect(acted).toBe(2);
  });

  it("21. no answer, a forged answer, and an answer about other inputs all send nothing", async () => {
    await leaveUnknown();
    const { state } = question(await askable());
    const decline = { requestState: state, inputResponses: { earlier: { action: "decline" } } };
    question(await askable(decline));
    question(await choose("run_again", `${state.slice(0, 20)}x${state.slice(21)}`));
    await choose("run_again", state, { args: { ...INPUTS, description: "changed" } });
    // The changed inputs are a new action of their own, not a decision about the old one.
    expect((await claims())[0]?.status).toBe("unknown");
    expect(keys.length).toBe(acted);
    expect((await claims()).filter((c) => c.status === "run_again")).toHaveLength(0);
  });

  it("22. the usual confirmation of a risky tool is not a decision to run it again", async () => {
    const close = { tool: "close_my_ticket", args: { ticketId: 5 } };
    const yes = { confirm: { action: "accept", content: { confirm: true } } };
    const confirm = async () => {
      const { state } = question(await askable(close), "confirm");
      return askable({ ...close, requestState: state, inputResponses: yes });
    };
    mode = "hang";
    await confirm();
    mode = "ok";
    const { state } = question(await confirm()); // a yes, and still asked about the earlier one
    expect(acted).toBe(1);
    // The other way round, that state is no ordinary confirmation either.
    question(await askable({ ...close, requestState: state, inputResponses: yes }), "confirm");
    expect(acted).toBe(1);
    expect(json(await choose("run_again", state, close))).toEqual({ id: 2 });
  });
});

describe("an app with its own duplicate rule", () => {
  const states = (seconds: number | null) => rt.sql`
    update capability_record set app_honours_request_id = true, idempotency_window_seconds = ${seconds}`;

  it("23. is re-sent the ORIGINAL key under a new request ID, inside its documented window", async () => {
    await states(3600);
    await leaveUnknown();
    expect(json(await create("Q-2"))).toEqual({ id: 2 }); // this stub does not dedupe; the key is the point
    expect(keys[1]).toBe(keys[0]);
    expect((await claims())[0]).toMatchObject({ status: "done", attempt: 2, request_id: "Q-2" });
  });

  it("24. is not re-sent when no window is stated, or once it has passed since the FIRST send", async () => {
    await states(null);
    await leaveUnknown();
    question(await askable());
    await states(3600);
    await rt.sql`update action_claim set first_sent_at = now() - interval '3601 seconds'`;
    question(await askable());
    expect(acted).toBe(1);

    // A re-send does not start the window again.
    await rt.sql`update action_claim set first_sent_at = now() - interval '3500 seconds'`;
    mode = "hang";
    await create("Q-3");
    expect(acted).toBe(2);
    await rt.sql`update action_claim set first_sent_at = first_sent_at - interval '100 seconds'`;
    question(await askable());
    expect(acted).toBe(2);
  });

  it("25. a refused re-send does not prove the first send failed", async () => {
    await states(3600);
    await leaveUnknown();
    mode = 429;
    expect(text(await create("Q-2"))).toMatch(/never learned/);
    expect(await statuses()).toEqual(["unknown"]);
  });
});

describe("a decision and a re-send cover only what they were about", () => {
  it("27. a decision about one unknown action does not cover another that also blocks", async () => {
    await leaveUnknown();
    const { state } = question(await askable());
    await rt.sql`
      insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
        inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, deadline_at)
      values ('old-key-claim', 'helpdesk', 'alice', 'create_ticket', '[]'::jsonb, 'other',
        'cannot-compare', 'an-older-key', 'other', 'unknown', now())`;
    const again = question(await choose("run_again", state));
    expect(acted).toBe(1);
    expect(await statuses()).toEqual(["unknown", "unknown"]);
    expect(json(await choose("run_again", again.state))).toEqual({ id: 2 });
  });

  it("28. a re-send needs the app's promise, and exactly the same inputs", async () => {
    await rt.sql`update capability_record set app_honours_request_id = false, idempotency_window_seconds = 3600`;
    await leaveUnknown();
    question(await askable()); // a window alone is not a promise
    await rt.sql`update capability_record set app_honours_request_id = true`;
    // One that cannot be compared is not "the same", so it gets a question, not a re-send.
    await rt.sql`update action_claim set inputs_fingerprint_key_id = 'an-older-key'`;
    question(await askable({ args: { title: "Other text" } }));
    expect(acted).toBe(1);
  });

  it("29. an ordinary confirmation cannot be replayed as a decision", async () => {
    const close = { tool: "close_my_ticket", args: { ticketId: 5 } };
    const { state } = question(await askable(close), "confirm");
    question(await choose("run_again", state, close), "confirm");
    expect(acted).toBe(0);
  });
});

describe("a deliberate repeat after a confirmed success", () => {
  it("26. gives the saved answer inside the window, and runs normally after it", async () => {
    expect(json(await create("S-1"))).toEqual({ id: 1 });
    expect(json(await create("S-2"))).toMatchObject({ alreadyDone: true, result: { id: 1 } });
    await rt.sql`update action_claim set settled_at = now() - interval '61 seconds'`;
    expect(json(await create("S-1")), "a marked repeat is the same request").toMatchObject({
      alreadyDone: true,
    });
    expect(json(await create("S-3"))).toEqual({ id: 2 });
  });
});
