/**
 * Who may use a tool: nobody yet, named customers, groups/plans/roles, or everyone signed in - and
 * a denied customer, who is refused whatever is chosen. Set through the real API, and looked at the
 * way a customer meets it: a call, the tool list, and whether the app was contacted.
 *
 * Everything here is OURS. The app knows nothing about any of it.
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { chooseAccess } from "../../request-handler/src/access-choices.js";
import { makeSql } from "../../request-handler/src/db.js";
import { publishIn } from "../../request-handler/src/publishing.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { isAllowedNow } from "../src/tool-loader.js";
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

type State = { choice: string; customers: string[]; groups: string[]; denied: string[] };
type Tool = State & { toolName: string; risk: { level: string } };
type Choices = {
  version: { number: number } | null;
  tools: Tool[];
  groups: { id: string; name: string; members: string[] }[];
};

let helpdesk: ChildProcess;
let handler: ChildProcess;
let rt: ReturnType<typeof runtime>;
const TOOL = "list_my_tickets";
const V1 = "ver_helpdesk_1";
const OTHER = "access-other";
const REFUSED = /do not have permission/i;

const url = (path: string, app = "helpdesk") =>
  `http://localhost:${REQUEST_HANDLER_PORT}/projects/${app}/${path}`;
// biome-ignore lint/suspicious/noExplicitAny: each test says what it expects of the answer
const get = async (path: string, app?: string): Promise<any> => (await fetch(url(path, app))).json();
const send = async (path: string, body: object, app?: string) => {
  const res = await fetch(url(path, app), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, never> & { error: string } };
};
const choices = (app?: string): Promise<Choices> => get("access/choices", app);
const now = async (toolName = TOOL): Promise<State> => {
  const t = (await choices()).tools.find((x) => x.toolName === toolName);
  if (!t) throw new Error(`no ${toolName}`);
  return { choice: t.choice, customers: t.customers, groups: t.groups, denied: t.denied };
};
const to = (choice: string, more: Partial<State> = {}): State => ({
  choice,
  customers: [],
  groups: [],
  denied: [],
  ...more,
});
/** Saves a choice as the page does: with what it shows at that moment. */
const choose = async (state: State, toolName = TOOL, more = {}) =>
  send("access/choices", { toolName, to: state, was: await now(toolName), by: "sara", ...more });
const group = async (name: string, members: string[], more = {}, app?: string) => {
  const r = await send("access/groups", { kind: "plan", name, members, by: "sara", ...more }, app);
  return { ...r, id: (r.body as unknown as { id: string }).id };
};

/** One real call. Says whether it was let through, and whether the app heard of it. */
async function call(customer: string, app = "helpdesk") {
  await hd.clearLog();
  const { payload } = await callTool(rt.fetchHandler, {
    app,
    pass: await mintPass(customer, "helpdesk"),
    tool: TOOL,
    args: {},
    requestId: randomUUID(),
  });
  const result = payload?.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
  const text = String(result?.content?.[0]?.text ?? "");
  const seen = (await hd.requests()) as { requests: unknown[] } | unknown[];
  const contacted = (Array.isArray(seen) ? seen : seen.requests).length > 0;
  if (result && !result.isError && contacted) return "yes";
  return REFUSED.test(text) && !contacted ? "no" : `unexpected: ${text}, contacted ${contacted}`;
}
const listed = async (customer: string) => {
  const { payload } = await listTools(rt.fetchHandler, {
    app: "helpdesk",
    pass: await mintPass(customer, "helpdesk"),
  });
  return payload.result.tools.map((t: { name: string }) => t.name) as string[];
};

/** Version 2, with version 1's tools as they are, except where a test says otherwise. */
async function draft(change: Record<string, string> = {}) {
  await rt.sql`insert into version (id, project_slug, number, status)
    values ('ver_helpdesk_2', 'helpdesk', 2, 'draft')`;
  const rows = await rt.sql`select * from capability_record where version_id = ${V1}`;
  for (const r of rows) {
    await rt.sql`insert into capability_record ${rt.sql({
      ...r,
      id: randomUUID(),
      version_id: "ver_helpdesk_2",
      input_schema: JSON.stringify(r.input_schema),
      identity_mechanism: JSON.stringify(r.identity_mechanism),
      effect: change[r.tool_name] ?? r.effect,
    } as never)}`;
  }
  return "ver_helpdesk_2";
}

