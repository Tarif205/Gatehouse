/** What a new analysis says about the tools that are live. Only the rules, on made-up data. */
import { describe, expect, it } from "vitest";
import {
  counterpart,
  differences,
  fateOf,
  keepable,
  type Reading,
  type Side,
  type WithCode,
} from "../../request-handler/src/changes.js";

const side = (over: Partial<Side> = {}): Side => ({
  toolName: "close_ticket",
  method: "POST",
  path: "/tickets/{id}/close",
  description: "Closes it.",
  effect: "Closes one ticket.",
  inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
  needsConfirmation: true,
  safeToRepeat: false,
  ...over,
});
const reading = (over: Partial<Reading> = {}): Reading => ({
  doubt: null,
  routes: [],
  proposals: [],
  ...over,
});
const ROUTE = { method: "post", path: "/tickets/{ticketId}/close" }; // the same one, written another way

describe("what became of a live tool", () => {
  it("is gone only when nothing has its route and there is no doubt", () => {
    expect(fateOf(side(), [], reading())).toEqual({ kind: "gone" });
    expect(fateOf(side(), [], reading({ doubt: "a file could not be read" }))).toEqual({
      kind: "unsure",
      why: "a file could not be read",
    });
    const other = { method: "GET", path: ROUTE.path };
    expect(fateOf(side(), [], reading({ routes: [other] }))).toEqual({ kind: "gone" });
  });

  it("is not done when the route is there and the AI has not finished with it", () => {
    expect(fateOf(side(), [], reading({ routes: [ROUTE] }))).toEqual({ kind: "not_done" });
    const waiting = { ...ROUTE, outcome: "undrafted", canRetry: true };
    expect(fateOf(side(), [], reading({ proposals: [waiting] }))).toEqual({ kind: "not_done" });
  });

  it("says why when the route is there and no tool came of it", () => {
    for (const [outcome, why] of [
      ["dismissed", "something a customer does"],
      ["rejected", "failed our checks"],
      ["undrafted", "no usable answer"],
      ["something_new", "no tool came of it"],
    ]) {
      const r = reading({ proposals: [{ ...ROUTE, outcome: outcome as string, canRetry: false }] });
      expect(fateOf(side(), [], r)).toEqual({ kind: "no_tool", why: expect.stringContaining(why as string) });
    }
  });

  it("is found again by its name first, and then by its route", () => {
    const renamed = side({ ...ROUTE, method: "POST", toolName: "end_ticket" });
    expect(fateOf(side(), [renamed], reading())).toEqual({ kind: "proposed", as: "end_ticket" });
    const sameName = side({ path: "/elsewhere" });
    expect(fateOf(side(), [renamed, sameName], reading())).toEqual({ kind: "proposed", as: "close_ticket" });
  });
});

describe("what a proposed tool takes the place of", () => {
  it("a tool on the route of a live one, unless that one is proposed under its own name", () => {
    const now = side({ toolName: "end_ticket" });
    expect(counterpart(now, [side()], [now])?.toolName).toBe("close_ticket");
    expect(counterpart(now, [side()], [now, side({ path: "/elsewhere" })])).toBeUndefined();
    expect(counterpart(side({ toolName: "x", path: "/x" }), [side()], [])).toBeUndefined();
    const byName = side({ toolName: "end_ticket", path: "/old" });
    expect(counterpart(now, [side(), byName], [now])).toBe(byName);
  });
});

describe("the differences", () => {
  it("are none for the same tool, and each is named with both sides", () => {
    expect(differences(side(), side())).toEqual([]);
    const now = side({
      toolName: "end_ticket",
      method: "DELETE",
      effect: "Deletes it.",
      needsConfirmation: false,
      safeToRepeat: true,
      description: "Gone for good.",
      inputSchema: { type: "object", properties: { id: { type: "integer" }, why: { type: "string" } } },
    });
    expect(differences(side(), now)).toEqual([
      { what: "Name", before: "close_ticket", after: "end_ticket" },
      { what: "Address", before: "POST /tickets/{id}/close", after: "DELETE /tickets/{id}/close" },
      { what: "What it does", before: "Closes one ticket.", after: "Deletes it." },
      { what: "Asks the customer first", before: "Yes", after: "No" },
      { what: "Safe to repeat", before: "No", after: "Yes" },
      { what: "Inputs", before: "id (integer, required)", after: "id (integer), why (string)" },
      { what: "Description", before: "Closes it.", after: "Gone for good." },
    ]);
  });

  it("an input that changed only inside is not passed over", () => {
    const schema = { type: "object", properties: { id: { type: "integer", minimum: 5 } }, required: ["id"] };
    expect(differences(side(), side({ inputSchema: schema }))).toEqual([
      { what: "Inputs", before: "the same names", after: "other limits or descriptions" },
    ]);
    expect(differences(side({ inputSchema: null }), side({ inputSchema: null }))).toEqual([]);
  });
});

describe("keeping the live wording", () => {
  const coded = (over: Partial<WithCode> = {}): WithCode => ({
    ...side(),
    codeHash: "abc",
    connectionType: "http",
    ...over,
  });
  const now = coded({ toolName: "end_ticket", effect: "Ends one.", description: "Ends it." });
  const words = { toolName: "close_ticket", effect: "Closes one ticket.", description: "Closes it." };

  it("is possible when only the name, the effect or the description is different", () => {
    expect(keepable(coded(), now)).toEqual(words);
    for (const over of [{ toolName: "x" }, { effect: "x" }, { description: "x" }]) {
      expect(keepable(coded(), coded(over))).toEqual(words);
    }
    expect(keepable(coded(), coded())).toBeNull(); // nothing to put back
  });
  it.each<[string, Partial<WithCode>]>([
    ["the code", { codeHash: "abd" }],
    ["the method", { method: "GET" }],
    ["the address", { path: "/tickets/{id}/end" }],
    ["the name of a part to fill in", { path: "/tickets/{ticketId}/close" }],
    [
      "the inputs",
      { inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    ],
    ["asking the customer first", { needsConfirmation: false }],
    ["safe to repeat", { safeToRepeat: true }],
    ["how the app is reached", { connectionType: "adapter" }],
  ])("is not when this differs too: %s", (_name, over) => {
    expect(keepable(coded(), { ...now, ...over })).toBeNull();
  });
  it("the order in which inputs are listed makes no difference, and any other word does", () => {
    const inputs = (required: string[] | undefined, about = "a") => ({
      inputSchema: { type: "object", properties: { a: { description: about }, b: {} }, required },
    });
    const live = coded(inputs(["a", "b"]));
    expect(keepable(live, { ...now, ...inputs(["b", "a"]) })).toEqual(words);
    expect(keepable(live, { ...now, ...inputs(["a"]) })).toBeNull();
    expect(keepable(live, { ...now, ...inputs(["a", "b"], "another") })).toBeNull();
    expect(keepable(coded(inputs(undefined)), { ...now, ...inputs([]) })).toEqual(words);
  });
  it("is not when nobody can say whether the code is the same", () => {
    expect(keepable(coded({ codeHash: null }), { ...now, codeHash: null })).toBeNull();
    expect(keepable(coded(), { ...now, codeHash: null })).toBeNull();
  });
});
