import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { makeDb } from "../src/db/client.js";
import { forgetIdentityKey, generateIdentityKeyPair, mintIdentityToken } from "../src/identity-token.js";
import { createRuntime } from "../src/server.js";
import { checkDevPass } from "../../../fixtures/dev-pass/src/check.js";
import { signedInFetch } from "../../request-handler/tests/signed-in.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

export const HELPDESK_PORT = 4101;
export const APP_KEY = "helpdesk-test-app-key";

/**
 * A fresh signing pair per test file. The runtime signs mode A tokens with the private
 * half; HelpDesk verifies them with the public half. Generated, never hard-coded, so no
 * key material sits in the repo.
 */
export const IDENTITY_KEYS = await generateIdentityKeyPair("test-identity-1");
process.env.IDENTITY_SIGNING_JWK = JSON.stringify(IDENTITY_KEYS.privateJwk);
forgetIdentityKey();

export async function startHelpDesk(): Promise<ChildProcess> {
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const entry = join(repoRoot, "fixtures", "helpdesk", "src", "server.ts");

  const child = spawn(process.execPath, [tsx, entry], {
    env: {
      ...process.env,
      PORT: undefined,
      HELPDESK_PORT: String(HELPDESK_PORT),
      HELPDESK_APP_KEY: APP_KEY,
      // HelpDesk verifies the signature; it does not trust a header (identity mode A).
      PLATFORM_PUBLIC_JWK: JSON.stringify(IDENTITY_KEYS.publicJwk),
      HELPDESK_IDENTITY_AUDIENCE: "helpdesk",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  // Keep the child's own errors: a silent failure here wasted a test run once.
  let childErr = "";
  child.stderr?.on("data", (c) => {
    childErr += String(c);
  });
  child.on("error", (e) => {
    childErr += e.message;
  });

  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) {
      throw new Error(`HelpDesk fixture exited with ${child.exitCode}: ${childErr || "(no output)"}`);
    }
    try {
      const r = await fetch(`http://localhost:${HELPDESK_PORT}/__test/tickets`);
      if (r.ok) return child;
    } catch {}
    await sleep(250);
  }
  child.kill();
  throw new Error(`HelpDesk fixture did not start: ${childErr || "(no output)"}`);
}

/**
 * Identity headers for talking to HelpDesk DIRECTLY, outside the platform - used to set
 * up or inspect the app's own data. HelpDesk verifies signatures, so a test gets no
 * shortcut a real caller would not have.
 */
export async function asCustomer(customerId: string): Promise<Record<string, string>> {
  const token = await mintIdentityToken({ customerId, audience: "helpdesk", ttlSeconds: 60 });
  return { "x-platform-identity": token };
}

export const REQUEST_HANDLER_PORT = 4102;

/** Starts the request handler's access API - Sara's side of the slice. */
export async function startRequestHandler(): Promise<ChildProcess> {
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const tsx = join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
  const entry = join(repoRoot, "apps", "request-handler", "src", "server.ts");

  const child = spawn(process.execPath, [tsx, entry], {
    env: {
      ...process.env,
      PORT: undefined,
      REQUEST_HANDLER_PORT: String(REQUEST_HANDLER_PORT),
      // Enough to start. These tests sign in straight in the database (signed-in.ts).
      GATEHOUSE_URL: "http://127.0.0.1:5173",
      DEVELOPER_SIGN_IN_URL: "http://127.0.0.1:1/none",
      DEVELOPER_SIGN_IN_SECRET: "not-used-in-tests",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let childErr = "";
  child.stderr?.on("data", (c) => {
    childErr += String(c);
  });
  child.on("error", (e) => {
    childErr += e.message;
  });

  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) {
      throw new Error(`request handler exited with ${child.exitCode}: ${childErr || "(no output)"}`);
    }
    try {
      const r = await fetch(`http://localhost:${REQUEST_HANDLER_PORT}/health`);
      if (r.ok) return child;
    } catch {}
    await sleep(250);
  }
  child.kill();
  throw new Error(`request handler did not start: ${childErr || "(no output)"}`);
}

const post = (path: string, body: unknown) =>
  fetch(`http://localhost:${REQUEST_HANDLER_PORT}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/** Sara's access screen, over HTTP, exactly as the dashboard will use it. */
export const sara = {
  set: (
    app: string,
    body: { customerId: string; toolName: string; allowed: boolean; changedBy: string; reason?: string },
  ) =>
    fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  list: (app: string) =>
    fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/access`).then((r) => r.json()),
  changes: (app: string) =>
    fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/access/changes`).then((r) => r.json()),

  // --- publishing (slice 5) ---------------------------------------------
  prepare: (app: string, versionId: string, preparedBy: string) =>
    post(`/projects/${app}/versions/${versionId}/prepare`, { preparedBy }),
  review: (app: string, versionId: string) =>
    fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/versions/${versionId}/review`).then((r) =>
      r.json(),
    ),
  confirm: (app: string, versionId: string, toolName: string, changedBy: string) =>
    post(`/projects/${app}/versions/${versionId}/confirm`, { toolName, changedBy }),
  publish: (app: string, versionId: string, publishedBy: string) =>
    post(`/projects/${app}/versions/${versionId}/publish`, { publishedBy }),
  rollback: (app: string, by: string) => post(`/projects/${app}/rollback`, { by }),
  /** Change a pre-filled setting on a DRAFT, before it is published. */
  setDraftAccess: (
    app: string,
    versionId: string,
    body: { customerId: string; toolName: string; allowed: boolean; changedBy: string; reason?: string },
  ) => post(`/projects/${app}/versions/${versionId}/access`, body),
  draftAccess: (app: string, versionId: string) =>
    fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/versions/${versionId}/access`).then((r) =>
      r.json(),
    ),
};

export const hd = {
  reset: () => fetch(`http://localhost:${HELPDESK_PORT}/__test/reset`).then((r) => r.json()),
  tickets: () => fetch(`http://localhost:${HELPDESK_PORT}/__test/tickets`).then((r) => r.json()),
  requests: () => fetch(`http://localhost:${HELPDESK_PORT}/__test/requests`).then((r) => r.json()),
  /** Clears the request log WITHOUT deleting tickets, so setup data survives. */
  clearLog: () => fetch(`http://localhost:${HELPDESK_PORT}/__test/clear-log`).then((r) => r.json()),
  /** Makes the next write wait, so a test can change access mid-flight (failure F2). */
  slow: (ms: number) => fetch(`http://localhost:${HELPDESK_PORT}/__test/slow?ms=${ms}`).then((r) => r.json()),
  /** Makes the next write arrive, take effect, and never answer (F1, outcome unknown). */
  hang: (on: boolean) =>
    fetch(`http://localhost:${HELPDESK_PORT}/__test/hang?on=${on ? 1 : 0}`).then((r) => r.json()),
  /** Turns the app's OWN duplicate rule off, to show where our protection ends. */
  ignoreRequestIds: (on: boolean) =>
    fetch(`http://localhost:${HELPDESK_PORT}/__test/ignore-request-ids?on=${on ? 1 : 0}`).then((r) =>
      r.json(),
    ),
  fail: (on: boolean) =>
    fetch(`http://localhost:${HELPDESK_PORT}/__test/fail?on=${on ? 1 : 0}`).then((r) => r.json()),
};

