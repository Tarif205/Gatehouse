/**
 * A send whose runtime died gets written down without its customer coming back.
 *
 * Tests 1 and 2 use the real runtime in a process of its own: 1 kills it after the real
 * HelpDesk has made the ticket, 2 cuts its connection to the database.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { startAbandonedCheck } from "../src/abandoned-check.js";
import { makeDb } from "../src/db/client.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { recordAbandoned } from "../src/repeat-guard.js";
import { aliceSignedIn, callTool, HELPDESK_PORT, hd, runtime, startHelpDesk } from "./helpers.js";

const PORT = 4103;
const HELPDESK_URL = `http://localhost:${HELPDESK_PORT}`;
let helpdesk: ChildProcess;
let slowApp: Server;
let slowSent = 0;
let child: ChildProcess | undefined;
let rt: ReturnType<typeof runtime>;
let alice: string;
let signedIn: Awaited<ReturnType<typeof aliceSignedIn>>;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };
const never = (id: string, err: unknown) => {
  throw new Error(`claim ${id} failed: ${err}`);
};

/** The real runtime, as one process, so that killing it kills it. */
async function startRuntime(env: Record<string, string> = {}) {
  let log = "";
  const started = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      ...process.env,
      PORT: undefined,
      TOOL_RUNTIME_PORT: String(PORT),
      ABANDONED_CHECK_MS: "200",
      ...signedIn.env,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = started;
  for (const out of [started.stdout, started.stderr]) {
    out?.on("data", (c) => {
      log += String(c);
    });
  }
  await until(
    () =>
      fetch(`http://localhost:${PORT}/health`).then(
        (r) => r.ok,
        () => false,
      ),
    "it to start",
  );
  return { process: started, log: () => log };
}
async function until(yes: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await yes())) {
    if (Date.now() > end) throw new Error(`waited ${ms} ms for ${what}`);
    await sleep(50);
  }
}
const kill = async (p: ChildProcess) => {
  if (p.exitCode !== null || p.signalCode !== null) return;
  const died = once(p, "exit");
  p.kill("SIGKILL");
  await died;
};
const overHttp = (r: Request) => signedIn.send(r);
const create = (
  title: string,
  requestId: string,
  send: (r: Request) => Promise<Response> = rt.fetchHandler,
) => callTool(send, { app: "helpdesk", pass: alice, tool: "create_ticket", args: { title }, requestId });
const text = (r: Awaited<ReturnType<typeof callTool>>) =>
  String((r.payload?.result as { content?: { text?: string }[] })?.content?.[0]?.text ?? "");
const records = () => rt.sql`
  select request_id, outcome, app_called, send_number, detail, jsonb_array_length(checks) as checks
  from action_record order by request_id`;

/** A send whose runtime has gone. */
async function abandoned(requestId: string, title: string = randomUUID()) {
  await rt.sql`insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
      inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, deadline_at)
    values (${`claim-${requestId}`}, 'helpdesk', 'alice', 'create_ticket', '[]'::jsonb, ${requestId},
      ${title}, 'k', 'i', 'in_progress', now() - interval '1 second')`;
}

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = HELPDESK_URL;
  process.env.APP_CALL_TIMEOUT_MS = "500";
  slowApp = createServer(async (req, res) => {
    for await (const _ of req);
    slowSent++;
    await sleep(400);
    res.writeHead(201).end(JSON.stringify({ id: "slow" }));
  });
  await new Promise<void>((done) => slowApp.listen(0, done));
  await push();
  helpdesk = await startHelpDesk();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk");
  signedIn = await aliceSignedIn(rt.sql, PORT);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (child) await kill(child);
  child = undefined;
});
afterAll(async () => {
  await signedIn.close();
  await rt.close();
  await rt.sql.end();
  slowApp.close();
  helpdesk.kill();
  process.env.HELPDESK_BASE_URL = before.url;
  if (before.timeout === undefined) delete process.env.APP_CALL_TIMEOUT_MS;
  else process.env.APP_CALL_TIMEOUT_MS = before.timeout;
});
beforeEach(async () => {
  slowSent = 0;
  await hd.reset();
  await seed();
});

