import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Analysis, PossibleSecret } from "./analyses";
import { AnalysisView } from "./Proposals";
import savedRun from "./saved-run.json";

const one: PossibleSecret = {
  id: 0,
  file: "src/config.ts",
  line: 12,
  type: "password",
  canClear: true,
  cleared: false,
  inTest: false,
};
const view = (secrets: PossibleSecret[], over: Partial<Analysis> = {}) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AnalysisView
        analysis={{
          ...(savedRun.analysis as Analysis),
          proposals: [],
          modelId: null,
          modelGrade: null,
          status: "blocked",
          secrets,
          ...over,
        }}
      />
    </QueryClientProvider>,
  );

it("says that nothing was sent, and which file, line and kind to fix", () => {
  const html = view([one]);
  expect(html).toContain("Nothing was sent to the AI");
  expect(html).toContain("src/config.ts:12");
  expect(html).toContain("<span>password</span>");
  expect(html).toContain(">Stopped: possible secret<");
  expect(html).not.toContain("Blocked"); // a tool with a problem was called that too
  expect(html).not.toContain("The model behind this was not recorded"); // no model was asked
});

it("offers to mark a false alarm only when that can be saved", () => {
  expect(view([one])).toContain("Mark as not a secret");
  const without = view([{ ...one, canClear: false }]);
  expect(without).not.toContain("Mark as not a secret");
  expect(without).toContain("SECRET_SCAN_KEY");
});

it("once all are marked, it says to analyze again", () => {
  const html = view([{ ...one, cleared: true }]);
  expect(html).toContain("Click Analyze to try again");
  expect(html).toContain("Marked as not a secret");
});

it("is shown for a blocked analysis only", () => {
  expect(view([], { status: "failed" })).not.toContain("Nothing was sent to the AI");
});

it("offers all findings in test files in one go, and lists those files first", () => {
  const test = { ...one, id: 1, file: "test/user.js", line: 3, inTest: true };
  const html = view([one, test, { ...test, id: 2, line: 9 }, { ...test, id: 3, line: 11, cleared: true }]);
  const box = html.slice(html.indexOf("Mark all 2 findings in test files"), html.indexOf("Mark these as"));
  expect(box).toContain("test/user.js");
  expect(box).toContain("line 3, 9");
  expect(box).not.toContain("src/config.ts");
  expect(box).toContain('name="reason"');
  expect(view([one])).not.toContain("in test files");
  expect(view([{ ...test, canClear: false }])).not.toContain("Mark the finding in test files");
});

it("has a box for all of them, once there is more than one", () => {
  expect(view([one, { ...one, id: 1 }])).toContain("Select all");
  expect(view([one])).not.toContain("Select all");
  expect(view([one, { ...one, id: 1, cleared: true }])).not.toContain("Select all");
});
