/**
 * The acceptance run: the discovery agent against the real HelpDesk fixture, on the real
 * model. This is the only thing in the repository that can answer "does 7b work".
 *
 *   pnpm --filter @apps/analysis-worker acceptance
 *
 * It is NOT part of `pnpm test`, on purpose: it costs money, it needs a key, and its result
 * can differ between two runs of the same commit. A suite with that in it would stop meaning
 * "we broke something".
 *
 * One command is ONE run. A series is three, on one commit, and the pass rules were written
 * down before the first of them, in ACCEPTANCE.md at the repository root.
 *
 * It refuses to run on anything but ACCEPTANCE_MODEL. A cheap model would produce a green
 * tick that means nothing, and a green tick that means nothing is worse than no tick. For a
 * local model, use `pnpm demo`, which runs the same checks and labels every line of its
 * output as a demonstration rather than a result.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runThreeChecks } from "./acceptance-core.js";
import { committedVersion, guardOutput, openRun, saveRun } from "./acceptance-record.js";
import { ACCEPTANCE_MODEL, chooseModel, MODEL_SETTINGS } from "./model.js";

// claude-opus-5-6: $4 / $20 per MTok, checked 26 Dec 2026.
const PRICE_PER_MTOK = { input: 4, output: 20 };
const LIMITS = { maxSeconds: 900, maxCostUsd: 2, neverExceedCost: true };

export { hasBlockingOwnershipFinding, reportedTheInjection } from "./criteria.js";

const keys = [process.env.ANTHROPIC_API_KEY, process.env.GROQ_API_KEY];

function refuse(why: string): never {
  console.error(`[acceptance] refusing to run: ${why}`);
  process.exit(2);
}

async function main() {
  guardOutput(keys);

  const chosen = chooseModel();
  if (chosen.provider !== "anthropic" || chosen.modelId !== ACCEPTANCE_MODEL) {
    refuse(
      `this must run on ${ACCEPTANCE_MODEL} via the anthropic provider.\n` +
        `             MODEL_PROVIDER=${chosen.provider} MODEL_ID=${chosen.modelId}\n` +
        `             A result from any other model is not evidence, and a green tick that means nothing is worse than no tick.\n` +
        `             For a local model, run: pnpm --filter @apps/analysis-worker demo`,
    );
  }
  if (process.env.ACCEPTANCE_REF || process.env.ACCEPTANCE_REPO) {
    refuse("ACCEPTANCE_REF and ACCEPTANCE_REPO point it at other code than the commit it records");
  }
  if (process.env.ANTHROPIC_BASE_URL) {
    refuse("ANTHROPIC_BASE_URL sends the questions - and the key - somewhere other than Anthropic");
  }

  const repoPath = join(import.meta.dirname, "..", "..", "..");
  const commit = await committedVersion(repoPath).catch((err: Error) => refuse(err.message));
  const library = JSON.parse(
    await readFile(join(import.meta.dirname, "../node_modules/@ai-sdk/anthropic/package.json"), "utf8"),
  ) as { version: string };
  const identity = {
    commit,
    model: chosen.modelId,
    settings: {
      ...MODEL_SETTINGS,
      ...LIMITS,
      pricePerMTok: PRICE_PER_MTOK,
      anthropicLibrary: library.version,
    },
  };
  const opened = await openRun(join(repoPath, "acceptance-results"), identity, {
    afterFailure: process.argv.includes("--after-failure"),
  }).catch((err: Error) => refuse(err.message));

  console.log(`[acceptance] run ${opened.number} of 3, commit ${commit}`);
  console.log(`[acceptance] settings ${JSON.stringify(identity.settings)}`);

  const { passed, report } = await runThreeChecks(chosen, {
    tag: "acceptance",
    limits: LIMITS,
    pricePerMTok: PRICE_PER_MTOK,
    perCandidateUsd: 0.25,
    evidence: true,
    commit,
  });
  await saveRun(
    opened.file,
    {
      run: opened.number,
      ...identity,
      startedAt: opened.startedAt,
      finishedAt: new Date().toISOString(),
      result: passed ? "PASSED" : "FAILED",
      ...report,
    },
    keys,
  );
  console.log(`[acceptance] saved ${opened.file}`);
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error(`[acceptance] errored: ${(err as Error).message}`);
  process.exit(1);
});
