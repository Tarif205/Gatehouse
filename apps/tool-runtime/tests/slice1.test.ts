/**
 * Slice 1 acceptance criteria (slice map section 4).
 * Each test fails if the feature is absent - "no feature, no bug".
 */

import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { APP_KEY, callTool, HELPDESK_PORT, hd, listTools, runtime, startHelpDesk } from "./helpers.js";

let helpdesk: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alice: string;
let bob: string;

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  process.env.APP_KEY_HELPDESK = APP_KEY;
  process.env.DEV_PASS_SIGNING_SECRET ??= "test-signing-secret";
  helpdesk = await startHelpDesk();
  await push();
  await seed();
  rt = runtime();
  alice = await mintPass("alice", "helpdesk", { secret: process.env.DEV_PASS_SIGNING_SECRET });
  bob = await mintPass("bob", "helpdesk", { secret: process.env.DEV_PASS_SIGNING_SECRET });
});

afterAll(async () => {
  await rt?.close();
  await rt?.sql?.end();
  helpdesk?.kill();
});

beforeEach(async () => {
  await hd.reset();
  await rt.sql`DELETE FROM action_record WHERE project_slug = 'helpdesk'`;
  await rt.sql`UPDATE access_setting SET allowed = true  WHERE customer_id='alice' AND tool_name='create_ticket'`;
  await rt.sql`UPDATE access_setting SET allowed = false WHERE customer_id='bob'   AND tool_name='create_ticket'`;
});

const actions = () => rt.sql`SELECT * FROM action_record WHERE project_slug='helpdesk' ORDER BY created_at`;