export function runtime() {
  const { db, sql } = makeDb();
  const { fetchHandler, close } = createRuntime({ db, checkPass: checkDevPass });
  return { db, sql, fetchHandler, close };
}

/**
 * For tests that start the product itself as a program: it takes no test pass. This stands in for
 * the customers' sign-in, with a key of its own, and gives Alice a pass whose connection is open.
 */
export async function aliceSignedIn(sql: ReturnType<typeof makeDb>["sql"], port: number) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const keys = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), alg: "RS256", kid: "1" }] });
  const server = createServer((_req, res) => res.end(keys));
  await new Promise<void>((r) => server.listen(0, "localhost", () => r()));
  const issuer = `http://localhost:${(server.address() as AddressInfo).port}`;
  const links = `http://localhost:${port}`;
  const connection = `test-${process.pid}-${port}`;
  const pass = await new SignJWT({ customer_id: "alice", connection })
    .setProtectedHeader({ alg: "RS256", kid: "1", typ: "at+jwt" })
    .setIssuer(issuer)
    .setAudience(`${links}/helpdesk`)
    .setExpirationTime("10m")
    .sign(privateKey);
  return {
    /** What the program has to be started with. */
    env: { CUSTOMER_SIGN_IN_URL: issuer, MCP_URL: links },
    /** Sends a request to it, with her pass or with the one that is in it. */
    send: async (r: Request, as = pass) => {
      await sql`
        insert into assistant_connection (id, project_slug, customer_id, client_id, client_name, expires_at)
        values (${connection}, 'helpdesk', 'alice', 'test', 'Test', now() + interval '1 hour')
        on conflict (id) do nothing`;
      const headers = new Headers(r.headers);
      headers.set("authorization", `Bearer ${as}`);
      return fetch(links + new URL(r.url).pathname, { method: "POST", headers, body: await r.text() });
    },
    close: async () => {
      await sql`delete from assistant_connection where id = ${connection}`;
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * A tools/call on the MODERN wire (protocol revision 2026-07-28).
 *
 * The older `callTool` below speaks the 2025 per-request dialect, on which the SDK will
 * not let a server ask the client anything at all - so confirmation cannot be exercised
 * there. This revision needs three headers that must agree with the body, and a `_meta`
 * envelope whose client capabilities are REQUIRED. `elicitation: { create: {} }` is a
 * client saying "I can put a question to the person"; leaving it out is a client that
 * cannot, which is its own test.
 */
export async function callToolModern(
  fetchHandler: (r: Request) => Promise<Response>,
  opts: {
    app: string;
    pass: string;
    tool: string;
    args: Record<string, unknown>;
    /** Omit to act as a client that cannot ask the user. */
    canElicit?: boolean;
    /** Answers to a previous round's elicitation, and the state it echoed back. */
    inputResponses?: Record<string, unknown>;
    requestState?: string;
    /** Anything, so a test can send what a careless client would. */
    requestId?: unknown;
  },
) {
  const req = new Request(`http://localhost:8420/${opts.app}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${opts.pass}`,
      // These three must match the body, or the SDK rejects the request outright.
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": opts.tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: opts.tool,
        arguments: opts.args,
        ...(opts.inputResponses ? { inputResponses: opts.inputResponses } : {}),
        ...(opts.requestState ? { requestState: opts.requestState } : {}),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": opts.canElicit ? { elicitation: { create: {} } } : {},
          ...(opts.requestId !== undefined ? { "com.gatehouse/request-id": opts.requestId } : {}),
        },
      },
    }),
  });
  const res = await fetchHandler(req);
  const text = await res.text();
  let payload: unknown = null;
  if (text.startsWith("event:") || text.includes("data:")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    payload = line ? JSON.parse(line.slice(5).trim()) : null;
  } else if (text) {
    payload = JSON.parse(text);
  }
  return { status: res.status, payload: payload as Record<string, unknown> | null, raw: text };
}

