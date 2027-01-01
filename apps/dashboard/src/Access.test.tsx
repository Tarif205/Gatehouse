import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Access, AccessView, ChooseWho, GroupForm } from "./Access";
import { CHOICES, type HistoryEntry, ids, inFull, sentence, state, type ToolAccess, whoMay } from "./choices";
import { exampleAccess } from "./data";

const { groups, tools } = exampleAccess;
const nothing = async () => {};
const page = (node: React.ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
const tool = (more: Partial<ToolAccess> = {}): ToolAccess => ({
  toolName: "end_it",
  effect: "Ends it.",
  risk: { level: "high", why: "It deletes or ends something." },
  choice: "nobody",
  customers: [],
  groups: [],
  denied: [],
  ...more,
});
const view = (data = exampleAccess, more = {}) =>
  page(
    <AccessView
      data={data}
      search=""
      readOnly={false}
      change={() => {}}
      editGroup={() => {}}
      history={() => {}}
      goToProposed={() => {}}
      {...more}
    />,
  );
const choose = (t: ToolAccess, all = groups) => page(<ChooseWho tool={t} groups={all} save={nothing} />);

describe("who may use each tool", () => {
  it("says it in words for each choice, with the denied ones", () => {
    expect(whoMay(tool(), groups)).toBe("Nobody yet");
    expect(whoMay(tool({ choice: "named", customers: ["a", "b"] }), groups)).toBe("a, b");
    expect(whoMay(tool({ choice: "groups", groups: ["pro", "gone"] }), groups)).toBe(
      "Plan: Pro, a deleted group",
    );
    expect(inFull(tool({ choice: "everyone", denied: ["bob"] }), groups)).toBe(
      "All signed-in customers. Denied: bob",
    );
    expect(inFull(tool(), groups)).toBe("Nobody yet");
  });

  it("the page has every tool, its risk, who may use it, and a button for each", () => {
    const html = view();
    for (const t of tools) expect(html).toContain(`Choose who may use ${t.toolName}`);
    for (const text of ["alice, maya", "Plan: Pro", "All signed-in customers", "Denied: bob", ">High<"]) {
      expect(html).toContain(text);
    }
    expect(html).toContain("Later they will come from your app’s own");
  });

  it("searching finds a tool by its customer", () => {
    const html = view(exampleAccess, { search: "MAYA" });
    expect(html).toContain("close_my_ticket");
    expect(html).not.toContain("list_my_tickets");
  });

  it("the example can be looked at, not changed", () => {
    const html = page(<Access slug="" example={exampleAccess} search="" goToProposed={() => {}} />);
    expect(html).toContain("This is example data");
    expect(html).toContain("Plan: Pro");
    for (const text of ["Choose who may use", ">Edit<", "> New<", "> History<"]) {
      expect(html).not.toContain(text);
    }
  });

  it("without a live tool, leads to the proposed ones", () => {
    const html = view({ version: null, tools: [], groups: [] });
    expect(html).toContain("No tool is live yet");
    expect(html).toContain("Go to Proposed tools");
    expect(html).toContain("None yet.");
  });
});

describe("choosing", () => {
  it("offers the four choices, each with its explanation, and starts at the present one", () => {
    const html = choose(tool());
    expect(CHOICES.map((c) => c.value)).toEqual(["nobody", "named", "groups", "everyone"]);
    for (const c of CHOICES) {
      expect(html).toContain(c.name);
      expect(html).toContain(c.means);
    }
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="nobody"/);
    expect(html).toContain("Denied always wins");
    expect(html).not.toContain("Your name"); // it comes from the sign-in
  });

  it("shows only the field that belongs to the choice", () => {
    expect(choose(tool())).not.toContain('name="customers"');
    const named = choose(tool({ choice: "named", customers: ["alice", "maya"], denied: ["bob"] }));
    expect(named).toMatch(/name="customers"[^>]*>alice\nmaya</);
    expect(named).toMatch(/name="denied"[^>]*>bob</);
    const picked = choose(tool({ choice: "groups", groups: ["pro"] }));
    expect(picked.match(/type="checkbox"[^>]*checked=""/g)).toHaveLength(1);
    expect(choose(tool({ choice: "groups" }), [])).toContain("There are none yet");
  });

  it("warns when a high risk is opened to everyone, and only then", () => {
    const warning = "High risk, for every customer";
    expect(choose(tool({ choice: "everyone" }))).toContain(warning);
    expect(choose(tool())).not.toContain(warning);
    expect(choose(tool({ choice: "everyone", risk: { level: "low", why: "" } }))).not.toContain(warning);
  });

  it("sends only what goes with the choice, and always the denied ones", () => {
    const fields = ["alice\n maya ,alice\n\n", ["pro"], "bob"] as const;
    const sent = (c: ToolAccess["choice"]) => state(c, fields[0], [...fields[1]], fields[2]);
    expect(sent("named")).toEqual({
      choice: "named",
      customers: ["alice", "maya"],
      groups: [],
      denied: ["bob"],
    });
    expect(sent("groups")).toEqual({ choice: "groups", customers: [], groups: ["pro"], denied: ["bob"] });
    for (const c of ["nobody", "everyone"] as const) {
      expect(sent(c)).toEqual({ choice: c, customers: [], groups: [], denied: ["bob"] });
    }
    expect(ids(" \n,")).toEqual([]);
  });
});