it("1. the real runtime is killed after sending: a restart records it, with one ticket and no customer", async () => {
  const tickets = async () => ((await hd.tickets()) as unknown[]).length;
  const first = await startRuntime();
  // The product itself takes no test pass.
  expect(await create("x", "R-0", (r) => signedIn.send(r, alice))).toMatchObject({ status: 401 });
  await hd.hang(true); // HelpDesk makes the ticket and never answers
  const lost = create("Printer broken", "R-1", overHttp).catch(() => "connection lost");
  await until(async () => (await tickets()) === 1, "the ticket");
  await kill(first.process);
  expect(await lost).toBe("connection lost");
  await hd.hang(false);
  expect(await records(), "it was recorded before the restart, so this proves nothing").toEqual([]);

  const second = await startRuntime();
  await until(async () => (await records()).length > 0, "the record");
  await sleep(500); // two more checks
  expect(await records()).toEqual([
    {
      request_id: "R-1",
      outcome: "outcome_unknown",
      app_called: true,
      send_number: 1,
      detail: "the runtime stopped before it recorded an answer",
      checks: 5,
    },
  ]);
  expect(await tickets()).toBe(1);
  expect(second.log()).toMatch(/recorded 1 abandoned action/);

  // It is only written down. The block is still there for when the customer does return.
  expect(text(await create("Printer broken", "R-2", overHttp))).toMatch(/never learned/);
  expect(await tickets()).toBe(1);
});

it("2. a database outage stops neither the check nor the runtime", async () => {
  const real = new URL(process.env.DATABASE_URL!);
  const open = new Set<Socket>();
  let cut = false;
  const proxy = createTcpServer((near) => {
    if (cut) return void near.destroy();
    const far = connect(Number(real.port), real.hostname);
    for (const s of [near, far]) {
      open.add(s);
      s.on("error", () => {});
      s.on("close", () => {
        near.destroy();
        far.destroy();
      });
    }
    near.pipe(far).pipe(near);
  });
  await new Promise<void>((done) => proxy.listen(0, done));
  const viaProxy = new URL(real);
  viaProxy.port = String((proxy.address() as AddressInfo).port);
  viaProxy.hostname = "localhost";

  try {
    // Down from the very start, then up, then down, then up.
    cut = true;
    const live = await startRuntime({ DATABASE_URL: viaProxy.href });
    await until(() => /check failed and will run again/.test(live.log()), "a failed check");
    await abandoned("R-1");
    cut = false;
    await until(async () => (await records()).length === 1, "the first record");

    cut = true;
    for (const s of open) s.destroy();
    const failures = () => live.log().match(/check failed/g)?.length ?? 0;
    const sofar = failures();
    await until(() => failures() > sofar, "a second failed check");
    // A customer who calls during the outage must not bring the runtime down either.
    await create("during", "R-3", overHttp).catch(() => undefined);
    await abandoned("R-2");
    cut = false;
    await until(async () => (await records()).length === 2, "the second record");
    expect(live.process.exitCode).toBeNull();
    expect(live.log(), "the database's own words were logged").not.toMatch(/select|insert|Failed query/i);
  } finally {
    proxy.close();
    for (const s of open) s.destroy();
  }
});

it("3. several runtimes and the returning customer together leave exactly one record", async () => {
  const others = [makeDb(), makeDb(), makeDb()];
  try {
    for (let round = 0; round < 5; round++) {
      const ids = [1, 2, 3].map((n) => `R-${round}-${n}`);
      for (const id of ids) await abandoned(id);
      const counts = await Promise.all([
        ...others.map((o) => recordAbandoned(o.db, never)),
        create("back again", `C-${round}`),
        recordAbandoned(rt.db, never),
      ]);
      const sends = (await records()).filter((r) => r.app_called);
      expect(sends.map((r) => r.request_id)).toEqual(ids);
      const swept = counts.filter((c) => typeof c === "number").reduce((a, b) => a + b, 0);
      expect(swept).toBeLessThanOrEqual(3);
      await seed();
    }
  } finally {
    for (const o of others) await o.sql.end();
  }
});

it("3b. it takes its turn: nothing is recorded while that customer's tool is being decided", async () => {
  await abandoned("R-1");
  const name = JSON.stringify(["gatehouse.action", "helpdesk", "alice", "create_ticket"]);
  let pending: Promise<number> | undefined;
  await rt.sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
    pending = recordAbandoned(rt.db, never);
    await sleep(300);
    expect(await records()).toEqual([]);
  });
  expect(await pending).toBe(1);
});

