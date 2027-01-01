/**
 * Slice 3: "Sara removes Alice's access, and Alice's next request is refused."
 *
 * Slices 1 and 2 proved that the runtime ENFORCES access. Nothing could SET it: the
 * settings only existed because a seed wrote them. This slice builds the write path Sara
 * uses, and proves two things the blueprint promises:
 *
 *   - removal takes effect on the NEXT request (CLAUDE.md), with nothing to push or
 *     invalidate, because the runtime re-reads the setting on every call;
 *   - a request already in flight FINISHES (failure F2). A customer does not get a
 *     half-done action because a setting changed while the app was working.
 *
 * Each test says which side it proves - OURS or THE APP'S.
 */

import type { ChildProcess } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import {
  callTool,
  HELPDESK_PORT,
  hd,
  listTools,
  REQUEST_HANDLER_PORT,
  runtime,
  sara,
  startHelpDesk,
  startRequestHandler,
} from "./helpers.js";
import { signedInFetch } from "../../request-handler/tests/signed-in.js";

/** As a signed-in developer. */
const fetch = signedInFetch;

let helpdesk: ChildProcess;
let handler: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alicePass: string;

const isError = (p: Record<string, unknown> | null) => Boolean((p?.result as { isError?: boolean })?.isError);
const shown = (p: Record<string, unknown> | null) =>
  String(((p?.result as { content?: { text?: string }[] })?.content ?? [])[0]?.text ?? "");

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  handler = await startRequestHandler();
  rt = runtime();
  alicePass = await mintPass("alice", "helpdesk");
});

afterAll(async () => {
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
  handler.kill();
});

beforeEach(async () => {
  await hd.reset();
  await seed(); // back to: alice may create and list, bob may list only
});

