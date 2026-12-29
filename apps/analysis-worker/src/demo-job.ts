/**
 * Runs one real analysis job on a free model and leaves its proposals in the local database,
 * for the dashboard's Proposals screen.
 *
 *   pnpm --filter @apps/analysis-worker demo:job
 *
 * The same steps as the product: read, draft, validate, write proposals. It publishes nothing.
 * It needs the same agreement as the website: start an analysis there once, and agree, first.
 * The job is marked as a demo, and the dashboard labels everything in it. The dashboard can start
 * one too, when `pnpm dev:worker` is running; this runs a single one and stops.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { guardOutput } from "./acceptance-record.js";
import { runOneJob } from "./analyse.js";
import { connect } from "./db.js";
import { DEMO_LABEL, demoMode } from "./demo-mode.js";
import { chooseModel } from "./model.js";
import { announce } from "./worker.js";

const PROJECT = "helpdesk";
const say = (line: string) => console.log(`[${DEMO_LABEL}] ${line}`);

async function main() {
  guardOutput([process.env.ANTHROPIC_API_KEY, process.env.GROQ_API_KEY]);
  const chosen = chooseModel(process.env, {
    onWait: (ms) => say(`waiting ${Math.ceil(ms / 1000)}s, to stay inside Groq's free limit`),
  });
  if (chosen.grade !== "smoke-test-only") {
    console.error(`[${DEMO_LABEL}] refusing to run: ${chosen.provider} costs money. Use groq or ollama.`);
    process.exit(2);
  }
  const mode = demoMode(chosen);
  const sql = connect();
  let leave = async () => {};
  try {
    const [project] = await sql`select 1 from project where slug = ${PROJECT}`;
    if (!project) throw new Error(`there is no project "${PROJECT}"; run pnpm db:push and pnpm seed first`);

    const id = randomUUID();
    const me = `demo-job-${randomUUID()}`;
    leave = await announce(sql, me, chosen);
    const policies = { summary: "Customers may create tickets and see only their own." };
    const [row] = await sql`
      insert into job (id, number, project_slug, source_kind, source_ref, source_subpath, policies,
        status, requested_by, claimed_by, claimed_at)
      select ${id}, coalesce(max(number), 0) + 1, ${PROJECT}, 'local-git', 'HEAD', 'fixtures/helpdesk',
        ${sql.json(policies)}, 'running', 'demo', ${me}, now()
      from job where project_slug = ${PROJECT} returning number`;
    const number = Number(row?.number);
    say(`analysis ${number} of ${PROJECT}, model ${chosen.modelId}`);

    const out = await runOneJob(
      sql,
      {
        id,
        number,
        projectSlug: PROJECT,
        sourceKind: "local-git",
        sourceRef: "HEAD",
        sourceSubpath: "fixtures/helpdesk",
        commitSha: null,
        policies,
        status: "running",
        progress: null,
        failureReason: null,
        requestedBy: "demo",
      },
      {
        repoPath: join(import.meta.dirname, "..", "..", ".."),
        limits: mode.limits,
        model: chosen.model,
        provider: chosen.provider,
        drafter: { modelId: chosen.modelId, grade: chosen.grade },
        pricePerMTok: mode.pricePerMTok,
        askAgainIfUnusable: mode.askAgainIfUnusable,
      },
    );
    if (!out.ok) throw new Error(`analysis ${number} failed: ${out.reason}`);
    const w = out.written;
    say(
      `${w?.accepted} passed our checks, ${w?.rejected} rejected, ${w?.dismissed} dismissed, ` +
        `${w?.undrafted} without a usable answer, ${w?.findings} findings`,
    );
    say(`to keep it for the dashboard: pnpm --filter "@apps/request-handler" save-run ${number}`);
  } finally {
    await leave();
    await sql.end();
  }
}

main().catch((err) => {
  console.error(`[${DEMO_LABEL}] ${(err as Error).message}`);
  process.exit(1);
});
