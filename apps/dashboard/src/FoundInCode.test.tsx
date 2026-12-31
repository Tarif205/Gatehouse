import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { type Analysis, DEMO_LABEL, type SavedRun } from "./analyses";
import { liveTools, preview, type Tool } from "./data";
import { FoundInCode, FoundView } from "./FoundInCode";
import { LiveTools, McpLink } from "./LiveTools";
import { Proposals } from "./Proposals";
import savedRun from "./saved-run.json";

const saved = (savedRun as SavedRun).analysis;
const found = [
  { method: "GET", path: "/a", file: "src/a.ts", line: 7, describedIn: null },
  { method: "GET", path: "/b", file: null, line: null, describedIn: "openapi.json" },
  { method: "GET", path: "/c", file: "src/c.ts", line: 9, describedIn: "openapi.json" },
];
const view = (over: Partial<Analysis>) =>
  renderToStaticMarkup(<FoundView analysis={{ ...saved, found, ...over }} goToProposed={() => {}} />);
/** A page of a project whose analyses are these. */
const page = (node: ReactNode, analyses: Analysis[]) => {
  const client = new QueryClient();
  const setup = { source: { ref: "HEAD" }, worker: null, service: null, agreed: null };
  client.setQueryData(["analyses", "shop"], { analyses, ...setup });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

it("lists every operation with where it is, in the code or only in the description", () => {
  const html = view({});
  expect(html).toContain("3 operations");
  const row = (path: string) => html.split("<tr>").find((r) => r.includes(`GET ${path}<`));
  expect(row("/a")).toContain("<code>src/a.ts:7</code></td><td>No</td>");
  expect(row("/b")).toContain("<td>Not found</td><td>Yes</td>");
  expect(row("/c")).toContain("<code>src/c.ts:9</code></td><td>Yes</td>");
});

it("each page shows only its own list", () => {
  const a = { ...saved, found };
  const foundPage = page(<FoundInCode slug="shop" goToProposed={() => {}} />, [a]);
  const proposedPage = page(<Proposals slug="shop" />, [a]);
  expect(foundPage).toContain("GET /a");
  expect(proposedPage).not.toContain("GET /a");
  for (const p of saved.proposals.filter((p) => p.toolName)) {
    expect(foundPage).not.toContain(p.toolName);
    expect(proposedPage).toContain(p.toolName);
  }
});

it("a list that is there does not depend on what the AI did afterwards", () => {
  for (const status of ["running", "blocked", "failed"]) {
    expect(view({ status, proposals: [], failureReason: "why it stopped" })).toContain("GET /a");
  }
});

it("tells code that was not read from code with nothing in it", () => {
  const nothing = (over: Partial<Analysis>) => view({ proposals: [], failureReason: "the reason", ...over });
  expect(nothing({ status: "failed", found: null })).toContain("The code was not read. </b>the reason");
  expect(nothing({ status: "blocked", found: [] })).toContain("No operation was found. </b>the reason");
  const fastify = nothing({ status: "not_supported", found: [] });
  expect(fastify).toContain("<p>the reason</p>");
  expect(fastify).not.toContain("<table");
  expect(nothing({ status: "running", found: null })).not.toContain("was not read"); // not yet
  expect(nothing({ status: "running", found: null })).toContain('class="run"');
  expect(view({})).not.toContain('class="run"');
});

it("lists the routes that could not be read, with file and line", () => {
  const notRead = [{ file: "src/app.ts", line: 11, message: "This address is a pattern" }];
  expect(view({ notRead })).toContain("Routes that could not be read");
  expect(view({ notRead })).toContain("src/app.ts:11");
  expect(view({ notRead, found: [], status: "no_routes" })).toContain("src/app.ts:11");
  expect(view({ notRead: [] })).not.toContain("Routes that could not be read");
  // The reason of the analysis has said it.
  expect(view({ notRead, found: [], status: "not_supported" })).not.toContain("src/app.ts:11");
});

it("the example lists the operations of the saved run, without places it does not know", () => {
  const html = renderToStaticMarkup(<FoundInCode slug="" goToProposed={() => {}} />);
  for (const p of saved.proposals) expect(html).toContain(`${p.apiMethod} ${p.apiPath}`);
  expect(html).toContain("Saved copy of run");
  expect(html).not.toMatch(/In the code|Not found/);
});

it("only the tools of the live version are live", () => {
  const data = preview();
  const live = liveTools(data);
  expect(live.length).toBeGreaterThan(0);
  expect(new Set(live.map((t) => t.version_id))).toEqual(new Set(["3"])); // 4 is a draft, 2 is old
  const versions = data.versions.filter((v) => v.status !== "live");
  expect(liveTools({ ...data, versions })).toEqual([]);
});

const list = (tools: Tool[], search = "") =>
  renderToStaticMarkup(<LiveTools tools={tools} search={search} open={() => {}} goToProposed={() => {}} />);
it("Live tools says when nothing is live, which is not the same as a search without a match", () => {
  const live = liveTools(preview());
  expect(list([])).toContain("No tool is live yet");
  expect(list(live)).toContain("create_ticket");
  expect(list(live)).not.toMatch(/No tool is live|No live tool/);
  expect(list(live, "CREATE")).toContain("create_ticket");
  expect(list(live, "CREATE")).not.toContain("list_my_tickets");
  expect(list(live, "zzz")).toContain("No live tool matches");
});
it("a live tool that a free model drafted keeps its label", () => {
  const [tool] = liveTools(preview()) as [Tool];
  expect(list([tool])).not.toContain(DEMO_LABEL);
  expect(list([{ ...tool, drafted_by_ai: true }])).toContain(DEMO_LABEL);
  expect(list([{ ...tool, drafted_by_ai: true, model_grade: "evidence" }])).not.toContain(DEMO_LABEL);
});

it("the MCP link is shown only once something is published", () => {
  const link = (live: boolean) =>
    renderToStaticMarkup(<McpLink live={live} address="http://localhost:1/shop" copy={() => {}} />);
  expect(link(true)).toContain("http://localhost:1/shop");
  expect(link(false)).not.toContain("localhost");
  expect(link(false)).toContain("once you publish");
});