describe("slice 3 - Sara sets who may use a tool", () => {
  it("returns only the project's dashboard metadata, without request or response content", async () => {
    await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Private dashboard test", description: "must stay private" },
    });
    const url = `http://localhost:${REQUEST_HANDLER_PORT}/projects`;
    const response = await fetch(`${url}/helpdesk/dashboard`);
    expect(response.status).toBe(200);
    // Typed at the boundary: fetch().json() is `unknown`, and an untyped snapshot let four
    // type errors sit in this file unnoticed, because this package had no typecheck script.
    const snapshot = (await response.json()) as {
      project: { slug: string };
      versions: { status: string }[];
      tools: { tool_name: string; api_method: string }[];
      calls: { tool_name: string; customer_id: string }[];
    };
    expect(snapshot.project.slug).toBe("helpdesk");
    expect(snapshot.versions.some((v) => v.status === "live")).toBe(true);
    expect(snapshot.tools).toContainEqual(
      expect.objectContaining({ tool_name: "create_ticket", api_method: "POST" }),
    );
    expect(snapshot.calls[0]).toMatchObject({ tool_name: "create_ticket", customer_id: "alice" });
    expect(JSON.stringify(snapshot)).not.toMatch(
      /Private dashboard test|inputs_fingerprint|app_key_secret_name/,
    );
    expect((await fetch(`${url}/missing-project/dashboard`)).status).toBe(404);
  });
  it("1. OURS: Alice can act, Sara removes her access, Alice's next request is refused", async () => {
    // Before: Alice can create a ticket.
    const before = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Before removal", description: "works" },
    });
    expect(isError(before.payload)).toBe(false);

    // Sara removes it, through the access API - no restart, no cache to clear.
    const res = await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
      reason: "left the team",
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, changed: true, previous: true });

    await hd.clearLog();

    // After: the very next request is refused, and HelpDesk is never called.
    const after = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "After removal", description: "must not exist" },
    });
    expect(isError(after.payload)).toBe(true);
    expect(shown(after.payload)).toMatch(/do not have permission/i);
    expect(await hd.requests()).toHaveLength(0);

    // And nothing was created: only the first ticket exists.
    const tickets = (await hd.tickets()) as { title: string }[];
    expect(tickets.map((t) => t.title)).toEqual(["Before removal"]);
  });

  it("2. OURS: granting access works the same way, from nothing", async () => {
    // Bob has no permission to create (the seed says allowed = false).
    const denied = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: await mintPass("bob", "helpdesk"),
      tool: "create_ticket",
      args: { title: "Bob tries", description: "x" },
    });
    expect(isError(denied.payload)).toBe(true);

    await sara.set("helpdesk", {
      customerId: "bob",
      toolName: "create_ticket",
      allowed: true,
      changedBy: "sara",
    });

    const allowed = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: await mintPass("bob", "helpdesk"),
      tool: "create_ticket",
      args: { title: "Bob now may", description: "x" },
    });
    expect(isError(allowed.payload)).toBe(false);
    const tickets = (await hd.tickets()) as { owner: string }[];
    expect(tickets.some((t) => t.owner === "bob")).toBe(true);
  });

  it("3. OURS (F2): a request already in flight finishes, the next one is refused", async () => {
    // HelpDesk will take half a second, so the removal lands mid-flight.
    await hd.slow(500);

    const inFlight = callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "In flight", description: "must complete" },
    });

    // Remove access while HelpDesk is still working on that call.
    await new Promise((r) => setTimeout(r, 150));
    const removal = await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
    });
    expect(removal.status).toBe(200);

    // The in-flight request finishes. A half-done action would be worse than either answer.
    const finished = await inFlight;
    expect(isError(finished.payload)).toBe(false);
    await hd.slow(0);

    const tickets = (await hd.tickets()) as { title: string }[];
    expect(tickets.map((t) => t.title)).toEqual(["In flight"]);

    // The NEXT request is refused.
    const next = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Next", description: "refused" },
    });
    expect(isError(next.payload)).toBe(true);
    expect((await hd.tickets()) as unknown[]).toHaveLength(1);
  });

  it("4. OURS: removal hides the tool from the list (C5)", async () => {
    const namesOf = (p: unknown) =>
      (((p as { result?: { tools?: { name: string }[] } })?.result?.tools ?? []) as { name: string }[]).map(
        (t) => t.name,
      );
    const before = (await listTools(rt.fetchHandler, { app: "helpdesk", pass: alicePass })).payload;
    expect(namesOf(before)).toContain("create_ticket");

    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
    });

    const after = (await listTools(rt.fetchHandler, { app: "helpdesk", pass: alicePass })).payload;
    expect(namesOf(after)).not.toContain("create_ticket");
    expect(namesOf(after)).toContain("list_my_tickets"); // her other access is untouched
  });

  it("4b. OURS: calling a tool that is NOT in her list is still refused AND recorded", async () => {
    // The point of registering every tool while filtering the list: a client that calls a
    // tool it cannot see must get our refusal and leave a trace, not a bare protocol error.
    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
    });
    await hd.clearLog();

    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket", // hidden from her list, called anyway
      args: { title: "Hidden", description: "x" },
    });

    // A refusal in words, not "tool not found".
    expect(isError(res.payload)).toBe(true);
    expect(shown(res.payload)).toMatch(/do not have permission/i);
    expect(res.raw).not.toMatch(/not found|disabled/i);

    // The app was never called, and the attempt is written down with all five checks.
    expect(await hd.requests()).toHaveLength(0);
    const rows = await rt.sql`
      select outcome, app_called, checks from action_record
      where tool_name = 'create_ticket' order by created_at desc limit 1`;
    const row = rows[0] as { outcome: string; app_called: boolean; checks: unknown };
    expect(row.outcome).toBe("refused");
    expect(row.app_called).toBe(false);
    const checks = row.checks as { check: string; passed: boolean }[];
    expect(checks.find((c) => c.check === "customer_allowed")?.passed).toBe(false);
  });

  it("5. OURS: every change is written down - who, what, from what, and why", async () => {
    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
      reason: "left the team",
    });
    await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: true,
      changedBy: "sara",
      reason: "came back",
    });

    const { changes } = (await sara.changes("helpdesk")) as {
      changes: {
        customer_id: string;
        tool_name: string;
        allowed: boolean;
        previous: boolean | null;
        changed_by: string;
        reason: string | null;
      }[];
    };
    const mine = changes.filter((c) => c.customer_id === "alice" && c.tool_name === "create_ticket");
    expect(mine).toHaveLength(2);
    // Newest first: the re-grant, then the removal.
    expect(mine[0]).toMatchObject({
      allowed: true,
      previous: false,
      changed_by: "sara",
      reason: "came back",
    });
    expect(mine[1]).toMatchObject({ allowed: false, previous: true, reason: "left the team" });
  });

  it("6. OURS: setting the same value again changes nothing and claims nothing", async () => {
    const res = await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: true, // already true
      changedBy: "sara",
    });
    expect(await res.json()).toMatchObject({ ok: true, changed: false, previous: true });

    const { changes } = (await sara.changes("helpdesk")) as { changes: unknown[] };
    expect(changes).toHaveLength(0); // no record of a change that did not happen
  });

  it("7. OURS: access cannot be set for a tool the live version does not have", async () => {
    const res = await sara.set("helpdesk", {
      customerId: "alice",
      toolName: "delete_everything",
      allowed: true,
      changedBy: "sara",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "that version has no such tool" });

    const { access } = (await sara.list("helpdesk")) as { access: { tool_name: string }[] };
    expect(access.map((a) => a.tool_name)).not.toContain("delete_everything");
  });

  it("8. OURS: who made the change is recorded, never guessed", async () => {
    const res = await fetch(`http://localhost:${REQUEST_HANDLER_PORT}/projects/helpdesk/access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ customerId: "alice", toolName: "create_ticket", allowed: false }),
    });
    expect(res.status).toBe(200); // no name was sent: it is the one who signed in
    const { changes } = (await sara.changes("helpdesk")) as { changes: { changed_by: string }[] };
    expect(changes[0]?.changed_by).toBe("sara");
  });
});
