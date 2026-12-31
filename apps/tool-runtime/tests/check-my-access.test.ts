/**
 * "You have no access yet": what a customer meets who may not use any tool.
 *
 * OURS. The app is never contacted, and the built-in tool gives nobody anything.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mintPass } from "../../../fixtures/dev-pass/src/mint.js";
import { push } from "../src/db/push.js";
import { seed } from "../src/db/seed-helpdesk.js";
import { callTool, callToolModern, listTools, runtime } from "./helpers.js";

const V1 = "ver_helpdesk_1";
const NAME = "check_my_access";
let rt: ReturnType<typeof runtime>;
let app: Server;
let contacted = 0;

type Listed = { name: string; description: string; _meta?: Record<string, unknown> };
const list = async (customer: string): Promise<Listed[]> =>
  (await listTools(rt.fetchHandler, { app: "helpdesk", pass: await mintPass(customer, "helpdesk") })).payload
    .result.tools;
const names = async (customer: string) => (await list(customer)).map((t) => t.name);
const check = async (customer: string, tool = NAME, args = {}) => {
  const { payload } = await callTool(rt.fetchHandler, {
    app: "helpdesk",
    pass: await mintPass(customer, "helpdesk"),
    tool,
    args,
  });
  return payload?.result as { isError?: boolean; content: { text: string }[] };
};
const records = () =>
  rt.sql`select customer_id, tool_name, outcome, app_called, checks, detail from action_record
    where project_slug = 'helpdesk' order by created_at`;
const allow = (customer: string) =>
  rt.sql`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
    values (${`t_${customer}`}, ${V1}, ${customer}, 'list_my_tickets', true)`;

beforeAll(async () => {
  app = createServer((_req, res) => {
    contacted++;
    res.end("[]");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  process.env.HELPDESK_BASE_URL = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  await push();
  rt = runtime();
});
beforeEach(async () => {
  await seed();
  contacted = 0;
});
afterAll(async () => {
  await seed();
  await rt.close();
  await rt.sql.end();
  app.close();
});

describe("a customer with no access", () => {
  it("sees one tool that is ours, and is told so, with the owner's contact", async () => {
    const tools = await list("carol");
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ name: NAME, _meta: { "com.gatehouse/built-in": true } });
    expect(tools[0]?.description).toContain("HelpDesk");
    const said = await check("carol");
    expect(said.isError).toBeFalsy();
    expect(said.content[0]?.text).toBe(
      "You have no access yet to the tools of HelpDesk. To ask for access, contact the owner of HelpDesk: support@example.com",
    );
    expect(contacted).toBe(0);
  });

  it("is not told which tools there are", async () => {
    const all = JSON.stringify([await list("carol"), await check("carol")]);
    for (const t of ["list_my_tickets", "create_ticket", "close_my_ticket"]) expect(all).not.toContain(t);
  });

  it("gets the same answer from a newer assistant, and with inputs it made up", async () => {
    const { payload } = await callToolModern(rt.fetchHandler, {
      app: "helpdesk",
      pass: await mintPass("carol", "helpdesk"),
      tool: NAME,
      args: { customerId: "alice" },
    });
    expect(JSON.stringify(payload)).toContain("You have no access yet");
    expect((await check("carol", NAME, { customerId: "alice" })).content[0]?.text).toContain("no access yet");
  });

  it("without a contact, is still told whom to ask", async () => {
    await rt.sql`update project set owner_contact = null where slug = 'helpdesk'`;
    expect((await check("carol")).content[0]?.text).toMatch(/contact the owner of HelpDesk\.$/);
  });

  it("each time is written down: refused, and the app not contacted", async () => {
    await check("carol");
    expect(await records()).toMatchObject([
      {
        customer_id: "carol",
        tool_name: NAME,
        outcome: "refused",
        app_called: false,
        checks: [
          { check: "pass_valid", passed: true },
          { check: "customer_allowed", passed: false },
        ],
      },
    ]);
  });

  it("still needs a valid pass", async () => {
    const none = await callTool(rt.fetchHandler, { app: "helpdesk", tool: NAME, args: {} });
    expect(none.status).toBe(401);
    expect(await records()).toHaveLength(0);
  });

  it("is refused a real tool as before", async () => {
    const r = await check("carol", "list_my_tickets");
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("do not have permission");
    expect(contacted).toBe(0);
  });

  it("before anything is published, the answer is the same", async () => {
    await rt.sql`update version set status = 'old' where id = ${V1}`;
    expect(await names("alice")).toEqual([NAME]);
    expect((await check("alice")).content[0]?.text).toContain("no access yet");
  });
});

describe("a customer with access", () => {
  it("does not see it, and sees only their own tools", async () => {
    expect(await names("bob")).toEqual(["list_my_tickets"]);
  });

  it("it goes away with the first access and comes back when the last is taken", async () => {
    await allow("carol");
    expect(await names("carol")).toEqual(["list_my_tickets"]);
    // An assistant that still has the old list is told to look again.
    const said = await check("carol");
    expect(said.content[0]?.text).toContain("You have access to tools of HelpDesk now");
    expect(await records()).toMatchObject([{ outcome: "success", app_called: false }]);
    expect(contacted).toBe(0);
    await rt.sql`update access_setting set allowed = false where id = 't_carol'`;
    expect(await names("carol")).toEqual([NAME]);
  });
});

it("a developer's own tool of that name stays theirs", async () => {
  await rt.sql`update capability_record set tool_name = ${NAME}
    where version_id = ${V1} and tool_name = 'list_my_tickets'`;
  await rt.sql`update access_setting set tool_name = ${NAME}
    where version_id = ${V1} and tool_name = 'list_my_tickets'`;
  expect(await names("carol")).toEqual([`gatehouse_${NAME}`]);
  expect((await check("carol", `gatehouse_${NAME}`)).content[0]?.text).toContain("no access yet");
  const [theirs] = await list("bob");
  expect(theirs?.name).toBe(NAME);
  expect(theirs?._meta).toBeUndefined();
  expect((await check("carol")).isError).toBe(true);
});
