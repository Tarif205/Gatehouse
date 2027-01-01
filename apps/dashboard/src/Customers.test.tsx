import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DEMO_LABEL } from "./analyses";
import { type DemoState, rows, type Step, toArgs, verdict } from "./assistants";
import { Customers, CustomersView, LineView, signInProblem, ToolForm } from "./Customers";

const tool = (name: string) => ({
  name,
  inputSchema: {
    type: "object",
    properties: { id: { type: "integer" }, note: { type: "string" } },
    required: ["id"],
  },
});
const state = (over: Partial<DemoState> = {}): DemoState => ({
  model: null,
  customers: [
    { slot: "first", id: "alice", tools: [tool("look"), tool("change")] },
    { slot: "second", id: "bob", tools: [tool("look")] },
  ],
  ...over,
});
const page = (s: DemoState) =>
  renderToStaticMarkup(<CustomersView state={s} slug="shop" changed={() => {}} />);
const step = (over: Partial<Step> = {}): Step => ({
  tool: "change",
  args: { id: 7 },
  chosenBy: null,
  text: "ok",
  recorded: { outcome: "success", appCalled: true },
  ...over,
});
const line = (s: Step, answered?: string) =>
  renderToStaticMarkup(
    <LineView line={{ kind: "step", step: s, answered }} busy={false} answer={() => {}} />,
  );

it("says what is simulated, with or without an AI model", () => {
  expect(page(state())).toContain("no AI is involved");
  expect(page(state({ model: "free-model" }))).toContain("simulated: free-model");
  for (const s of [state(), state({ model: "free-model" })]) {
    expect(page(s)).toContain(DEMO_LABEL);
    expect(page(s)).toContain("The sign-in, the tools, the permission checks");
  }
});

it("offers both the same tools, and marks the one Bob has no access to", () => {
  const [, alice, bob] = page(state()).split("<section");
  expect(alice).toContain("may use 2 of 2 tools");
  expect(alice).not.toContain("has no access");
  expect(bob).toContain("may use 1 of 2 tools");
  expect(bob).toContain("Bob has no access");
  expect(bob).toContain("change");
});

it("a place where nobody signed in offers the sign-in, and no tool", () => {
  const nobody = { slot: "second", id: null, tools: [] };
  const [, alice, second] = page(state({ customers: [state().customers[0]!, nobody] })).split("<section");
  expect(alice).toContain("may use 2 of 2 tools");
  expect(alice).toContain("Sign Alice out");
  expect(second).toContain("Nobody is signed in here");
  expect(second).toContain('href="/demo/sign-in?app=shop&amp;slot=second"');
  expect(second).not.toContain("change");
  expect(second).not.toContain("_PASSWORD"); // those people exist only at HelpDesk
  // With nobody there, a missing tool says nothing.
  expect(page(state({ customers: [nobody] }))).not.toContain("No tool to use yet");
});

it("says why somebody is back without being signed in", () => {
  expect(signInProblem("?project=shop")).toBe("");
  expect(signInProblem("?problem=sign-in")).toContain("Nobody was signed in");
  expect(signInProblem("?problem=unavailable")).toContain("does not answer");
});

it("lets you write only when there is a model to read it", () => {
  expect(page(state())).not.toContain("in your own words");
  expect(page(state({ model: "m" }))).toContain("Write as Bob");
});

it("a customer who may use nothing has only Gatehouse's own tool, and it is no tool of the app", () => {
  const own = { name: "check_my_access", inputSchema: {}, _meta: { "com.gatehouse/built-in": true } };
  const [, alice, bob] = page(
    state({
      customers: [
        { slot: "first", id: "alice", tools: [tool("look")] },
        { slot: "second", id: "bob", tools: [own] },
      ],
    }),
  ).split("<section");
  expect(alice).toContain("may use 1 of 1 tool ");
  expect(alice).not.toContain("check_my_access");
  expect(bob).toContain("may use 0 of 1 tool ");
  expect(bob).toContain("Bob may use nothing yet");
  expect(bob).toMatch(/<button[^>]*>(?:(?!<\/button>).)*check_my_access<\/button>/);
  // With nothing for anybody, what the customers see can still be tried.
  const none = page(state({ customers: [{ slot: "second", id: "bob", tools: [own] }] }));
  expect(none).toContain("No tool to use yet");
  expect(none).toContain("Bob may use nothing yet");
  // The mark counts, not the name.
  const theirs = page(
    state({ customers: [{ slot: "second", id: "bob", tools: [{ ...own, _meta: undefined }] }] }),
  );
  expect(theirs).toContain("may use 1 of 1 tool ");
});

