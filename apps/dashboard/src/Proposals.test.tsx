import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnalysisView, Details, Proposals } from "./Proposals";
import { type Analysis, DEMO_LABEL, inputs, isDemo, type Proposal, type SavedRun } from "./analyses";
import savedRun from "./saved-run.json";

const saved = savedRun as SavedRun;
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "p1",
  apiMethod: "GET",
  apiPath: "/things",
  toolName: "list_things",
  description: "Lists things.",
  effect: "Shows things",
  inputSchema: { type: "object", properties: { page: { type: "string" } }, required: ["page"] },
  evidence: [{ file: "src/a.ts", line: 12, supports: "the route" }],
  needsConfirmation: "unknown",
  safeToRepeat: "true",
  outcome: "accepted",
  reasonDismissed: null,
  problems: [],
  attempts: 1,
  askedAgain: false,
  detail: null,
  findings: [],
  ...over,
});
const analysis = (over: Partial<Analysis> = {}): Analysis => ({
  id: "j1",
  number: 1,
  status: "ready_for_review",
  progress: null,
  failureReason: null,
  commitSha: "abcdef1234567890",
  sourceSubpath: null,
  modelId: "some-model",
  modelGrade: "demo",
  requestedBy: "someone",
  createdAt: "2026-01-02T03:04:05.000Z",
  finishedAt: null,
  proposals: [proposal(), proposal({ id: "p2", apiPath: "/others" })],
  ...over,
});
/** The page, then what opens when each row is clicked. */
const show = (a: Analysis) =>
  renderToStaticMarkup(
    <>
      <AnalysisView analysis={a} />
      {a.proposals.map((p) => (
        <Details key={p.id} proposal={p} demo={isDemo(a)} />
      ))}
    </>,
  );
const labels = (html: string) => html.split(DEMO_LABEL).length - 1;

describe("the demo label", () => {
  it("is on the page and in the details of every proposal of a demo", () => {
    expect(labels(show(analysis()))).toBe(3);
  });
  it("is on anything not recorded as evidence", () => {
    expect(labels(show(analysis({ modelGrade: null, modelId: null })))).toBe(3);
    expect(labels(show(analysis({ modelGrade: "something new" })))).toBe(3);
  });
  it("is not on evidence", () => {
    expect(labels(show(analysis({ modelGrade: "evidence" })))).toBe(0);
  });
});

describe("the saved run", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Proposals slug="" />
    </QueryClientProvider>,
  );
  it("is a finished demo, and labelled", () => {
    expect(saved.analysis.modelGrade).toBe("demo");
    expect(saved.analysis.status).toBe("ready_for_review");
    expect(saved.analysis.proposals.length).toBeGreaterThan(0);
    expect(labels(html)).toBe(1);
    expect(html).toContain("Saved copy of run");
  });
  it("shows every operation it holds, whatever became of it", () => {
    for (const p of saved.analysis.proposals) expect(html).toContain(`${p.apiMethod} ${p.apiPath}`);
  });
});

it("tells a job that is waiting from one that is finished", () => {
  const waiting = show(analysis({ status: "submitted", proposals: [] }));
  expect(waiting).toContain("Waiting to start");
  expect(waiting).toContain("Results appear here when it finishes");
  expect(show(analysis())).not.toContain("Results appear here");
});

describe("a proposal", () => {
  it("puts blocking findings above the others, with where to look", () => {
    const html = show(
      analysis({
        proposals: [
          proposal({
            findings: [
              { level: "warning", message: "small thing", file: "b.ts", line: 2 },
              { level: "blocking", message: "big thing", file: "a.ts", line: 9 },
            ],
          }),
        ],
      }),
    );
    expect(html.indexOf("big thing")).toBeGreaterThan(0);
    expect(html.indexOf("big thing")).toBeLessThan(html.indexOf("small thing"));
    expect(html).toContain("a.ts:9");
    expect(html).toContain('title="big thing"'); // the one the table shows
    expect(html).toContain('refused">Blocked');
    expect(html).not.toContain('success">Passed');
    expect(show(analysis())).toContain('success">Passed');
  });
  it("shows why a draft was rejected, dismissed or never made", () => {
    const html = show(
      analysis({
        proposals: [
          proposal({ outcome: "rejected", problems: [{ kind: "x", message: "cites a missing file" }] }),
          proposal({ id: "b", outcome: "dismissed", toolName: null, reasonDismissed: "a health check" }),
          proposal({ id: "c", outcome: "undrafted", toolName: null, detail: "no answer", askedAgain: true }),
        ],
      }),
    );
    for (const text of ["cites a missing file", "a health check", "no answer", "asked once more"]) {
      expect(html).toContain(text);
    }
  });
  it("gives every finding and problem in the details, blocking first", () => {
    const html = renderToStaticMarkup(
      <Details
        demo
        proposal={proposal({
          outcome: "rejected",
          problems: [
            { kind: "x", message: "first problem" },
            { kind: "y", message: "second problem" },
          ],
          findings: [
            { level: "warning", message: "small thing", file: "b.ts", line: 2 },
            { level: "blocking", message: "big thing", file: "a.ts", line: 9 },
          ],
        })}
      />,
    );
    for (const text of ["first problem", "second problem", "small thing"]) expect(html).toContain(text);
    expect(html.indexOf("big thing")).toBeGreaterThan(0);
    expect(html.indexOf("big thing")).toBeLessThan(html.indexOf("small thing"));
  });
  it("does not turn an unsettled question into a yes or a no", () => {
    expect(show(analysis())).toContain("<dt>Ask the customer first</dt><dd>Not settled by the code</dd>");
  });
  it("shows text from the model as text, never as a page", () => {
    const html = show(analysis({ proposals: [proposal({ description: "<img src=x onerror=alert(1)>" })] }));
    expect(html).not.toContain("<img");
  });
  it("reads any input schema without breaking", () => {
    expect(inputs(proposal().inputSchema)).toEqual({
      usable: [{ name: "page", type: "string", required: true }],
      unusable: [],
    });
    for (const odd of [null, "x", {}, { properties: 3 }]) expect(inputs(odd).usable).toEqual([]);
    expect(inputs({ properties: { a: null, b: true }, required: "a" }).usable).toHaveLength(2);
  });
  it("says when named inputs have no usable form, instead of saying there are none", () => {
    const html = show(analysis({ proposals: [proposal({ inputSchema: { title: { type: "string" } } })] }));
    expect(html).toContain("The draft names title, but not in a form that can be used");
    expect(html).not.toContain("<dt>Inputs</dt><dd>None</dd>");
    const none = show(analysis({ proposals: [proposal({ inputSchema: { type: "object" } })] }));
    expect(none).toContain("<dt>Inputs</dt><dd>None</dd>");
  });
});
