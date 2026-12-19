/**
 * B1: how the customer's identity reaches the developer's app (03 section 13).
 *
 * Three modes, and the point of the slice is that a WRONG or MISSING setting refuses the
 * call rather than quietly sending a forgeable header:
 *   A signed_token    - default: we sign, the app verifies against our published key
 *   B forwarded_token - the app already issues user tokens, so relay the customer's own
 *   C header          - plain header; LOCAL FIXTURES ONLY, refused in production
 *
 * Each test says which side it proves - OURS or THE APP'S.
 */

import type { ChildProcess } from "node:child_process";
import { importJWK, type JWK, jwtVerify } from "jose";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { APP_KEY, callTool, HELPDESK_PORT, hd, runtime, startHelpDesk } from "./helpers.js";

let helpdesk: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alicePass: string;

const shown = (p: Record<string, unknown> | null) =>
  String(((p?.result as { content?: { text?: string }[] })?.content ?? [])[0]?.text ?? "");
const isError = (p: Record<string, unknown> | null) => Boolean((p?.result as { isError?: boolean })?.isError);

/** Puts one record's identity setting into whatever shape a test needs. */
async function setMechanism(sql: ReturnType<typeof runtime>["sql"], tool: string, value: unknown) {
  await sql`
    update capability_record set identity_mechanism = ${JSON.stringify(value)}::jsonb
    where tool_name = ${tool}`;
}

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  await seed();
  rt = runtime();
  alicePass = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
});

beforeEach(async () => {
  await hd.reset();
});

afterEach(async () => {
  // Always put the default back, so one test's mechanism cannot leak into the next.
  await seed();
  delete process.env.NODE_ENV_OVERRIDE;
});

describe("B1 - identity reaching the app", () => {
  it("1. OURS: mode A sends a signed token, not the customer id", async () => {
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Signed", description: "mode A" },
    });
    expect(isError(res.payload)).toBe(false);

    const log = (await hd.requests()) as { identityHeaders: Record<string, string> }[];
    const call = log.find((r) => Object.keys(r.identityHeaders).length > 0);
    expect(call).toBeDefined();
    // The customer id is NOT on the wire as a plain header...
    expect(call?.identityHeaders["x-customer-id"]).toBeUndefined();
    // ...a signed token is, and it is a real JWT (three dot-separated parts).
    const token = call?.identityHeaders["x-platform-identity"] ?? "";
    expect(token.split(".")).toHaveLength(3);
  });

  it("2. APP'S rule: HelpDesk accepts the signature and rejects a bare header", async () => {
    // The app is configured for mode A, so a plain header buys a caller nothing.
    const bare = await fetch(`http://localhost:${HELPDESK_PORT}/tickets`, {
      headers: { authorization: `Bearer ${APP_KEY}`, "x-customer-id": "alice" },
    });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toMatchObject({ error: "missing customer identity" });
  });

  it("3. OURS: the published public key verifies the tokens we sign", async () => {
    const res = await rt.fetchHandler(new Request("http://localhost:4555/.well-known/jwks.json"));
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as { keys: (JWK & { d?: string })[] };
    expect(keys).toHaveLength(1);
    const published = keys[0] as JWK & { d?: string };
    // The PRIVATE part must never be published.
    expect(published.d).toBeUndefined();

    // A token minted by the running runtime verifies against exactly that published key.
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Verify", description: "jwks" },
    });
    const log = (await hd.requests()) as { identityHeaders: Record<string, string> }[];
    const token = log.find((r) => r.identityHeaders["x-platform-identity"])?.identityHeaders[
      "x-platform-identity"
    ] as string;
    const { payload } = await jwtVerify(token, await importJWK(published, "EdDSA"), {
      audience: "helpdesk",
    });
    expect(payload.sub).toBe("alice");
    // Short-lived on purpose: a stolen token stops working quickly.
    expect(Number(payload.exp) - Number(payload.iat)).toBeLessThanOrEqual(300);
  });

  it("4. OURS: mode B forwards the customer's own token unchanged", async () => {
    await setMechanism(rt.sql, "create_ticket", {
      type: "forwarded_token",
      header: "X-User-Token",
      scheme: "Bearer",
    });
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Forwarded", description: "mode B" },
    });
    const log = (await hd.requests()) as { identityHeaders: Record<string, string> }[];
    const seen = log.find((r) => r.identityHeaders["x-user-token"]);
    expect(seen?.identityHeaders["x-user-token"]).toBe(`Bearer ${alicePass}`);
    // We did not also mint one of our own; the app's existing checks are the only ones.
    expect(seen?.identityHeaders["x-platform-identity"]).toBeUndefined();
  });

  it("5. OURS: mode C still works for a local fixture (not production)", async () => {
    await setMechanism(rt.sql, "create_ticket", { type: "header", name: "X-Customer-Id" });
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Dev header", description: "mode C" },
    });
    // Our side sent it; HelpDesk is configured for mode A and refuses it, which is the
    // point - the plain header is a convenience, not a credential.
    const log = (await hd.requests()) as { identityHeaders: Record<string, string> }[];
    expect(log.some((r) => r.identityHeaders["x-customer-id"] === "alice")).toBe(true);
    expect(isError(res.payload)).toBe(true);
  });

  it("6. OURS: in production, mode C is refused and the app is never called", async () => {
    await setMechanism(rt.sql, "create_ticket", { type: "header", name: "X-Customer-Id" });
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const res = await callTool(rt.fetchHandler, {
        app: "helpdesk",
        pass: alicePass,
        tool: "create_ticket",
        args: { title: "Should never arrive", description: "mode C in production" },
      });
      expect(isError(res.payload)).toBe(true);
      expect(shown(res.payload)).toMatch(/not set up correctly/i);
    } finally {
      process.env.NODE_ENV = before;
    }
    expect(await hd.requests()).toHaveLength(0); // HelpDesk heard nothing at all
    expect(await hd.tickets()).toHaveLength(0);
  });

  it("7. OURS: in production, a record with NO identity setting is refused, not defaulted", async () => {
    // This is the case the decision names explicitly: no setting must refuse, never fall
    // back to a plain header.
    for (const broken of [{}, { type: "something_new" }, null]) {
      await setMechanism(rt.sql, "create_ticket", broken);
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const res = await callTool(rt.fetchHandler, {
          app: "helpdesk",
          pass: alicePass,
          tool: "create_ticket",
          args: { title: "Should never arrive", description: String(JSON.stringify(broken)) },
        });
        expect(isError(res.payload)).toBe(true);
        expect(shown(res.payload)).toMatch(/not set up correctly/i);
      } finally {
        process.env.NODE_ENV = before;
      }
      expect(await hd.requests()).toHaveLength(0);
    }
  });

  it("8. OURS: a refusal for identity is written down as a refusal, with the app not called", async () => {
    await setMechanism(rt.sql, "create_ticket", {});
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      await callTool(rt.fetchHandler, {
        app: "helpdesk",
        pass: alicePass,
        tool: "create_ticket",
        args: { title: "Audit", description: "refused" },
      });
    } finally {
      process.env.NODE_ENV = before;
    }
    const rows = await rt.sql`
      select outcome, app_called, detail, checks from action_record
      where tool_name = 'create_ticket' order by created_at desc limit 1`;
    const row = rows[0] as { outcome: string; app_called: boolean; checks: unknown };
    expect(row.outcome).toBe("refused");
    expect(row.app_called).toBe(false);
    const checks = row.checks as { check: string; passed: boolean }[];
    expect(checks.find((c) => c.check === "tool_live")?.passed).toBe(false);
  });
});