it("says so when there is nothing to use, and in preview, where nothing can run", () => {
  const none = state({ customers: [{ slot: "first", id: "alice", tools: [] }] });
  expect(page(none)).toContain("No tool to use yet");
  const preview = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Customers slug="" />
    </QueryClientProvider>,
  );
  expect(preview).toContain("needs the local demo");
});

it("shows what the product recorded, never a guess", () => {
  const label = (recorded: Step["recorded"]) => verdict(step({ recorded })).label;
  expect(label({ outcome: "success", appCalled: true })).toBe("Done");
  expect(label({ outcome: "refused", appCalled: false })).toBe("Refused by Gatehouse");
  expect(label({ outcome: "app_error", appCalled: true })).toBe("Refused by the app");
  expect(label({ outcome: "outcome_unknown", appCalled: true })).toBe("outcome unknown");
  expect(label(null)).toBe("Not recorded");
  expect(line(step({ recorded: { outcome: "refused", appCalled: false } }))).toContain(
    "The app was not contacted.",
  );
  expect(line(step())).toContain("The app was contacted.");
  expect(line(step({ recorded: null }))).not.toContain("contacted");
});

it("says who chose the call, and labels a free model's choice", () => {
  expect(line(step())).toContain("Picked by hand, no AI.");
  expect(line(step({ chosenBy: "free-model" }))).toContain(`Chosen by free-model (${DEMO_LABEL})`);
});

it("a question offers its answers once, and is not shown as refused", () => {
  const question = {
    key: "k",
    message: "Close it?",
    state: "s",
    options: [{ label: "Yes, do it", content: {} }],
  };
  const waiting = step({ question, recorded: { outcome: "refused", appCalled: false } });
  expect(line(waiting)).toContain("Waiting for a yes");
  expect(line(waiting)).toContain("Yes, do it</button>");
  expect(line(waiting, "Yes, do it")).not.toContain("<button");
  expect(line(waiting, "Yes, do it")).toContain("Answered: Yes, do it");
});

it("the form has the tool's own inputs, and warns when access is missing", () => {
  const form = (allowed: boolean) =>
    renderToStaticMarkup(
      <ToolForm tool={tool("change")} who="Bob" allowed={allowed} busy={false} send={() => {}} />,
    );
  expect(form(true)).toContain('name="arg:id"');
  expect(form(true)).toContain("note (optional)");
  expect(form(true)).not.toContain("has no access");
  expect(form(false)).toContain("Bob has no access");
});

it("sends numbers as numbers, leaves out what is empty, and leaves nonsense to the runtime", () => {
  const f = new FormData();
  const fields = [
    { name: "id", type: "integer", required: true },
    { name: "bad", type: "number", required: true },
    { name: "code", type: "string", required: true },
    { name: "sure", type: "boolean", required: true },
    { name: "note", type: "string", required: false },
  ];
  for (const [k, v] of [
    ["id", "7"],
    ["bad", "seven"],
    ["code", "007"],
    ["sure", "true"],
    ["note", " "],
  ] as const) {
    f.set(`arg:${k}`, v);
  }
  expect(toArgs(fields, f)).toEqual({ id: 7, bad: "seven", code: "007", sure: true });
});

it("reads a record or a list as rows, and leaves a sentence alone", () => {
  expect(rows('{"id":1,"note":"","at":null,"tags":["a"]}')).toEqual([
    [
      ["id", "1"],
      ["tags", '["a"]'],
    ],
  ]);
  expect(rows("[]")).toEqual([]);
  expect(rows("You may not do that.")).toBeNull();
  expect(rows("[1,2]")).toBeNull();
  expect(rows('"text"')).toBeNull();
});