describe("slice 1 - Alice creates a ticket as herself", () => {
  it("1. creates exactly one ticket, owned by Alice, and shows the stored result", async () => {
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "Printer is jammed", description: "Second floor" },
    });
    expect(res.status).toBe(200);

    const tickets = (await hd.tickets()) as { id: number; owner: string; title: string }[];
    expect(tickets).toHaveLength(1);
    expect(tickets[0]?.owner).toBe("alice");
    expect(tickets[0]?.title).toBe("Printer is jammed");

    // what Claude is shown reflects the STORED ticket, not the request
    const text = JSON.stringify(res.payload);
    expect(text).toContain(String(tickets[0]?.id));
    expect(text).toContain("alice");
  });

  it("2. refuses Bob, and HelpDesk is never called", async () => {
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: bob,
      tool: "create_ticket",
      args: { title: "Bob tries" },
    });
    expect(JSON.stringify(res.payload)).toMatch(/permission/i);
    expect(await hd.tickets()).toHaveLength(0);
    // the proof that matters: no request reached the app at all
    expect(await hd.requests()).toHaveLength(0);

    const rows = await actions();
    expect(rows[0]?.outcome).toBe("refused");
    expect(rows[0]?.app_called).toBe(false);
  });

  it("3. refuses identity sent as an input; the app is never called", async () => {
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "Smuggled", customer_id: "bob" },
    });
    // Assert the OUTCOME, not our wording: with additionalProperties:false the SDK's own
    // schema validation refuses first, which is a correct refusal by a different route.
    expect(JSON.stringify(res.payload)).toMatch(/"isError":true/);
    expect(await hd.tickets()).toHaveLength(0);
    expect(await hd.requests()).toHaveLength(0);
  });

  it("3b. our own identity guard refuses, even when the record's schema allows extra fields", async () => {
    // A real OpenAPI-derived schema often permits additional properties, so the SDK would
    // let customer_id through. This proves the platform's own rule - identity is never a
    // tool input - is enforced by US, not only by a strict schema.
    await rt.sql`INSERT INTO capability_record ${rt.sql({
      id: "cap_permissive",
      project_slug: "helpdesk",
      version_id: "ver_helpdesk_1",
      tool_name: "create_open",
      description: "Tool whose schema permits extra properties.",
      input_schema: JSON.stringify({
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
      }),
      connection_type: "http",
      api_method: "POST",
      api_path: "/tickets",
      identity_mechanism: JSON.stringify({ type: "header", name: "X-Customer-Id" }),
      effect: "creates a record",
      needs_confirmation: false,
      safe_to_repeat: false,
      status: "approved",
    })}`;
    await rt.sql`INSERT INTO access_setting ${rt.sql({
      id: "acc_alice_open",
      version_id: "ver_helpdesk_1",
      customer_id: "alice",
      tool_name: "create_open",
      allowed: true,
    })}`;

    try {
      const res = await callTool(rt.fetchHandler, {
        app: "helpdesk",
        pass: alice,
        tool: "create_open",
        args: { title: "Smuggled", customer_id: "bob" },
      });
      // This message can only come from our five checks, not from schema validation.
      expect(JSON.stringify(res.payload)).toMatch(/identity cannot be supplied/i);
      expect(await hd.tickets()).toHaveLength(0);
      expect(await hd.requests()).toHaveLength(0);
    } finally {
      await rt.sql`DELETE FROM access_setting WHERE id='acc_alice_open'`;
      await rt.sql`DELETE FROM capability_record WHERE id='cap_permissive'`;
    }
  });

  it("4. refuses a pass issued for a different app's link", async () => {
    const otherApp = await mintPass("alice", "shop", { secret: process.env.DEV_PASS_SIGNING_SECRET });
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: otherApp,
      tool: "create_ticket",
      args: { title: "Wrong link" },
    });
    expect(res.status).toBe(401);
    expect(res.raw).toMatch(/different app/i);
    expect(await hd.requests()).toHaveLength(0);
  });

  it("5. reports failure when HelpDesk is down, and claims no success", async () => {
    await hd.fail(true);
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "While down" },
    });
    const text = JSON.stringify(res.payload);
    expect(text).not.toMatch(/"isError":false/);
    expect(text).toMatch(/unavailable|error/i);
    expect(await hd.tickets()).toHaveLength(0);

    const rows = await actions();
    expect(rows[0]?.outcome).not.toBe("success");
  });

  it("6. writes an action record with all five check results for every attempt", async () => {
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "A" },
    });
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: bob,
      tool: "create_ticket",
      args: { title: "B" },
    });

    const rows = await actions();
    expect(rows).toHaveLength(2);

    const ok = rows.find((r) => r.outcome === "success");
    const checks = ok?.checks as { check: string; passed: boolean }[];
    expect(checks.map((c) => c.check)).toEqual([
      "pass_valid",
      "tool_live",
      "customer_allowed",
      "inputs_correct",
      "confirmation",
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);

    const refused = rows.find((r) => r.outcome === "refused");
    expect((refused?.checks as { passed: boolean }[]).some((c) => !c.passed)).toBe(true);
  });

  it("7. HelpDesk's own tickets and our action records agree", async () => {
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "One" },
    });
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "Two" },
    });
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: bob,
      tool: "create_ticket",
      args: { title: "No" },
    });

    const tickets = (await hd.tickets()) as unknown[];
    const rows = await actions();
    const succeeded = rows.filter((r) => r.outcome === "success");

    // not "Claude said so": the app's own data and our records must match
    expect(succeeded).toHaveLength(tickets.length);
    expect(tickets).toHaveLength(2);
    expect(rows.filter((r) => r.app_called === false)).toHaveLength(1);
  });

  it("8. access removed takes effect on the very next request (F3)", async () => {
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "Before" },
    });
    expect(await hd.tickets()).toHaveLength(1);

    await rt.sql`UPDATE access_setting SET allowed=false WHERE customer_id='alice' AND tool_name='create_ticket'`;

    const after = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { title: "After" },
    });
    expect(JSON.stringify(after.payload)).toMatch(/permission/i);
    expect(await hd.tickets()).toHaveLength(1); // unchanged
  });

  it("9. tools/list shows the tool, described by the record and not by code", async () => {
    const { payload } = await listTools(rt.fetchHandler, { app: "helpdesk", pass: alice });
    const tools = (payload as { result: { tools: { name: string; description: string }[] } }).result.tools;
    expect(tools.map((t) => t.name)).toContain("create_ticket");
    expect(tools.find((t) => t.name === "create_ticket")?.description).toBe(
      "Create a support ticket in HelpDesk on your own behalf.",
    );
  });

  it("10. invalid inputs are refused before the app is called", async () => {
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alice,
      tool: "create_ticket",
      args: { description: "no title" },
    });
    expect(JSON.stringify(res.payload)).toMatch(/not valid|required/i);
    expect(await hd.requests()).toHaveLength(0);
  });
});
