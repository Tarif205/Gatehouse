import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Analyze, NO_WORKER, Progress } from "./Analyze";
import { type Analysis, DEMO_LABEL, type Setup } from "./analyses";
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
  source: { ref: "HEAD", subpath: "some/folder" },
  worker: { modelId: "free-model", modelGrade: "demo" },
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

it("cannot be clicked while one is running, or without code to read", () => {
  expect(button()).not.toContain('disabled=""');
  expect(button({}, true)).toContain('disabled=""');
  expect(button({ source: null })).toContain('disabled=""');
});
