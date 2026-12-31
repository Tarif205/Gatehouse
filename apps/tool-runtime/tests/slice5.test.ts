/**
 * Slice 5: "Sara publishes a version and the live tools change at the same link."
 *
 * Publishing generates nothing and deploys nothing (blueprint 8.2): a draft is marked
 * live and the one shared runtime serves it from the link the customer already has. The
 * part that was open until 19 Dec is what happens to the access Sara already set on the
 * version being replaced - blueprint 8.8:
 *
 *   unchanged tool -> access copied forward      changed tool -> no access, flagged
 *   new tool       -> no access                 removed tool -> access ends with its version
 *
 * Each test says which side it proves - OURS or THE APP'S. Everything here is OURS: the
 * developer's app knows nothing about versions.
 */

import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import {
  callTool,
  HELPDESK_PORT,
  hd,
  listTools,
  runtime,
  sara,
  startHelpDesk,
  startRequestHandler,
} from "./helpers.js";

let helpdesk: ChildProcess;
let handler: ChildProcess;
let rt: ReturnType<typeof runtime>;
let alicePass: string;

const isError = (p: Record<string, unknown> | null) => Boolean((p?.result as { isError?: boolean })?.isError);
const shown = (p: Record<string, unknown> | null) =>
  String(((p?.result as { content?: { text?: string }[] })?.content ?? [])[0]?.text ?? "");
const toolNames = (p: unknown) =>
  (((p as { result?: { tools?: { name: string }[] } })?.result?.tools ?? []) as { name: string }[])
    .map((t) => t.name)
    .sort();

type Prepared = {
  ok: boolean;
  copiedFrom: string | null;
  tools: { toolName: string; comparison: string; accessReview: string; access: unknown[] }[];
};
const prepareAndRead = async (app: string, versionId: string, by: string): Promise<Prepared> => {
  const res = await sara.prepare(app, versionId, by);
  return (await res.json()) as Prepared;
};

/** One tool as it is stored. Only the fields this slice cares about are spelled out. */
type DraftTool = {
  toolName: string;
  apiMethod?: string;
  apiPath?: string;
  effect?: string;
  needsConfirmation?: boolean;
  safeToRepeat?: boolean;
  description?: string;
  inputSchema?: Record<string, unknown>;
  connectionType?: string;
};

/** create_ticket's real inputs, so a published v2 accepts the same arguments v1 did. */
const CREATE_TICKET_INPUTS = {
  type: "object",
  properties: {
    title: { type: "string", minLength: 1, maxLength: 200 },
    description: { type: "string", maxLength: 5000 },
  },
  required: ["title"],
  additionalProperties: false,
};

/** close_my_ticket's real inputs, matching the seed. */
const CLOSE_TICKET_INPUTS = {
  type: "object",
  properties: {
    ticketId: { type: "integer", description: "Which of your tickets to close" },
  },
  required: ["ticketId"],
  additionalProperties: false,
};

/**
 * Makes a draft version. The analysis worker, which is what will really produce drafts,
 * does not exist yet (slice 7), so the test writes the records the worker would propose.
 */
async function makeDraft(number: number, tools: DraftTool[]): Promise<string> {
  const versionId = `ver_helpdesk_${number}`;
  await rt.sql`
    insert into version (id, project_slug, number, status)
    values (${versionId}, 'helpdesk', ${number}, 'draft')
    on conflict (id) do update set status = 'draft', number = ${number}`;
  await rt.sql`delete from capability_record where version_id = ${versionId}`;
  for (const t of tools) {
    await rt.sql`
      insert into capability_record
        (id, project_slug, version_id, tool_name, description, input_schema, connection_type,
         api_method, api_path, identity_mechanism, effect, needs_confirmation, safe_to_repeat,
         status, repeat_window_seconds, app_honours_request_id)
      values (${randomUUID()}, 'helpdesk', ${versionId}, ${t.toolName},
              ${t.description ?? `${t.toolName} description`},
              ${JSON.stringify(
                t.inputSchema ?? { type: "object", properties: {}, additionalProperties: false },
              )}::jsonb,
              ${t.connectionType ?? "http"}, ${t.apiMethod ?? "GET"}, ${t.apiPath ?? "/tickets"},
              ${JSON.stringify({
                type: "signed_token",
                header: "X-Platform-Identity",
                audience: "helpdesk",
                ttlSeconds: 60,
              })}::jsonb,
              ${t.effect ?? `${t.toolName} effect`}, ${t.needsConfirmation ?? false},
              ${t.safeToRepeat ?? true}, 'approved', 60, false)`;
  }
  return versionId;
}