/** One MCP tools/call over Streamable HTTP, as an assistant would send it. */
export async function callTool(
  fetchHandler: (r: Request) => Promise<Response>,
  opts: {
    app: string;
    pass?: string;
    tool: string;
    args: Record<string, unknown>;
    /** The id an agent app sends to say "this is the same request as before" (F1 layer 1). */
    requestId?: unknown;
  },
) {
  const req = new Request(`http://localhost:4555/${opts.app}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(opts.pass ? { authorization: `Bearer ${opts.pass}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: opts.tool,
        arguments: opts.args,
        ...(opts.requestId !== undefined ? { _meta: { "com.gatehouse/request-id": opts.requestId } } : {}),
      },
    }),
  });
  const res = await fetchHandler(req);
  const text = await res.text();
  let payload: unknown = null;
  if (text.startsWith("event:") || text.includes("data:")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    payload = line ? JSON.parse(line.slice(5).trim()) : null;
  } else if (text) {
    payload = JSON.parse(text);
  }
  return { status: res.status, payload: payload as Record<string, unknown> | null, raw: text };
}

export async function listTools(
  fetchHandler: (r: Request) => Promise<Response>,
  opts: { app: string; pass: string },
) {
  const req = new Request(`http://localhost:4555/${opts.app}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${opts.pass}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const res = await fetchHandler(req);
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const payload = line ? JSON.parse(line.slice(5).trim()) : text ? JSON.parse(text) : null;
  return { status: res.status, payload };
}
