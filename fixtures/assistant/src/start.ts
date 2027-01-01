/**
 * DEV-ONLY. Starts everything the demo needs, with one command:   pnpm start:demo
 *
 * Database tables, the HelpDesk app, the tool runtime, the developer API, the customers' sign-in, the
 * analysis worker, the demo assistants and the dashboard. Signing in needs Keycloak as well, which runs in Docker and is
 * made once with `pnpm accounts:setup`. It deletes nothing. A program that already runs is left
 * alone, and Ctrl+C stops only what was started here.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";
import { HELPDESK_LOGIN, isUp } from "./setup-accounts.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("The demo must never run in production.");
}

const ROOT = join(import.meta.dirname, "..", "..", "..");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const HELPDESK = "http://localhost:4001";
const children: ChildProcess[] = [];

function fail(why: string): never {
  console.error(`\n${why}\n`);
  stop(1);
}
function stop(code = 0): never {
  for (const child of children) {
    if (!child.pid || child.exitCode !== null) continue;
    try {
      // A child has children of its own here, and Windows does not stop those with it.
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else child.kill();
    } catch {}
  }
  process.exit(code);
}
/** Ctrl+C reaches the programs themselves too. The worker needs a moment to delete its copy of the code. */
let isStopping = false;
async function stopGently() {
  if (isStopping) stop(); // asked a second time
  isStopping = true;
  const isRunning = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
  for (let i = 0; i < 50 && children.some(isRunning); i++) await sleep(100);
  stop();
}

/** Tried on both addresses "localhost" can mean, because not every program listens on both. */
async function inUse(port: number): Promise<boolean> {
  const answers = await Promise.all(
    ["127.0.0.1", "::1"].map(
      (host) =>
        new Promise<boolean>((done) => {
          const socket = connect({ port, host });
          socket.once("connect", () => {
            socket.destroy();
            done(true);
          });
          socket.once("error", () => done(false));
        }),
    ),
  );
  return answers.includes(true);
}

function start(name: string, folder: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, args, {
    cwd: join(ROOT, folder),
    // PORT would give every program the same one.
    env: { ...process.env, PORT: undefined, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (d) => {
      for (const line of String(d).split(/\r?\n/)) if (line.trim()) console.log(`${name.padEnd(10)} ${line}`);
    });
  }
  child.on("exit", (code) => {
    if (!isStopping) console.log(`${name.padEnd(10)} stopped (${code}). The rest keeps running.`);
  });
}