/** Version 1's tools, exactly as the seed wrote them. */
const V1_TOOLS: DraftTool[] = [
  {
    toolName: "create_ticket",
    apiMethod: "POST",
    apiPath: "/tickets",
    effect: "Creates a support ticket owned by the signed-in customer.",
    safeToRepeat: false,
    inputSchema: CREATE_TICKET_INPUTS,
  },
  {
    toolName: "list_my_tickets",
    apiMethod: "GET",
    apiPath: "/tickets",
    effect: "Reads only the signed-in customer's own tickets. Changes nothing.",
    safeToRepeat: true,
  },
  {
    toolName: "close_my_ticket",
    apiMethod: "POST",
    apiPath: "/tickets/close",
    effect: "Closes one of your HelpDesk tickets. This cannot be undone.",
    safeToRepeat: false,
    needsConfirmation: true,
    inputSchema: CLOSE_TICKET_INPUTS,
  },
];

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
  // Back to: version 1 live, alice may create and list, bob may list only.
  await rt.sql`delete from access_change where version_id <> 'ver_helpdesk_1'`;
  await rt.sql`delete from access_setting where version_id <> 'ver_helpdesk_1'`;
  await rt.sql`delete from capability_record where version_id <> 'ver_helpdesk_1'`;
  await rt.sql`delete from version where id <> 'ver_helpdesk_1'`;
  await seed();
});