it("a group that is in use says what changing it does, and cannot be deleted", () => {
  const form = (usedBy: ToolAccess[], group = groups[0]) =>
    page(<GroupForm group={group} usedBy={usedBy} save={nothing} remove={nothing} />);
  expect(form([tool()])).toContain("can use end_it from their next call");
  expect(form([tool()])).toMatch(/<button[^>]*disabled=""[^>]*>Delete</);
  expect(form([])).toMatch(/<button(?![^>]*disabled)[^>]*>Delete</);
  expect(form([])).toMatch(/name="members"[^>]*>alice\nmaya\npriya</);
  const fresh = page(<GroupForm usedBy={[]} save={nothing} remove={nothing} />);
  expect(fresh).not.toContain(">Delete<");
});

it("the history reads as sentences", () => {
  const entry = (more: Partial<HistoryEntry>): HistoryEntry => ({
    what: "choice",
    at: "2026-12-31T00:00:00Z",
    by: "Sara",
    reason: null,
    tool_name: "end_it",
    before: null,
    after: null,
    ...more,
  });
  const s = (choice: string, more = {}) => ({ choice, customers: [], groups: [], denied: [], ...more });
  expect(
    sentence(
      entry({
        before: s("named", { customers: ["alice"] }),
        after: s("groups", { groups: ["Plan: Pro"], denied: ["bob"] }),
      }),
    ),
  ).toBe("end_it: from alice to Plan: Pro (denied: bob)");
  expect(sentence(entry({ after: s("everyone") }))).toBe("end_it: from nobody to all signed-in customers");
  expect(sentence(entry({ what: "customer", after: { customer: "bob", allowed: false } }))).toBe(
    "end_it: bob denied",
  );
  expect(sentence(entry({ what: "customer", after: { customer: "bob", allowed: true } }))).toBe(
    "end_it: bob allowed",
  );
  const group = (before: object | null, after: object | null) =>
    sentence(entry({ what: "group", before, after } as Partial<HistoryEntry>));
  const pro = { name: "Plan: Pro", members: ["alice"] };
  expect(group(null, pro)).toBe("Plan: Pro made, with alice");
  expect(group(pro, null)).toBe("Plan: Pro deleted. It had alice");
  expect(group(pro, { ...pro, members: [] })).toBe("Plan: Pro: from alice to nobody");
  expect(group(pro, { ...pro, name: "Plan: Max" })).toBe(
    "Plan: Pro, now called Plan: Max: from alice to alice",
  );
});
