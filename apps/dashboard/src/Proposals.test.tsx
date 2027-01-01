import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Analysis, DEMO_LABEL, inputs, isDemo, type Proposal, type SavedRun } from "./analyses";
import { Decide } from "./Decide";
import { Changes } from "./Changes";
import { AnalysisView, canEdit, Details, Proposals, type Reviewing } from "./Proposals";
import { canTick, ConfirmPublish, isTicked, PublishPanel } from "./Publish";
import { approval, type Fate, type Review, type ReviewedTool } from "./review";
import savedRun from "./saved-run.json";
import { Picker } from "./WithAnalyses";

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

describe("a real project", () => {
  const page = (analyses: Analysis[]) => {
    const client = new QueryClient();
    client.setQueryData(["analyses", "shop"], {
      analyses,
      source: { ref: "HEAD" },
      worker: null,
      service: null,
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Proposals slug="shop" />
      </QueryClientProvider>,
    );
  };
  it("shows its own analyses and never the saved example", () => {
    const html = page([analysis()]);
    expect(html).toContain("GET /things");
    expect(html).not.toMatch(/saved (demo run|copy)/i);
    expect(html).not.toContain("This is an example");
    expect(page([])).toContain("No analysis yet");
  });
  it("opens on the newest, and says so when an older one is shown", () => {
    const both = [analysis({ id: "b", number: 2 }), analysis()];
    expect(page(both)).toContain("Newest: analysis 2");
    expect(page(both)).not.toContain("This is an older analysis");
    const pick = (chosen: Analysis) =>
      renderToStaticMarkup(<Picker analyses={both} chosen={chosen} choose={() => {}} />);
    expect(pick(both[1]!)).toContain("This is an older analysis");
    expect(pick(both[0]!)).not.toContain("This is an older analysis");
    expect(page([analysis()])).not.toContain("Showing"); // nothing to choose from
  });
});

it("the example says that it cannot be edited", () => {
  const html = renderToStaticMarkup(
    <AnalysisView analysis={analysis()} savedAt="2026-01-02T03:04:05.000Z" />,
  );
  expect(html).toContain("cannot be edited or approved");
  expect(html).not.toContain("Review and edit");
});

it("says how many routes could not be read, and leaves the list to Found in code", () => {
  const notRead = [{ file: "src/app.ts", line: 11, message: "This address is a pattern" }];
  expect(show(analysis({ notRead }))).toContain("1 route could not be read");
  expect(show(analysis({ notRead: [...notRead, ...notRead] }))).toContain("2 routes could not be read");
  expect(show(analysis({ notRead }))).not.toContain("src/app.ts:11");
  expect(show(analysis({ notRead: [] }))).not.toContain("could not be read");
});

it("does not call it a failure when no route was read, and says what the app looks like", () => {
  const stopped = (status: string, failureReason: string, over: Partial<Analysis> = {}) =>
    show(analysis({ status, failureReason, proposals: [], modelId: null, modelGrade: null, ...over }));
  const notRead = [{ file: "package.json", line: 4, message: "uses Fastify" }];
  const fastify = stopped("not_supported", "Not supported yet – this looks like a Fastify app.", { notRead });
  expect(fastify).toContain('<span class="badge">Not supported yet</span>');
  expect(fastify).toContain("this looks like a Fastify app");
  const none = stopped("no_routes", "No routes found. It is empty.");
  expect(none).toContain('<span class="badge">No routes found</span>');
  for (const html of [fastify, none]) {
    expect(html).not.toMatch(/Failed|class="warning"|class="run"/);
    expect(html).not.toContain("The model behind this was not recorded"); // no model was asked
  }
  expect(fastify).not.toContain("could not be read"); // its reason has said so
  // Something that did break is still called that, and with tools it is never without the label.
  expect(stopped("failed", "the code was not found")).toMatch(/>Failed<[^]*class="warning">the code was not/);
  expect(show(analysis({ status: "failed", modelId: null }))).toContain(
    "The model behind this was not recorded",
  );
});

it("tells a job that is waiting from one that is finished", () => {
  const waiting = show(analysis({ status: "submitted", proposals: [] }));
  expect(waiting).toContain("Waiting to start");
  expect(waiting).toContain("Waiting for the worker to pick it up");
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
    expect(html).toContain('refused">Needs a fix<');
    expect(html).not.toContain("Blocked"); // an analysis that a secret stopped was called that too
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

describe("deciding", () => {
  const tool = {
    toolName: "make_thing",
    description: "Makes one.",
    effect: "Adds a thing.",
    inputSchema: { type: "object", properties: {} },
    needsConfirmation: true,
    safeToRepeat: false,
  };
  const passed = saved.analysis.proposals.find((p) => p.findings.length === 0) as Proposal;
  const reviewed = (over: Partial<ReviewedTool> = {}): ReviewedTool => ({
    proposalId: passed.id,
    status: "proposed",
    notSuitable: null,
    locks: [],
    open: [],
    risk: { level: "medium", why: "It adds or changes something." },
    comparison: "new",
    insteadOf: null,
    differences: [],
    liveWording: null,
    wordingKept: null,
    sentElsewhere: [],
    addressInputs: [],
    customerInAddress: null,
    tool,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    ...over,
  });
  const review = (tools: ReviewedTool[], status = "draft", identityChosen = true): Review => ({
    version: { id: "v", number: 7, status },
    identityChosen,
    live: null,
    tools,
  });
  /** Live tools. One that is not named otherwise is gone from the code. */
  const live = (names: string[], fates: Record<string, Fate> = {}): NonNullable<Review["live"]> => ({
    id: "v3",
    number: 3,
    toolNames: names,
    tools: names.map((toolName) => ({ toolName, fate: fates[toolName] ?? { kind: "gone" } })),
    sameCode: false,
  });
  const reviewing = (over: Partial<Reviewing> & { review: Review }): Reviewing => ({
    slug: "shop",
    ticks: {},
    tick: () => {},
    publish: async () => {},
    send: async () => {},
    ...over,
  });
  const form = (r: ReviewedTool, proposal: Proposal = passed, status = "draft") =>
    renderToStaticMarkup(
      <Decide proposal={proposal} reviewed={r} review={review([r], status)} send={async () => {}} />,
    );

  it("offers approval, and does not ask per tool how the app learns who the customer is", () => {
    const html = form(reviewed());
    expect(html).toContain('value="approve"');
    expect(html).not.toContain('name="header"');
  });

  it("asks to fill in the customer's ID only where the address has it, and never by itself", () => {
    const html = form(reviewed({ addressInputs: ["userId"], customerInAddress: "userId" }));
    const tick = html.match(/<input[^>]*name="fillFromPass"[^>]*>/)?.[0];
    expect(tick).toContain('required=""');
    expect(tick).not.toContain("checked");
    expect(html).toContain("Fill in userId from the customer’s pass");
    expect(form(reviewed({ addressInputs: ["orderId"] }))).not.toContain("fillFromPass");
  });

  it("says on the way to publishing that identity is not chosen yet", () => {
    const page = (chosen: boolean) =>
      renderToStaticMarkup(
        <AnalysisView
          analysis={saved.analysis}
          reviewing={reviewing({ review: review([reviewed({ status: "approved" })], "draft", chosen) })}
        />,
      );
    expect(page(false)).toContain("choose how your app learns who the customer is");
    expect(page(true)).not.toContain("choose how your app learns who the customer is");
    expect(page(false)).toMatch(/<button class="primary" disabled="">Publish</);
    expect(page(true)).toContain('<button class="primary">Publish<');
  });

  it("asks who checks ownership only when the address has a part to fill in", () => {
    const html = form(reviewed({ addressInputs: ["orderId"] }));
    expect(html).toMatch(/type="checkbox"[^>]*name="ownership"|name="ownership"[^>]*type="checkbox"/);
    expect(html).toMatch(/<input[^>]*required=""[^>]*name="ownership"|name="ownership"[^>]*required=""/);
    expect(html).toContain("refuses when orderId belongs to another customer");
    expect(html).not.toContain("checked=");
    expect(form(reviewed({ addressInputs: ["orderId"], status: "approved" }))).toContain("checked=");
    expect(form(reviewed())).not.toContain('name="ownership"');
  });

  it("offers only rejection when approval is locked, and says why", () => {
    const html = form(reviewed({ locks: ["fix this first: anyone can read it"] }));
    expect(html).toContain("anyone can read it");
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('value="reject"');
  });

  it("makes the developer choose what the code did not settle, and shows the answer afterwards", () => {
    const unsure = { ...passed, needsConfirmation: "unknown" };
    expect(form(reviewed(), unsure)).toContain("The code did not settle this. Choose.");
    expect(form(reviewed(), passed)).not.toContain("The code did not settle this");
    expect(form(reviewed({ status: "approved" }), unsure)).not.toContain("The code did not settle this");
  });

  it("offers nothing once the version is published", () => {
    const html = form(reviewed({ status: "approved", decidedBy: "sara" }), passed, "live");
    expect(html).toContain("has been published");
    expect(html).not.toContain("<button");
  });

  it("the table shows the decision, and publishing waits for an approval", () => {
    const page = (status: string) =>
      renderToStaticMarkup(
        <AnalysisView
          analysis={saved.analysis}
          reviewing={reviewing({ review: review([reviewed({ status })]) })}
        />,
      );
    expect(page("approved")).toContain('class="badge success">Approved');
    expect(page("rejected")).toContain("Rejected by you");
    expect(page("approved")).toContain('<button class="primary">Publish<');
    expect(page("proposed")).toContain('<button class="primary" disabled="">Publish<');
    expect(page("approved")).toContain(DEMO_LABEL); // a decision does not remove the label
  });

  it("each row says what can be done with it", () => {
    const page = (over: Partial<ReviewedTool>, status = "draft") =>
      renderToStaticMarkup(
        <AnalysisView
          analysis={{ ...saved.analysis, proposals: [passed] }}
          reviewing={reviewing({ review: review([reviewed(over)], status) })}
        />,
      );
    expect(page({})).toContain("Review and edit");
    expect(page({ open: ["who owns it"] })).toMatch(/class="open">Answer first/);
    expect(page({ status: "approved" })).toMatch(/class="open">Change/);
    expect(page({ locks: ["anyone can read it"] })).toMatch(/class="open">Review </);
    expect(page({}, "live")).toMatch(/class="open">View/);
  });

  it("a tick is possible only when nothing is in the way, and an approved tool starts ticked", () => {
    const can = (over: Partial<ReviewedTool>, status = "draft") =>
      canTick(review([], status), reviewed(over));
    expect(can({})).toBe(true);
    expect(can({ status: "rejected" })).toBe(true); // a rejection can be taken back
    expect(can({ open: ["who owns it"] })).toBe(false);
    expect(can({ open: ["who owns it"], status: "approved" })).toBe(true);
    expect(can({ locks: ["no"], status: "approved" })).toBe(false);
    expect(can({}, "live")).toBe(false);
    const on = (over: Partial<ReviewedTool>, ticks = {}) => isTicked(review([]), ticks, reviewed(over));
    expect(on({})).toBe(false);
    expect(on({ status: "approved" })).toBe(true);
    expect(on({}, { [passed.id]: true })).toBe(true);
    expect(on({ status: "approved" }, { [passed.id]: false })).toBe(false);
    expect(on({ locks: ["no"] }, { [passed.id]: true })).toBe(false); // an old tick opens no lock
  });

  it("each row shows the risk, what the tool does and whether the customer is asked first", () => {
    const row = (over: Partial<ReviewedTool>, ticks = {}, p: Partial<Proposal> = {}) =>
      renderToStaticMarkup(
        <AnalysisView
          analysis={{ ...saved.analysis, proposals: [{ ...passed, ...p }] }}
          reviewing={reviewing({ review: review([reviewed(over)]), ticks })}
        />,
      );
    const html = row({ risk: { level: "high", why: "It deletes or ends something." } });
    expect(html).toContain('title="It deletes or ends something.">High<');
    expect(html).toContain("Adds a thing.");
    expect(html).toContain("<td>Yes</td>");
    expect(row({}, {}, { needsConfirmation: "unknown" })).toContain("<td>You decide</td>");
    const box = (h: string) => h.match(/<input[^>]*aria-label="Publish make_thing"[^>]*>/)?.[0];
    expect(box(html)).not.toMatch(/disabled|checked/);
    expect(box(row({}, { [passed.id]: true }))).toContain("checked");
    const never = "not suitable as a tool: Signing in belongs in your own app.";
    const login = row({ notSuitable: never, locks: [never] });
    expect(box(login)).toContain("disabled");
    expect(login).toContain(">Not suitable as a tool<");
    expect(login).toContain("<span>Signing in belongs in your own app.</span>");
    const again = row({ locks: ["it has to be analyzed again"] });
    expect(again).toContain(">Analyze again<");
    expect(again).toMatch(/Passed our checks<\/label><strong>0</);
    expect(again).toMatch(/No usable tool<\/label><strong>1</);
    expect(html).toMatch(/Passed our checks<\/label><strong>1</);
  });

  it("a tool that can never be one says why, without advice that would not help", () => {
    const never = "not suitable as a tool: Signing in belongs in your own app.";
    const html = form(reviewed({ notSuitable: never, locks: [never] }));
    expect(html).toContain("<p>Signing in belongs in your own app.</p>");
    expect(html).toContain("It can never be published");
    expect(html).not.toContain("analyze again");
    expect(html).not.toContain('value="approve"');
  });

  it("the last look names every tool that goes live, is left out or stops, and what each change means", () => {
    const more = (name: string, over: Partial<ReviewedTool> = {}) =>
      reviewed({ proposalId: name, tool: { ...tool, toolName: name }, ...over });
    const danger = more("end_it", {
      risk: { level: "high", why: "It deletes or ends something." },
      comparison: "changed",
      tool: { ...tool, toolName: "end_it", needsConfirmation: false },
    });
    const all = {
      ...review([
        danger,
        more("fresh", { tool: { ...tool, toolName: "fresh", needsConfirmation: false } }),
        more("same", { comparison: "unchanged", risk: danger.risk }),
        more("skipped", { status: "approved" }),
      ]),
      live: live(["end_it", "same", "old_one", "late"], { late: { kind: "not_done" } }),
    };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmPublish
          review={all}
          ticked={all.tools.slice(0, 3)}
          publish={async () => {}}
          close={() => {}}
        />
      </QueryClientProvider>,
    );
    expect(html).toContain("left out: skipped.");
    expect(html).toContain("<code>old_one</code> No longer in your code.");
    expect(html).toContain("<code>late</code> Still in your code. This analysis has not finished it.");
    expect(html).toContain("finish the analysis with Retry first");
    expect(html).toMatch(/<input[^>]*required=""[^>]*name="takenAway"[^>]*>/);
    expect(html).toContain("nobody can use old_one, late after this");
    expect(html.match(/name="changed:[^"]*"/g)).toEqual(['name="changed:end_it"']);
    expect(html).toMatch(/<input[^>]*required=""[^>]*name="changed:end_it"/);
    expect(html.split("it runs without asking the customer")).toHaveLength(2);
    expect(html).toContain("New. Nobody has access yet.");
    expect(html).toContain("Its customers keep their access.");
    expect(html).toContain("Publish 3 tools");
  });

  it("the last look says that a renamed tool is a new one, and asks nothing when nothing stops", () => {
    const now = reviewed({ insteadOf: "old_one" });
    const look = (l: Review["live"], ticked: ReviewedTool[]) =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <ConfirmPublish
            review={{ ...review([now]), live: l }}
            ticked={ticked}
            publish={async () => {}}
            close={() => {}}
          />
        </QueryClientProvider>,
      );
    const html = look(live(["old_one"], { old_one: { kind: "proposed", as: tool.toolName } }), [now]);
    expect(html).toContain("Takes the place of old_one. New. Nobody has access yet.");
    expect(html).toContain(`Now called ${tool.toolName}. For your customers that is a new tool.`);
    expect(html).not.toContain("Retry first");
    const mine = live([tool.toolName], { [tool.toolName]: { kind: "proposed", as: tool.toolName } });
    expect(look(mine, [])).toContain("You did not tick it.");
    expect(look(mine, [reviewed({ comparison: "unchanged" })])).not.toContain("takenAway");
  });

  describe("compared with the live version", () => {
    const difference = { what: "What it does", before: "Adds one.", after: "Adds two." };
    const named = (name: string, over: Partial<ReviewedTool>) =>
      reviewed({ proposalId: name, tool: { ...tool, toolName: name }, ...over });
    const all = [
      named("edited", { comparison: "changed", differences: [difference] }),
      named("renamed", { insteadOf: "old_name", differences: [{ ...difference, what: "Name" }] }),
      named("fresh", {}),
      named("same", { comparison: "unchanged" }),
      named("reworded", { comparison: "unchanged", differences: [difference] }),
    ];
    const lives = live(["edited", "old_name", "same", "reworded", "missed", "odd", "lost", "dropped"], {
      edited: { kind: "proposed", as: "edited" },
      same: { kind: "proposed", as: "same" },
      reworded: { kind: "proposed", as: "reworded" },
      old_name: { kind: "proposed", as: "renamed" },
      missed: { kind: "not_done" },
      odd: { kind: "no_tool", why: "it failed" },
      lost: { kind: "unsure", why: "some files could not be read" },
    });
    const card = (over: Partial<Review> = {}, status = "draft") =>
      renderToStaticMarkup(<Changes review={{ ...review(all, status), live: lives, ...over }} />);

    it("puts each tool in one place, with what is different", () => {
      const part = (title: string) =>
        card()
          .split('<div class="entry">')
          .find((p) => p.startsWith(`<b>${title}`)) ?? "";
      expect(part("Changed (2)")).toContain("edited");
      expect(part("Changed (2)")).toContain("<del>Adds one.</del> <ins>Adds two.</ins>");
      expect(part("Changed (2)")).toContain("was old_name");
      expect(part("New (1)")).toContain("fresh");
      expect(part("New (1)")).not.toContain("renamed");
      expect(part("Not changed (2)")).toContain("only other words or inputs");
      const without = part("Live, but without a tool in this analysis (3)");
      expect(without).toContain("<code>missed</code> Still in your code. This analysis has not finished it.");
      expect(without).toContain("no tool came of it this time: it failed.");
      expect(without).toContain("it may still be there: some files could not be read.");
      expect(part("Removed from your code (1)")).toContain("dropped");
      expect(part("Removed from your code (1)")).not.toMatch(/missed|odd|lost|old_name/);
    });

    it("offers to keep the live wording only where the server says it can", () => {
      const words = { toolName: "old_name", effect: "Adds one.", description: "Adds.", inputSchema: {} };
      const page = (tools: ReviewedTool[], canKeep = true) =>
        renderToStaticMarkup(
          <QueryClientProvider client={new QueryClient()}>
            <Changes review={{ ...review(tools), live: lives }} {...(canKeep && { keep: async () => {} })} />
          </QueryClientProvider>,
        );
      expect(page(all)).not.toContain("Keep the live wording");
      const renamed = named("renamed", {
        insteadOf: "old_name",
        differences: [{ ...difference, what: "Name" }],
        liveWording: words,
      });
      expect(page([renamed])).toContain("Keep the live wording");
      expect(page([renamed])).toContain("and then its customers keep their access");
      expect(page([renamed], false)).not.toContain("Keep the live wording");
      const reworded = named("reworded", {
        comparison: "unchanged",
        differences: [difference],
        liveWording: words,
      });
      expect(page([reworded])).toContain("Keep the live wording");
      expect(page([reworded])).not.toContain("and then its customers keep their access");
    });

    it("says who kept the live wording", () => {
      const kept = named("same", { comparison: "unchanged", wordingKept: { by: "sara", at: "2026-12-31" } });
      expect(card({ tools: [kept] })).toContain("Live wording kept by sara");
      expect(card()).not.toContain("Live wording kept");
    });

    it("is on the page of an analysis that can be published", () => {
      const html = renderToStaticMarkup(
        <AnalysisView
          analysis={saved.analysis}
          reviewing={reviewing({ review: { ...review(all), live: lives } })}
        />,
      );
      expect(html).toContain("Compared with version 3, which is live now");
    });

    it("says when the code is the same, and leaves out what is empty", () => {
      expect(card()).not.toContain("The code is the same");
      expect(card({ live: { ...lives, sameCode: true } })).toContain("The code is the same");
      expect(card({ live: { ...lives, sameCode: true } })).toContain("put it, or what you edited.");
      const moved = named("moved", {
        comparison: "unchanged",
        differences: [{ ...difference, what: "Where inputs are sent" }],
      });
      expect(card({ live: { ...lives, sameCode: true }, tools: [moved] })).toContain(
        "what you edited, or where Gatehouse sends an input now.",
      );
      const quiet = card({
        tools: [all[3] as ReviewedTool],
        live: live(["same"], { same: { kind: "proposed", as: "same" } }),
      });
      expect(quiet.match(/<b>/g)).toHaveLength(1);
    });

    it("is not there without a live version, or once this one is published", () => {
      expect(card({ live: null })).toBe("");
      expect(card({}, "live")).toBe("");
      expect(card({}, "old")).toBe("");
      expect(card({ version: null, tools: [] })).toContain("Removed from your code");
    });
  });

  it("after publishing, the link with a Copy button is there, and not a moment before", () => {
    const panel = (status: string) =>
      renderToStaticMarkup(
        <PublishPanel
          review={review([reviewed({ status: "approved" })], status)}
          ticks={{}}
          link="http://localhost:1/shop"
          publish={async () => {}}
        />,
      );
    expect(panel("live")).toContain("http://localhost:1/shop");
    expect(panel("live")).toContain(">Copy<");
    expect(panel("live")).toContain("Give access");
    expect(panel("draft")).not.toContain("localhost");
    expect(panel("old")).not.toContain("localhost");
  });

  it("only an unpublished tool that is not locked can be edited", () => {
    const tool = reviewed();
    expect(canEdit(review([tool]), tool)).toBe(true);
    expect(canEdit(review([tool], "live"), tool)).toBe(false);
    expect(canEdit(review([tool]), reviewed({ locks: ["x"] }))).toBe(false);
    expect(canEdit(undefined, undefined)).toBe(false); // the saved example
  });

  it("does not write out what the form already shows, but keeps the inputs and the evidence", () => {
    const show = (editable: boolean) =>
      renderToStaticMarkup(<Details proposal={proposal()} demo editable={editable} />);
    for (const text of ["Lists things.", "<dt>Effect</dt>", "<dt>Safe to repeat</dt>"]) {
      expect(show(false)).toContain(text);
      expect(show(true)).not.toContain(text);
    }
    for (const text of ["page (string, required)", "src/a.ts", DEMO_LABEL])
      expect(show(true)).toContain(text);
  });

  it("says where the app looks for an input, only when that is not the usual place", () => {
    const show = (sentElsewhere: ReviewedTool["sentElsewhere"]) =>
      renderToStaticMarkup(
        <Details proposal={proposal()} demo editable reviewed={reviewed({ sentElsewhere })} />,
      );
    expect(show([])).not.toContain("Where your app looks");
    expect(show([{ name: "id", place: "query" }])).toContain(
      "<dd>id in the address. Gatehouse sends it there.</dd>",
    );
    expect(
      show([
        { name: "why", place: "body" },
        { name: "note", place: "body" },
      ]),
    ).toContain("why and note in the request’s body. Gatehouse sends them there.");
  });

  it("the form becomes the request, and a missing answer or broken JSON is a sentence", () => {
    const fields = (over: Record<string, string> = {}) => {
      const f = new FormData();
      const all = {
        name: " make_thing ",
        description: "d",
        effect: "e",
        inputs: '{"type":"object","properties":{}}',
        confirm: "no",
        repeat: "yes",
        ...over,
      };
      for (const [k, v] of Object.entries(all)) f.set(k, v);
      return f;
    };
    expect(approval(fields())).toEqual({
      decision: "approve",
      tool: {
        toolName: "make_thing",
        description: "d",
        effect: "e",
        inputSchema: { type: "object", properties: {} },
        needsConfirmation: false,
        safeToRepeat: true,
      },
    });
    expect(approval(fields({ ownership: "on" }))).toMatchObject({ ownershipChecked: true });
    expect(approval(fields())).not.toHaveProperty("fillFromPass");
    expect(approval(fields({ fillFromPass: "on" }))).toMatchObject({ fillFromPass: true });
    expect(() => approval(fields({ confirm: "" }))).toThrow("Ask the customer first?");
    expect(() => approval(fields({ inputs: "{" }))).toThrow("not valid JSON");
  });
});