async function main() {
  const missing = [
    "DATABASE_URL",
    "APP_KEY_HELPDESK",
    "IDENTITY_SIGNING_JWK",
    "CONFIRMATION_SIGNING_KEY",
    "INPUT_FINGERPRINT_KEY",
    "SAVED_ANSWER_KEY",
  ].filter((name) => !process.env[name]);
  if (missing.length > 0)
    fail(`These are empty in .env: ${missing.join(", ")}. .env.example says how to fill them.`);
  const forSigningIn = [
    "GATEHOUSE_URL",
    "DEVELOPER_SIGN_IN_URL",
    "DEVELOPER_SIGN_IN_SECRET",
    "CUSTOMER_SIGN_IN_KEY",
    "LOGIN_SECRET_HELPDESK",
  ];
  if (forSigningIn.some((n) => !process.env[n]))
    fail("The accounts for signing in are not complete yet. Run this once: pnpm accounts:setup");

  const step = (file: string) =>
    execFileSync(process.execPath, [TSX, file], {
      cwd: join(ROOT, "apps", "tool-runtime"),
      env: { ...process.env, HELPDESK_BASE_URL: HELPDESK },
      stdio: "inherit",
    });
  const sql = postgres(process.env.DATABASE_URL as string, {
    max: 1,
    onnotice: () => {},
    connect_timeout: 5,
  });
  try {
    await sql`select 1`;
  } catch {
    fail("The database does not answer. Start Docker Desktop, then run: docker compose up -d");
  }
  step("src/db/push.ts");
  const [project] = await sql`select 1 from project where slug = 'helpdesk'`;
  if (!project) step("src/db/seed-helpdesk.ts");
  // The tests leave their own address behind, and an older project has no code connected.
  await sql`
    update project set api_base_url = ${HELPDESK}, source_ref = coalesce(source_ref, 'HEAD'),
      source_subpath = coalesce(source_subpath, 'fixtures/helpdesk'),
      source_policy = coalesce(source_policy, 'Customers may create tickets and see only their own.'),
      customer_login = coalesce(customer_login, ${sql.json(HELPDESK_LOGIN)})
    where slug = 'helpdesk'`;
  const [{ unowned } = { unowned: 0 }] =
    await sql`select count(*)::int as unowned from project where owner_id is null`;
  const [worker] = await sql`select 1 from worker where seen_at > now() - interval '15 seconds'`;
  await sql.end();

  if (!(await inUse(8422)))
    fail("Keycloak is not running, so nobody could sign in. Run: docker start gatehouse-keycloak-1");
  if (!(await isUp())) console.log("keycloak   is starting, which can take a minute ...");
  for (let i = 0; !(await isUp()); i++) {
    if (i > 120) fail("Keycloak does not answer. See: docker logs gatehouse-keycloak-1");
    await sleep(1000);
  }

  const { d: _private, ...publicKey } = JSON.parse(process.env.IDENTITY_SIGNING_JWK as string);
  const app = (file: string) => [TSX, file];
  const services: [name: string, port: number, folder: string, args: string[], env?: NodeJS.ProcessEnv][] = [
    [
      "helpdesk",
      4001,
      "fixtures/helpdesk",
      app("src/server.ts"),
      {
        HELPDESK_PORT: "4001",
        HELPDESK_APP_KEY: process.env.APP_KEY_HELPDESK,
        PLATFORM_PUBLIC_JWK: JSON.stringify(publicKey),
      },
    ],
    ["runtime", 8420, "apps/tool-runtime", app("src/server.ts"), { TOOL_RUNTIME_PORT: "8420" }],
    ["api", 8421, "apps/request-handler", app("src/server.ts"), { REQUEST_HANDLER_PORT: "8421" }],
    [
      "sign-in",
      8423,
      "apps/customer-sign-in",
      app("src/server.ts"),
      { CUSTOMER_SIGN_IN_PORT: "8423", TOOL_RUNTIME_PORT: "8420" },
    ],
    [
      "assistant",
      4003,
      "fixtures/assistant",
      app("src/server.ts"),
      { DEMO_ASSISTANT_PORT: "4003", TOOL_RUNTIME_PORT: "8420", REQUEST_HANDLER_PORT: "8421" },
    ],
    ["dashboard", 5173, "apps/dashboard", [join(ROOT, "apps/dashboard/node_modules/vite/bin/vite.js")]],
  ];
  for (const [name, port, folder, args, env] of services) {
    if (await inUse(port)) console.log(`${name.padEnd(10)} already running on port ${port}, left as it is`);
    else start(name, folder, args, env);
  }
  if (worker) console.log("worker     already running, left as it is");
  else start("worker", "apps/analysis-worker", app("src/worker.ts"));

  for (const [name, port] of services) {
    for (let i = 0; !(await inUse(port)); i++) {
      if (i > 120) fail(`${name} did not start on port ${port}. Its own message is above.`);
      await sleep(250);
    }
  }
  console.log(`
Ready. Open http://127.0.0.1:5173/login and sign in as sara. Her password is SARA_PASSWORD in .env.
Ctrl+C stops what was started here.
`);
  if (unowned > 0) {
    console.log(`${unowned} project(s) have no owner, so nobody sees them. Sign in once as sara, then run this in
another terminal and reload the page:   pnpm projects:give sara
`);
  }
}

process.on("SIGINT", stopGently);
process.on("SIGTERM", () => stop());
main().catch((err) => fail((err as Error).message));
