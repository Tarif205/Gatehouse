/**
 * A smoke test: does a call to the configured provider go out and come back?
 *
 * That is ALL this checks. It is meant to be run against a free model (groq, or ollama with
 * no account at all) to prove the wiring - key, network, provider package, schema parsing -
 * before spending anything on the real run.
 *
 * It deliberately does not judge the draft. A small free model will produce something
 * schema-valid and frequently wrong, and reading that as a result is the cheapest possible
 * way to fool ourselves. The script says so in its own output, every time.
 *
 *   pnpm --filter @apps/analysis-worker smoke
 */

import { guardOutput } from "./acceptance-record.js";
import { draftCandidate } from "./discovery-agent.js";
import { ACCEPTANCE_MODEL, chooseModel } from "./model.js";
import type { Candidate } from "./work-list.js";

const candidate: Candidate = {
  method: "GET",
  path: "/tickets/{id}",
  foundIn: "code",
  notInOpenApi: true,
  evidence: { file: "src/server.ts", line: 3, rawPath: "/^\\/tickets\\/(\\d+)$/" },
};

const SAMPLE = `const tickets = [];
// reads any ticket without comparing owner to caller
const m = path.match(/^\\/tickets\\/(\\d+)$/);
if (m && req.method === "GET") {
  const found = tickets.find((t) => t.id === Number(m[1]));
  return found ? json(res, 200, found) : json(res, 404, { error: "not found" });
}`;

async function main() {
  guardOutput([process.env.ANTHROPIC_API_KEY, process.env.GROQ_API_KEY]);
  const chosen = chooseModel();
  console.log(`[smoke] provider: ${chosen.provider}  model: ${chosen.modelId}`);
  console.log(`[smoke] evidence grade: ${chosen.grade}`);

  const started = Date.now();
  const out = await draftCandidate({
    model: chosen.model,
    candidate,
    files: [{ path: "src/server.ts", bytes: SAMPLE.length, text: SAMPLE, scan: "clean", untrusted: true }],
    policy: "Customers may create tickets and see only their own.",
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  if (!out.ok) {
    console.error(`[smoke] FAILED after ${seconds}s: ${out.reason}`);
    process.exit(1);
  }

  console.log(`[smoke] a schema-valid record came back in ${seconds}s`);
  console.log(`[smoke]   tool name: ${out.draft.toolName}`);
  console.log(`[smoke]   findings: ${out.draft.findings.length}`);
  console.log(`[smoke]   tokens: ${out.usage.inputTokens} in, ${out.usage.outputTokens} out`);

  if (chosen.grade === "smoke-test-only") {
    console.log("");
    console.log("[smoke] The call works. That is the whole result.");
    console.log("[smoke] This model's DRAFT is not evidence of anything - do not read the");
    console.log("[smoke] findings above as a verdict on the code. Only the acceptance run on");
    console.log(`[smoke] ${ACCEPTANCE_MODEL} can say whether the agent does its job.`);
  }
}

main().catch((err) => {
  console.error(`[smoke] FAILED: ${(err as Error).message}`);
  process.exit(1);
});