const clean = async () => {
  await rt.sql`delete from access_change where version_id in (select id from version where project_slug = ${OTHER})`;
  await rt.sql`delete from version where project_slug = ${OTHER}`;
  await rt.sql`delete from project where slug = ${OTHER}`;
};

beforeAll(async () => {
  process.env.HELPDESK_BASE_URL = `http://localhost:${HELPDESK_PORT}`;
  await push();
  helpdesk = await startHelpDesk();
  handler = await startRequestHandler();
  rt = runtime();
});
afterAll(async () => {
  await clean();
  await seed();
  await rt.close();
  await rt.sql.end();
  helpdesk.kill();
  handler.kill();
});
beforeEach(async () => {
  await hd.reset();
  await clean();
  await seed(); // alice and bob are both named for list_my_tickets
});

describe("the four choices, in real calls", () => {
  it("what was set before this existed still counts, and reads as named customers", async () => {
    expect(await now()).toEqual(to("named", { customers: ["alice", "bob"] }));
    expect(await now("create_ticket")).toEqual(to("named", { customers: ["alice"], denied: ["bob"] }));
    expect(await call("alice")).toBe("yes");
    expect(await call("carol")).toBe("no");
  });

  it("nobody yet: a new tool starts there, and no call reaches the app", async () => {
    const v2 = await draft();
    await rt.sql`update capability_record set tool_name = 'brand_new'
      where version_id = ${v2} and tool_name = 'create_ticket'`;
    await sara.prepare("helpdesk", v2, "sara");
    expect((await sara.publish("helpdesk", v2, "sara")).status).toBe(200);
    expect(await now("brand_new")).toEqual(to("nobody"));
    for (const c of ["alice", "bob"]) {
      expect(await isAllowedNow(rt.db, v2, c, "brand_new")).toBe(false);
      expect(await listed(c)).not.toContain("brand_new");
    }

    expect((await choose(to("nobody"))).status).toBe(200);
    expect(await call("alice")).toBe("no");
    expect(await listed("alice")).not.toContain(TOOL);
  });

  it("named: those customers and nobody else", async () => {
    expect((await choose(to("named", { customers: ["carol"] }))).status).toBe(200);
    expect(await call("carol")).toBe("yes");
    expect(await call("alice")).toBe("no");
    expect(await listed("carol")).toEqual([TOOL]);
  });

  it("everyone: any valid pass, but still not without one, and not for another tool", async () => {
    expect((await choose(to("everyone"))).status).toBe(200);
    expect(await call("somebody-new")).toBe("yes");
    expect(await listed("somebody-new")).toEqual([TOOL]);
    expect(await isAllowedNow(rt.db, V1, "", TOOL)).toBe(false);
    const none = await callTool(rt.fetchHandler, { app: "helpdesk", tool: TOOL, args: {} });
    expect(none.status).toBe(401);
  });

  it("groups: being taken out counts from the very next call, with the same pass", async () => {
    const pro = await group("Pro", ["carol"]);
    const staff = await group("Staff", ["dave"], { kind: "role" });
    await group("Free", ["erin"]);
    expect((await choose(to("groups", { groups: [pro.id, staff.id] }))).status).toBe(200);
    expect(await call("carol")).toBe("yes");
    expect(await call("dave")).toBe("yes");
    expect(await call("erin")).toBe("no");
    expect(await call("alice")).toBe("no"); // named before, and that ended with this choice
    // A leftover "allowed" beside the choice gives nothing, and is not shown as if it did.
    await rt.sql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
      values (${randomUUID()}, ${V1}, 'alice', ${TOOL}, true)`;
    expect(await call("alice")).toBe("no");
    expect(await now()).toEqual(to("groups", { groups: [pro.id, staff.id].sort() }));

    await group("Pro", ["erin"], { id: pro.id, was: ["carol"] });
    expect(await call("carol")).toBe("no");
    expect(await listed("carol")).toEqual(["check_my_access"]);
    expect(await call("erin")).toBe("yes");
  });

  it("denied wins over every choice, and over being in a group", async () => {
    const pro = await group("Pro", ["bob", "carol"]);
    for (const state of [
      to("everyone", { denied: ["bob"] }),
      to("groups", { groups: [pro.id], denied: ["bob"] }),
      to("named", { customers: ["carol"], denied: ["bob"] }),
    ]) {
      expect((await choose(state)).status).toBe(200);
      expect(await now()).toEqual(state);
      expect(await call("bob"), state.choice).toBe("no");
      expect(await listed("bob"), state.choice).not.toContain(TOOL);
      expect(await call("carol"), state.choice).toBe("yes");
    }
  });

  it("going back to nobody leaves nothing behind that could count later", async () => {
    await choose(to("everyone"));
    expect(await call("alice")).toBe("yes");
    await choose(to("nobody"));
    expect(await call("alice")).toBe("no");
    expect(await rt.sql`select 1 from access_rule where version_id = ${V1}`).toHaveLength(0);
    expect(
      await rt.sql`select 1 from access_setting where version_id = ${V1} and tool_name = ${TOOL}`,
    ).toHaveLength(0);
  });
});

describe("another project", () => {
  it("its groups give nothing here, and cannot be used, changed or deleted from here", async () => {
    await rt.sql`insert into project (slug, name, api_base_url, app_key_secret_name)
      values (${OTHER}, 'Other', 'http://localhost:1', 'NONE')`;
    const theirs = await group("Pro", ["carol"], {}, OTHER);
    expect(theirs.status).toBe(200);
    expect((await choices()).groups).toEqual([]);
    expect(await choose(to("groups", { groups: [theirs.id] }))).toMatchObject({ status: 409 });
    expect(await group("Mine", ["x"], { id: theirs.id, was: ["carol"] })).toMatchObject({ status: 409 });
    expect(await send(`access/groups/${theirs.id}/delete`, { by: "sara" })).toMatchObject({ status: 409 });
    expect((await choices(OTHER)).groups).toMatchObject([{ name: "Pro", members: ["carol"] }]);
    // Even if such a rule were in the database, the runtime does not follow it.
    await rt.sql`insert into access_rule values (${V1}, ${TOOL}, 'groups', ${[theirs.id]})`;
    expect(await call("carol")).toBe("no");
  });

  it("a version of another project shows nothing", async () => {
    await rt.sql`insert into project (slug, name, api_base_url, app_key_secret_name)
      values (${OTHER}, 'Other', 'http://localhost:1', 'NONE')`;
    expect(await get(`versions/${V1}/choices`, OTHER)).toMatchObject({ version: null, tools: [] });
    expect((await get(`versions/${V1}/choices`)).tools).toHaveLength(3);
  });
});

describe("saving", () => {
  it("is refused when somebody changed it meanwhile, and changes nothing", async () => {
    const was = await now();
    await sara.set("helpdesk", { customerId: "bob", toolName: TOOL, allowed: false, changedBy: "omar" });
    const late = await send("access/choices", { toolName: TOOL, to: to("everyone"), was, by: "sara" });
    expect(late).toMatchObject({ status: 409, body: { error: expect.stringContaining("somebody changed") } });
    expect(await now()).toEqual(to("named", { customers: ["alice"], denied: ["bob"] }));
  });

  it("refuses what does not fit together, or has no name with it", async () => {
    const was = await now();
    const bad: [string, object][] = [
      ["Name at least one", { to: to("named") }],
      ["Choose at least one", { to: to("groups") }],
      ["Named customers only go", { to: to("everyone", { customers: ["a"] }) }],
      ["Groups only go", { to: to("everyone", { groups: ["g"] }) }],
      ["both allowed and denied", { to: to("named", { customers: ["bob"], denied: [" bob "] }) }],
      ["Choose who may use it", { to: to("anyone") }],
      ["on one line", { to: to("nobody", { denied: ["a\nb"] }) }],
      ["", { to: to("everyone"), force: true }],
      ["", { to: { ...to("everyone"), except: [] } }],
    ];
    for (const [reason, more] of bad) {
      const r = await send("access/choices", { toolName: TOOL, was, by: "sara", ...more });
      expect(r.status, JSON.stringify(more)).toBe(422);
      expect(r.body.error).toContain(reason);
    }
    const missing = await send("access/choices", { toolName: "nope", to: to("everyone"), was, by: "sara" });
    expect(missing.status).toBe(409);
    expect((await choose(to("groups", { groups: ["no-such-group"] }))).status).toBe(409);
    expect(await now()).toEqual(was);
  });

  it("writes down who, why, before and after, and nothing when nothing changed", async () => {
    const pro = await group("Pro", ["carol"]);
    await choose(to("groups", { groups: [pro.id], denied: ["bob"] }), TOOL, { reason: "Paid only" });
    expect((await choose(to("groups", { groups: [pro.id], denied: ["bob"] }))).body).toMatchObject({
      changed: false,
    });
    await group("Max", [], { id: pro.id, was: ["carol"] });
    const { history } = await get("access/history");
    expect(history).toHaveLength(3);
    expect(history[0]).toMatchObject({
      what: "group",
      before: { name: "Plan: Pro", members: ["carol"] },
      after: { name: "Plan: Max", members: [] },
    });
    // The name it had then, although it is called something else now.
    expect(history[1]).toMatchObject({
      what: "choice",
      by: "sara",
      reason: "Paid only",
      tool_name: TOOL,
      before: { choice: "named", customers: ["alice", "bob"] },
      after: { choice: "groups", groups: ["Plan: Pro"], denied: ["bob"] },
    });
  });

  it("the older one-customer address can deny beside a rule and lift that, but not add a name", async () => {
    await choose(to("everyone"));
    const set = async (customerId: string, allowed: boolean) =>
      (await sara.set("helpdesk", { customerId, toolName: TOOL, allowed, changedBy: "sara" })).status;
    expect(await set("bob", false)).toBe(200);
    expect(await call("bob")).toBe("no");
    expect(await set("bob", true)).toBe(200);
    expect(await call("bob")).toBe("yes");
    expect(await now()).toEqual(to("everyone"));
    expect(await set("alice", true)).toBe(409);
    const { history } = await get("access/history");
    expect(history[0]).toMatchObject({ what: "customer", after: { customer: "bob", allowed: true } });
  });
});

describe("groups", () => {
  it("one in use cannot be deleted, and one that is free can", async () => {
    const pro = await group("Pro", ["carol"]);
    await choose(to("groups", { groups: [pro.id] }));
    const remove = () => send(`access/groups/${pro.id}/delete`, { by: "sara" });
    expect(await remove()).toMatchObject({ status: 409, body: { error: expect.stringContaining(TOOL) } });
    expect(await call("carol")).toBe("yes");
    await choose(to("nobody"));
    expect((await remove()).status).toBe(200);
    expect((await choices()).groups).toEqual([]);
    expect((await get("access/history")).history[0]).toMatchObject({ what: "group", after: null });
  });

  it("refuses a second one with the same name, a stale form, and an unknown project", async () => {
    const pro = await group("Pro", ["carol"]);
    expect((await group("pro", [])).status).toBe(409);
    expect((await group("pro", [], { kind: "role" })).status).toBe(200);
    expect((await group("Pro", ["x"], { id: pro.id, was: [] })).status).toBe(409);
    expect((await group("Pro", ["x"], { id: pro.id })).status).toBe(409);
    expect((await group(" ", [])).status).toBe(422);
    expect((await group("Team", [], { kind: "team" })).status).toBe(422);
    expect((await group("Pro", [], {}, "no-such-project")).status).toBe(404);
    expect((await choices()).groups.find((g) => g.id === pro.id)?.members).toEqual(["carol"]);
  });
});

describe("a new version", () => {
  it("an unchanged tool keeps its choice, with a record of where it came from", async () => {
    const pro = await group("Pro", ["carol"]);
    await choose(to("groups", { groups: [pro.id], denied: ["bob"] }));
    const v2 = await draft();
    await sara.prepare("helpdesk", v2, "sara");
    expect((await sara.prepare("helpdesk", v2, "sara")).status).toBe(200); // again, and still only once
    expect((await sara.publish("helpdesk", v2, "sara")).status).toBe(200);
    expect(await now()).toEqual(to("groups", { groups: [pro.id], denied: ["bob"] }));
    expect(await call("carol")).toBe("yes");
    expect(await call("bob")).toBe("no");
    const copied = (await get("access/history")).history.filter((h: { what: string }) => h.what === "choice");
    expect(copied).toHaveLength(1);
    expect(copied[0]).toMatchObject({ reason: "copied from v1", after: { groups: ["Plan: Pro"] } });
  });

  it("a changed tool is for nobody again, but whoever was denied stays denied", async () => {
    await choose(to("everyone", { denied: ["bob"] }));
    const v2 = await draft({
      [TOOL]: "Lists every ticket of the whole company.",
      create_ticket: "Creates a ticket for anybody.",
    });
    const res = await sara.prepare("helpdesk", v2, "sara");
    const prepared = (await res.json()) as { tools: Tool[] };
    expect(prepared.tools.find((t: Tool) => t.toolName === TOOL)).toMatchObject({
      comparison: "changed",
      access: [],
      stillDenied: ["bob"],
    });
    await sara.confirm("helpdesk", v2, TOOL, "sara");
    await sara.confirm("helpdesk", v2, "create_ticket", "sara");
    expect((await sara.publish("helpdesk", v2, "sara")).status).toBe(200);
    expect(await now()).toEqual(to("nobody", { denied: ["bob"] }));
    expect(await now("create_ticket")).toEqual(to("nobody", { denied: ["bob"] })); // alice was named
    expect(await call("alice")).toBe("no");
    await choose({ ...(await now()), choice: "everyone" });
    expect(await call("bob")).toBe("no");
    expect(await call("alice")).toBe("yes");
  });

  it("rolling back brings back the choice of that version", async () => {
    await choose(to("everyone"));
    const v2 = await draft();
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");
    await choose(to("nobody"));
    expect(await call("carol")).toBe("no");
    expect((await sara.rollback("helpdesk", "sara")).status).toBe(200);
    expect(await now()).toEqual(to("everyone"));
    expect(await call("carol")).toBe("yes");
  });

  it("rolling back keeps every denial, and writes down where it came from", async () => {
    await choose(to("everyone"));
    await choose(to("everyone"), "close_my_ticket");
    const v2 = await draft();
    await rt.sql`update capability_record set tool_name = 'brand_new'
      where version_id = ${v2} and tool_name = 'create_ticket'`;
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");
    await choose(to("everyone", { denied: ["bob", "new-face"] }));
    await choose(to("nobody", { denied: ["bob"] }), "brand_new");
    expect((await sara.rollback("helpdesk", "omar")).status).toBe(200);

    expect(await now()).toEqual(to("everyone", { denied: ["bob", "new-face"] }));
    expect(await call("bob")).toBe("no");
    expect(await call("new-face")).toBe("no");
    expect(await call("carol")).toBe("yes");
    expect(await now("close_my_ticket")).toEqual(to("everyone")); // denied there for nothing
    const rows = await rt.sql`select customer_id, previous, changed_by, reason from access_change
      where version_id = ${V1} and tool_name = ${TOOL} and customer_id in ('bob', 'new-face') order by customer_id`;
    const from = { changed_by: "omar", reason: "still denied, from v2", previous: null };
    expect(rows.map((r) => ({ ...r }))).toEqual([
      { customer_id: "bob", ...from },
      { customer_id: "new-face", ...from },
    ]);

    // Version 1 has no brand_new. When it comes back in a later version, Bob is still denied.
    await rt.sql`update version set status = 'draft' where id = ${v2}`;
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");
    expect(await now("brand_new")).toEqual(to("nobody", { denied: ["bob"] }));
  });

  it("rolling back changes nothing for anybody else, and records only what it changed", async () => {
    const v2 = await draft();
    await sara.prepare("helpdesk", v2, "sara");
    await sara.publish("helpdesk", v2, "sara");
    await choose(to("named", { customers: ["bob"], denied: ["alice"] }));
    await sara.rollback("helpdesk", "sara");
    expect(await now()).toEqual(to("named", { customers: ["bob"], denied: ["alice"] }));
    expect(await now("create_ticket")).toEqual(to("named", { customers: ["alice"], denied: ["bob"] }));
    expect(await call("alice")).toBe("no");
    expect(await call("bob")).toBe("yes");
    const rows =
      await rt.sql`select customer_id, tool_name, previous from access_change where version_id = ${V1}`;
    expect(rows.map((r) => ({ ...r }))).toEqual([{ customer_id: "alice", tool_name: TOOL, previous: true }]);
  });

  it("access removed while a version is being published is not lost", async () => {
    await choose(to("everyone"));
    const v2 = await draft();
    await sara.prepare("helpdesk", v2, "sara");
    let removing: ReturnType<typeof chooseAccess> | undefined;
    let done = false;
    const own = makeSql(process.env.DATABASE_URL);
    await own.begin(async (tx) => {
      expect((await publishIn(tx, "helpdesk", v2, "sara")).ok).toBe(true);
      const state = { choice: "everyone", customers: [], groups: [], denied: [] } as const;
      removing = chooseAccess(own, "helpdesk", {
        toolName: TOOL,
        to: { ...state, choice: "nobody", customers: [], groups: [], denied: [] },
        was: { ...state, customers: [], groups: [], denied: [] },
        by: "sara",
      });
      removing.then(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(false); // it waits, and then counts for the new version
    });
    expect(await removing).toEqual({ ok: true, changed: true });
    await own.end();
    expect(await now()).toEqual(to("nobody"));
    expect(await call("alice")).toBe("no");
  });
});
