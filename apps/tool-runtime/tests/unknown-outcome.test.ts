/**
 * An action that may already have happened is never done again by accident (blueprint 13.1).
 *
 * The app here is a stub with NO duplicate rule of its own, so one action per request it
 * receives: whatever keeps the count at one is ours. Every retry carries a DIFFERENT
 * request ID, because that is what an agent app that does not mark repeats sends.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, runtime } from "./helpers.js";

type Mode = "ok" | "slow" | "empty" | "hang" | "drop";
let mode: Mode = "ok";
let acted = 0;
let onActed: (() => void) | undefined;
let app: Server;
let rt: ReturnType<typeof runtime>;
let alice: string;
let child: ChildProcess | undefined;
const before = { url: process.env.HELPDESK_BASE_URL, timeout: process.env.APP_CALL_TIMEOUT_MS };

const INPUTS = { title: "Once only", description: "x" };
const viaTest = (r: Request) => rt.fetchHandler(r);
const create = (requestId: string, send: (r: Request) => Promise<Response> = viaTest) =>
  callTool(send, { app: "helpdesk", pass: alice, tool: "create_ticket", args: INPUTS, requestId });

beforeAll(async () => {
  app = createServer(async (req, res) => {
    for await (const _ of req); // the whole request arrived...
    acted++; // ...and was acted on, whatever happens to the answer
    onActed?.();
    if (mode === "hang") return;
    if (mode === "drop") return void req.socket.destroy();
    if (mode === "empty") return void res.writeHead(204).end();
    if (mode === "slow") await sleep(300);
    res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id: acted }));
  });
  await new Promise<void>((done) => app.listen(0, done));
  process.env.HELPDESK_BASE_URL = `http://localhost:${(app.address() as AddressInfo).port}`;
  process.env.APP_CALL_TIMEOUT_MS = "1000";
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
  onActed = undefined;
  await seed();
});

describe("an action that may have happened is not done again", () => {
  it("1. after a timeout", async () => {
    mode = "hang";
    await create("A-1");
    mode = "ok";
    await create("A-2");
    expect(acted).toBe(1);
  });

  it("2. after a dropped connection", async () => {
    mode = "drop";
    await create("B-1");
    mode = "ok";
    await create("B-2");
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
    for (let i = 0; i < 60; i++) {
      if (
        await fetch(`http://localhost:${port}/health`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break;
      await sleep(200);
    }
    const { pid } = child;
    mode = "hang";
    const died = once(child, "exit");
    onActed = () => {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"]);
      else child?.kill("SIGKILL");
    };
    await create("C-1", overHttp).catch(() => undefined);
    await died;
    expect(acted).toBe(1);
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
