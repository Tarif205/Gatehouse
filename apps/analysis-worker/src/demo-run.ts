/**
 * The demo run: the same three checks as the acceptance run, on a local model.
 *
 *   pnpm --filter @apps/analysis-worker demo
 *
 * Why it exists: development and demonstrations should not cost money or need a key, and a
 * local model is enough to show what the agent DOES - one candidate per request, evidence it
 * must cite, a form it cannot exceed.
 *
 * Why it is not evidence: a 3B model running on a laptop and claude-opus-5-5 are not the same
 * instrument. If this run passes all three checks, that is a pleasant surprise and not a
 * product claim; if it fails criterion 2 or 3, that tells you about the small model, not about
 * the agent. Only `pnpm acceptance` can answer whether the drafts are any good - which is why
 * every line here is tagged `demo` and the banner says so above and below the verdict.
 *
 * It refuses to run on anthropic: billing a real key for a run whose output is stamped
 * "not evidence" is the worst of both.
 */

import { runThreeChecks } from "./acceptance-core.js";
import { ACCEPTANCE_MODEL, chooseModel } from "./model.js";

const LABEL = "demo - local model, not evidence";

const BANNER =
  `${LABEL.toUpperCase()}\n` +
  `These three checks are the real ones, but the instrument is not.\n` +
  `A pass here is not a product claim; a failure here is a fact about\n` +
  `the small model, not about the agent. Only ${ACCEPTANCE_MODEL} answers that:\n` +
  `  pnpm --filter @apps/analysis-worker acceptance`;

async function main() {
  const chosen = chooseModel();
  if (chosen.provider === "anthropic") {
    console.error(
      `[demo] refusing to run: MODEL_PROVIDER=anthropic spends real money on a run whose\n` +
        `       output is labelled "${LABEL}". Set MODEL_PROVIDER=ollama (or groq) for the demo,\n` +
        `       or run the real thing: pnpm --filter @apps/analysis-worker acceptance`,
    );
    process.exit(2);
  }
  if (chosen.grade !== "smoke-test-only") {
    // Belt and braces: if a provider is ever promoted to "evidence", it does not silently
    // become demo-able just because it is not anthropic.
    console.error(
      `[demo] refusing to run: ${chosen.provider} is graded "${chosen.grade}", not a demo provider.`,
    );
    process.exit(2);
  }

  const { passed } = await runThreeChecks(chosen, {
    tag: "demo",
    banner: BANNER,
    // Generous: a local model on a laptop is slow, and a timeout mid-demo looks like a bug.
    limits: { maxSeconds: 3600, maxCostUsd: 0 },
    // Local inference has no per-token price. Reporting $0.000 would invite the question;
    // zeroes keep the cost line honest and the run prints "no money spent" instead.
    pricePerMTok: { input: 0, output: 0 },
    evidence: false,
  });

  // The exit code still reflects the checks - a demo that always exits 0 is a demo that cannot
  // show anything going wrong - but the banner above and below makes clear what it is worth.
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`[demo] errored: ${(err as Error).message}`);
  process.exit(1);
});