it("4. the database refuses a second record of the same send", async () => {
  await abandoned("R-1");
  await recordAbandoned(rt.db, never);
  const copy = rt.sql`insert into action_record (id, project_slug, tool_name, checks, outcome, app_called,
      claim_id, send_number)
    select 'copy', project_slug, tool_name, checks, outcome, app_called, claim_id, send_number
    from action_record`;
  await expect(copy).rejects.toThrow(/action_record_send_idx/);
});

it("5. a slow request taken for dead can still settle its own claim, on the same record", async () => {
  await rt.sql`update project set api_base_url = ${`http://localhost:${(slowApp.address() as AddressInfo).port}`}`;
  const slow = create("Slow", "R-1");
  await until(() => slowSent === 1, "the send");
  await rt.sql`update action_claim set deadline_at = now() - interval '1 second'`;
  expect(await recordAbandoned(rt.db, never)).toBe(1);
  expect((await records())[0]).toMatchObject({ outcome: "outcome_unknown" });

  expect(JSON.parse(text(await slow))).toEqual({ id: "slow" });
  expect(await rt.sql`select status from action_claim`).toEqual([{ status: "done" }]);
  expect(await records()).toMatchObject([
    { outcome: "success", send_number: 1, detail: "status 201; first recorded as unknown" },
  ]);
  // The answer moved with it: a repeat gets it back, decrypted.
  expect(JSON.parse(text(await create("Slow", "R-1")))).toMatchObject({ result: { id: "slow" } });
  expect(slowSent).toBe(1);
});

it("6. waits for the app's limit plus a margin, by the database's clock and not this machine's", async () => {
  await rt.sql`update project set api_base_url = ${`http://localhost:${(slowApp.address() as AddressInfo).port}`}`;
  const slow = create("Slow", "R-1");
  await until(() => slowSent === 1, "the send");
  const [claim] = await rt.sql`
    select extract(epoch from deadline_at - first_sent_at)::float as allowed from action_claim`;
  expect((claim as { allowed: number }).allowed).toBeCloseTo(0.5 + 5, 1);

  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 86_400_000 }); // our clock, a day fast
  expect(await recordAbandoned(rt.db, never)).toBe(0);
  vi.setSystemTime(Date.now() - 2 * 86_400_000); // and a day slow
  await abandoned("R-2");
  expect(await recordAbandoned(rt.db, never)).toBe(1);
  vi.useRealTimers();
  await slow;
});

it("7. one bad row is reported and passed over, and tried again next time", async () => {
  for (const id of ["R-1", "R-2", "R-3"]) await abandoned(id);
  await rt.sql`alter table action_record add constraint test_bad check (request_id <> 'R-2') not valid`;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const ids = async () => (await records()).map((r) => r.request_id);
  const check = startAbandonedCheck(rt.db, 50);
  try {
    await until(async () => (await ids()).length === 2, "the good rows");
    expect(await ids()).toEqual(["R-1", "R-3"]);
    await until(() => errors.mock.calls.length >= 2, "a second try");
    expect(errors.mock.calls[0]).toEqual([
      "[tool-runtime] could not record abandoned claim claim-R-2: 23514",
    ]);
    // Not half done: still in progress, so nothing is lost.
    expect(await rt.sql`select status from action_claim where request_id = 'R-2'`).toEqual([
      { status: "in_progress" },
    ]);
    await rt.sql`alter table action_record drop constraint test_bad`;
    await until(async () => (await ids()).length === 3, "the bad row, once it can be saved");
  } finally {
    check.stop();
    await rt.sql`alter table action_record drop constraint if exists test_bad`;
  }
});

it("8. gets through more than one page of them", async () => {
  await rt.sql`insert into action_claim (id, project_slug, customer_id, tool_name, checks, request_id,
      inputs_fingerprint, inputs_fingerprint_key_id, idempotency_key, status, deadline_at)
    select 'claim-' || n, 'helpdesk', 'c' || n, 'create_ticket', '[]'::jsonb, 'R-' || n, 'f', 'k', 'i',
      'in_progress', now() - interval '1 second' from generate_series(1, 230) n`;
  expect(await recordAbandoned(rt.db, never)).toBe(230);
  expect(await records()).toHaveLength(230);
});
