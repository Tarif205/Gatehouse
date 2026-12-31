import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Analyze, Progress } from "./Analyze";
import { type Analysis, DEMO_LABEL, NO_WORKER, type Setup } from "./analyses";
import { AnalysisView } from "./Proposals";
import savedRun from "./saved-run.json";

const run = (over: Partial<Analysis>): Analysis => ({
  ...(savedRun.analysis as Analysis),
  proposals: [],
  modelId: null,
  modelGrade: null,
  ...over,
});
const progress = (over: Partial<Analysis>, workerMissing = false) =>
  renderToStaticMarkup(<Progress analysis={run(over)} workerMissing={workerMissing} />);
const setup: Setup = {
  source: { ref: "HEAD", subpath: "some/folder", repository: null, repositoryId: null },
  worker: { modelId: "free-model", modelGrade: "demo" },
  service: {
    name: "FreeAI",
    notice: ["Code goes to FreeAI.", "It may keep it."],
    link: "https://example.com",
  },
  agreed: { service: "FreeAI", by: "Sara", at: "2026-12-29T10:00:00Z" },
};
const button = (over: Partial<Setup> = {}, busy = false) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <Analyze slug="shop" setup={{ ...setup, ...over }} busy={busy} started={async () => {}} />
    </QueryClientProvider>,
  );

it("shows where a job is: waiting, running with a count, finished or failed", () => {
  expect(progress({ status: "submitted" })).toContain('<li class="now">Submitted</li>');
  const drafting = progress({
    status: "running",
    progress: { step: "drafting", candidate: "GET /things", done: 1, of: 4 },
  });
  expect(drafting).toContain('<li class="now">Running</li>');
  expect(drafting).toContain("GET /things. 1 of 4 operations done.");
  expect(drafting).toContain('max="4" value="1"');
  const failed = progress({ status: "failed" });
  expect(failed).toContain('<li class="bad">Failed</li>');
  expect(failed).not.toContain("<progress");
});

it("a failed run says why, and a finished one has no progress left on it", () => {
  const view = (over: Partial<Analysis>) => renderToStaticMarkup(<AnalysisView analysis={run(over)} />);
  expect(view({ status: "failed", failureReason: "the code was not found" })).toContain(
    "the code was not found",
  );
  expect(view({ status: "ready_for_review" })).not.toContain('class="run"');
});

it("a job nobody will run says so, while waiting and after the worker went quiet", () => {
  expect(progress({ status: "submitted" }, true)).toContain("pnpm dev:worker");
  expect(progress({ status: "running" }, true)).toContain("gone quiet");
  expect(progress({ status: "submitted" })).not.toContain("pnpm dev:worker");
  expect(progress({ status: "failed" }, true)).not.toContain("pnpm dev:worker");
});

it("the dialog says what is read and by which model, or that no worker is there", () => {
  expect(button()).toContain("some/folder");
  expect(button()).toContain(DEMO_LABEL);
  expect(button()).not.toContain(NO_WORKER);
  expect(button({ worker: null })).toContain(NO_WORKER);
  expect(button({ worker: { modelId: "m", modelGrade: "evidence" } })).not.toContain(DEMO_LABEL);
});

it("a retry says what it asks about and what stays, and asks for the same agreement", () => {
  const retry = (over: Partial<Setup> = {}, busy = false) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <Analyze
          slug="shop"
          setup={{ ...setup, ...over }}
          busy={busy}
          started={async () => {}}
          retry={{ number: 3, missing: 2 }}
        />
      </QueryClientProvider>,
    );
  expect(retry()).toContain("Retry missing tools");
  expect(retry()).toContain("the 2 operations without an");
  expect(retry()).toContain("stay as they are");
  expect(retry()).not.toContain("Start analysis");
  expect(retry({ agreed: null })).toContain('name="agree"');
  expect(retry({}, true)).toContain('disabled=""');
});

it("an incomplete analysis says how far it got, marks what is missing and offers the retry", () => {
  const reason = "1 of 2 tools done. The rest can continue tomorrow.";
  const [first, second] = savedRun.analysis.proposals as Analysis["proposals"];
  const missing = { ...second!, outcome: "undrafted", toolName: null, findings: [], canRetry: true };
  const html = renderToStaticMarkup(
    <AnalysisView
      analysis={run({ status: "incomplete", failureReason: reason, proposals: [first!, missing] })}
      retry={<button>again</button>}
    />,
  );
  expect(html).toContain('<span class="badge">Incomplete</span>');
  expect(html).toContain(reason);
  expect(html).toContain("<button>again</button>");
  expect(html.match(/>Not done yet</g)).toHaveLength(1);
  expect(html).toContain("Not done yet or no tool");
});

it("cannot be clicked while one is running, or without code to read", () => {
  expect(button()).not.toContain('disabled=""');
  expect(button({}, true)).toContain('disabled=""');
  expect(button({ source: null })).toContain('disabled=""');
});

it("asks once for agreement: the notice and an empty box, then only who agreed and when", () => {
  const asks = button({ agreed: null });
  expect(asks).toContain("Before code is sent to FreeAI");
  expect(asks).toContain("It may keep it.");
  expect(asks).toMatch(/<input type="checkbox"[^>]*required=""[^>]*name="agree"/); // cannot be skipped
  expect(asks).not.toContain("checked");
  expect(asks).not.toContain("disabled");

  const knows = button();
  expect(knows).toMatch(/Sara<\/strong> agreed on .*2026.* sent to FreeAI/);
  expect(knows).not.toContain("checkbox");
  expect(knows).toContain("It may keep it."); // still there to read
});

it("without a worker nobody knows which AI service it is, so there is nothing to agree to yet", () => {
  const nobody = button({ worker: null, service: null, agreed: null });
  expect(nobody).toContain("you have to agree to");
  expect(nobody).not.toContain("checkbox");
  expect(nobody).toMatch(/disabled="">\s*Start analysis/);
  // Agreed earlier: it may be started, and would wait.
  expect(button({ worker: null, service: null })).not.toContain("disabled");
});