describe("slice 5 - publishing a version", () => {
  it("1. OURS: publishing changes the live tools at the SAME link", async () => {
    const before = await listTools(rt.fetchHandler, { app: "helpdesk", pass: alicePass });
    expect(toolNames(before.payload)).toEqual(["close_my_ticket", "create_ticket", "list_my_tickets"]);

    const v2 = await makeDraft(2, [
      ...V1_TOOLS,
      { toolName: "export_my_tickets", apiMethod: "GET", apiPath: "/tickets/export" },
    ]);
    await sara.prepare("helpdesk", v2, "sara");
    const published = await sara.publish("helpdesk", v2, "sara");
    expect(published.status).toBe(200);

    // Same URL, same pass, different tools. Nothing was deployed or restarted.
    const after = await listTools(rt.fetchHandler, { app: "helpdesk", pass: alicePass });
    expect(toolNames(after.payload)).toEqual(["close_my_ticket", "create_ticket", "list_my_tickets"]);
    // export_my_tickets is live but Alice has no access to it, so it is not in HER list.
    const all = await rt.sql`
      select tool_name from capability_record where version_id = ${v2} order by tool_name`;
    expect(all.map((r) => (r as { tool_name: string }).tool_name)).toContain("export_my_tickets");
  });

  it("2. OURS: an UNCHANGED tool keeps its access, and the copy is written down", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    const prepared = await prepareAndRead("helpdesk", v2, "sara");

    const unchanged = prepared.tools.find((t) => t.toolName === "create_ticket");
    expect(unchanged?.comparison).toBe("unchanged");

    // Pre-filled: Alice allowed, Bob not - exactly as on version 1.
    const { access } = (await sara.draftAccess("helpdesk", v2)) as {
      access: { customer_id: string; tool_name: string; allowed: boolean }[];
    };
    const create = access.filter((a) => a.tool_name === "create_ticket");
    expect(create).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ customer_id: "alice", allowed: true }),
        expect.objectContaining({ customer_id: "bob", allowed: false }),
      ]),
    );

    // Each copy says where it came from.
    const changes = await rt.sql`
      select customer_id, tool_name, reason, changed_by from access_change
      where version_id = ${v2} and tool_name = 'create_ticket'`;
    expect(changes.length).toBeGreaterThan(0);
    for (const c of changes) {
      expect((c as { reason: string }).reason).toBe("copied from v1");
      expect((c as { changed_by: string }).changed_by).toBe("sara");
    }

    // And after publishing, Alice can still act without Sara touching anything.
    await sara.publish("helpdesk", v2, "sara");
    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "Still works", description: "x" },
      requestId: "V2-1",
    });
    expect(isError(res.payload)).toBe(false);
  });

  it("3. OURS: a CHANGED tool loses its access and blocks publishing until confirmed", async () => {
    // Same NAME, different operation: read one ticket becomes delete one ticket.
    const v2 = await makeDraft(2, [
      { ...V1_TOOLS[0] } as DraftTool,
      {
        toolName: "list_my_tickets",
        apiMethod: "DELETE",
        apiPath: "/tickets",
        effect: "Deletes the signed-in customer's tickets.",
        safeToRepeat: false,
      },
    ]);
    const prepared = await prepareAndRead("helpdesk", v2, "sara");
    const changed = prepared.tools.find((t) => t.toolName === "list_my_tickets");
    expect(changed?.comparison).toBe("changed");
    expect(changed?.access).toEqual([]); // nobody is carried over

    // Publishing is refused while it is unconfirmed.
    const blocked = await sara.publish("helpdesk", v2, "sara");
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      error: expect.stringContaining("list_my_tickets"),
    });
    // Version 1 is untouched: customers are unaffected by a draft.
    const live = await rt.sql`select id from version where project_slug = 'helpdesk' and status = 'live'`;
    expect((live[0] as { id: string }).id).toBe("ver_helpdesk_1");

    // Sara confirms, and now it publishes - still with nobody allowed.
    expect((await sara.confirm("helpdesk", v2, "list_my_tickets", "sara")).status).toBe(200);
    expect((await sara.publish("helpdesk", v2, "sara")).status).toBe(200);

    const res = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "list_my_tickets",
      args: {},
    });
    expect(isError(res.payload)).toBe(true);
    expect(shown(res.payload)).toMatch(/do not have permission/i);
  });

  it("3b. OURS: effect or risk changing ALONE resets access, with the operation untouched", async () => {
    // The dangerous case: the same call to the same path, but the tool is now riskier.
    // Nothing about the operation changed, so comparing method and path alone would
    // carry every existing permission straight over.
    const cases: { label: string; tool: DraftTool }[] = [
      {
        label: "effect",
        tool: { ...(V1_TOOLS[0] as DraftTool), effect: "Creates a ticket AND emails the whole team." },
      },
      {
        label: "needs confirmation",
        tool: { ...(V1_TOOLS[0] as DraftTool), needsConfirmation: true },
      },
      {
        label: "safe to repeat",
        tool: { ...(V1_TOOLS[0] as DraftTool), safeToRepeat: true },
      },
      {
        // How the app is reached is part of what the tool does, so moving from an HTTP
        // call to a Phase 2 adapter resets access too.
        label: "connection type",
        tool: { ...(V1_TOOLS[0] as DraftTool), connectionType: "adapter" },
      },
    ];

    for (const c of cases) {
      await rt.sql`delete from access_change where version_id = 'ver_helpdesk_2'`;
      await rt.sql`delete from access_setting where version_id = 'ver_helpdesk_2'`;
      const v2 = await makeDraft(2, [c.tool, V1_TOOLS[1] as DraftTool]);
      const prepared = await prepareAndRead("helpdesk", v2, "sara");
      const tool = prepared.tools.find((t) => t.toolName === "create_ticket");

      expect(tool?.comparison, `${c.label} changed`).toBe("changed");
      expect(tool?.access, `${c.label} changed`).toEqual([]);
      expect(tool?.accessReview, `${c.label} changed`).toBe("pending");
    }
  });

  it("4. OURS: a description change alone does NOT reset access", async () => {
    // The permission question has not changed, so Sara is not made to re-approve it.
    const v2 = await makeDraft(2, [
      { ...(V1_TOOLS[0] as DraftTool), description: "A much clearer description." },
      V1_TOOLS[1] as DraftTool,
    ]);
    const prepared = await prepareAndRead("helpdesk", v2, "sara");
    const tool = prepared.tools.find((t) => t.toolName === "create_ticket");
    expect(tool?.comparison).toBe("unchanged");
  });

  it("5. OURS: a NEW tool starts with no access", async () => {
    const v2 = await makeDraft(2, [
      ...V1_TOOLS,
      { toolName: "export_my_tickets", apiMethod: "GET", apiPath: "/tickets/export" },
    ]);
    const prepared = await prepareAndRead("helpdesk", v2, "sara");
    const fresh = prepared.tools.find((t) => t.toolName === "export_my_tickets");
    expect(fresh?.comparison).toBe("new");
    expect(fresh?.access).toEqual([]);
  });

  it("6. OURS: a REMOVED tool's access ends with its version", async () => {
    const v2 = await makeDraft(2, [V1_TOOLS[0] as DraftTool]); // list_my_tickets dropped
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");

    const carried = await rt.sql`
      select count(*)::int as n from access_setting
      where version_id = ${v2} and tool_name = 'list_my_tickets'`;
    expect((carried[0] as { n: number }).n).toBe(0);

    // Version 1 still has its own settings - they are not deleted, just no longer live.
    const old = await rt.sql`
      select count(*)::int as n from access_setting
      where version_id = 'ver_helpdesk_1' and tool_name = 'list_my_tickets'`;
    expect((old[0] as { n: number }).n).toBeGreaterThan(0);
  });

  it("7. OURS: pre-filled is not decided - Sara can change it before publishing", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    await sara.prepare("helpdesk", v2, "sara");

    // She takes Alice's create access away on the DRAFT. Version 1 is still live, so Alice
    // is unaffected until the moment it is published.
    await sara.setDraftAccess("helpdesk", v2, {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
      reason: "not for Alice in v2",
    });

    const stillWorks = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "v1 still live", description: "x" },
      requestId: "V2-7a",
    });
    expect(isError(stillWorks.payload)).toBe(false);

    await sara.publish("helpdesk", v2, "sara");

    const nowRefused = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "v2 live", description: "x" },
      requestId: "V2-7b",
    });
    expect(isError(nowRefused.payload)).toBe(true);
    expect(shown(nowRefused.payload)).toMatch(/do not have permission/i);
  });

  it("8. OURS: rollback restores the previous version and its own access, but nobody denied since", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    await sara.prepare("helpdesk", v2, "sara");
    await sara.setDraftAccess("helpdesk", v2, {
      customerId: "alice",
      toolName: "create_ticket",
      allowed: false,
      changedBy: "sara",
    });
    await sara.publish("helpdesk", v2, "sara");

    const refused = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "under v2", description: "x" },
      requestId: "V2-8a",
    });
    expect(isError(refused.payload)).toBe(true);

    // One step back.
    const back = await sara.rollback("helpdesk", "sara");
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ nowLive: "ver_helpdesk_1", wasLive: v2 });

    // Version 1's own access is back, because access belongs to the version. Until 31 Dec that let
    // Alice in again. The owner decided that who is denied now stays denied.
    const { access } = (await sara.list("helpdesk")) as {
      access: { customer_id: string; tool_name: string; allowed: boolean }[];
    };
    const now = Object.fromEntries(access.map((a) => [`${a.customer_id} ${a.tool_name}`, a.allowed]));
    expect(now).toMatchObject({ "alice create_ticket": false, "alice list_my_tickets": true });
    const still = await callTool(rt.fetchHandler, {
      app: "helpdesk",
      pass: alicePass,
      tool: "create_ticket",
      args: { title: "after rollback", description: "x" },
      requestId: "V2-8b",
    });
    expect(isError(still.payload)).toBe(true);
  });

  it("9. OURS: only one version of an app is ever live", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");

    const live = await rt.sql`
      select id from version where project_slug = 'helpdesk' and status = 'live'`;
    expect(live).toHaveLength(1);

    // The database refuses a second live version, so no code path can produce one.
    await expect(rt.sql`update version set status = 'live' where id = 'ver_helpdesk_1'`).rejects.toThrow(
      /duplicate key|unique/i,
    );
  });

  it("10. OURS: a draft cannot be published twice, and a live version is not a draft", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    await sara.prepare("helpdesk", v2, "sara");
    expect((await sara.publish("helpdesk", v2, "sara")).status).toBe(200);

    const again = await sara.publish("helpdesk", v2, "sara");
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "that version is not a draft" });
  });

  it("11. OURS: who published it, and what its access came from, are recorded", async () => {
    const v2 = await makeDraft(2, V1_TOOLS);
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");

    const rows = await rt.sql`
      select published_by, access_copied_from, published_at from version where id = ${v2}`;
    expect(rows[0]).toMatchObject({
      published_by: "sara",
      access_copied_from: "ver_helpdesk_1",
    });
    expect((rows[0] as { published_at: Date | null }).published_at).not.toBeNull();
  });

  it("12. OURS: review shows the tools and their access without changing anything", async () => {
    const v2 = await makeDraft(2, [
      V1_TOOLS[0] as DraftTool,
      { toolName: "list_my_tickets", apiMethod: "DELETE", apiPath: "/tickets", effect: "Deletes." },
    ]);
    await sara.prepare("helpdesk", v2, "sara");

    const first = (await sara.review("helpdesk", v2)) as { tools: { toolName: string }[] };
    const second = (await sara.review("helpdesk", v2)) as { tools: { toolName: string }[] };
    expect(second).toEqual(first); // reading review twice changes nothing

    const flagged = (first.tools as { toolName: string; accessReview: string }[]).find(
      (t) => t.toolName === "list_my_tickets",
    );
    expect(flagged?.accessReview).toBe("pending");
  });
});
