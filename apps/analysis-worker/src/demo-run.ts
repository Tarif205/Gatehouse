/**
 * The demo run: the same checks as the acceptance run, on a free model.
 *
 *   pnpm --filter @apps/analysis-worker demo
 *
 * Why it exists: development and demonstrations should not cost money, and a free model is
 * enough to show what the agent DOES - one candidate per request, evidence it must cite, a form
 * it cannot exceed. Two are supported: Groq's free plan (MODEL_PROVIDER=groq, needs a free key),
 * and a small model on this machine (MODEL_PROVIDER=ollama, needs no account).
 *
 * Why it is not evidence: neither is the model that will ship. If this run passes every check,
 * that is a pleasant surprise and not a product claim; if it fails one, that tells you about the
 * demo model, not about the agent. Only `pnpm acceptance` can answer whether the drafts are any
 * good - which is why every line here starts with "demo - not evidence".
 *
 * It refuses to run on anthropic: billing a real key for a run whose output is stamped
 * "not evidence" is the worst of both.
 */

import { runThreeChecks } from "./acceptance-core.js";
import { guardOutput } from "./acceptance-record.js";
import { DEMO_LABEL, demoMode } from "./demo-mode.js";
import { chooseModel } from "./model.js";

function refuse(why: string): never {
  console.error(`[${DEMO_LABEL}] refusing to run: ${why}`);
  process.exit(2);
}

async function main() {
  guardOutput([process.env.ANTHROPIC_API_KEY, process.env.GROQ_API_KEY]);
  const chosen = chooseModel(process.env, {
    onWait: (ms) =>
      console.log(`[${DEMO_LABEL}] waiting ${Math.ceil(ms / 1000)}s, to stay inside Groq's free limit`),
  });
  if (chosen.provider === "anthropic") {
    refuse(
      `MODEL_PROVIDER=anthropic spends real money on a run that proves nothing.\n` +
        `       Set MODEL_PROVIDER=groq (or ollama) for the demo.`,
    );
  }
  // Belt and braces: if a provider is ever promoted to "evidence", it does not silently
  // become demo-able just because it is not anthropic.
  if (chosen.grade !== "smoke-test-only") {
    refuse(`${chosen.provider} is graded "${chosen.grade}", not a demo provider.`);
  }

  const { passed } = await runThreeChecks(chosen, demoMode(chosen));

  // The exit code still reflects the checks - a demo that always exits 0 is a demo that cannot
  // show anything going wrong - but the label on every line makes clear what it is worth.
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`[${DEMO_LABEL}] errored: ${(err as Error).message}`);
  process.exit(1);
});
