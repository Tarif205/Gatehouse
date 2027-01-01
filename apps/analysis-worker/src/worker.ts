/**
 * The worker as a program: it waits for submitted jobs and runs them, one at a time.
 *
 *   pnpm dev:worker
 *
 * The website never calls it. It writes a job to the database, and this program finds it there,
 * as the blueprint decided. So the website answers at once, and an analysis survives a closed tab.
 *
 * Free models only, for now. A click on a website must not be able to spend money.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { guardOutput } from "./acceptance-record.js";
import { runOneJob } from "./analyse.js";
import { keepClean } from "./copies.js";
import { connect, type Sql } from "./db.js";
import { DEMO_LABEL, demoMode } from "./demo-mode.js";
import { claimNextJob, failLostJobs, finishJob } from "./job-runner.js";
import { type ChosenModel, chooseModel } from "./model.js";

const LOOK_EVERY_MS = 1000;
const SPEAK_EVERY_MS = 5000;

/**
 * Says this worker is alive, and keeps saying it until the returned function is called. A failed
 * heartbeat is not fatal: the job itself will report a database that has gone away.
 */
export async function announce(
  sql: Sql,
  id: string,
  model: Pick<ChosenModel, "provider" | "modelId" | "grade">,
): Promise<() => Promise<void>> {
  const grade = model.grade === "evidence" ? "evidence" : "demo";
  const speak = () => sql`
    INSERT INTO "worker" (id, provider, model_id, model_grade)
    VALUES (${id}, ${model.provider}, ${model.modelId}, ${grade})
    ON CONFLICT (id) DO UPDATE SET seen_at = now()`;
  await speak();
  const timer = setInterval(() => void speak().catch(() => {}), SPEAK_EVERY_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await sql`DELETE FROM "worker" WHERE id = ${id}`;
  };
}

/** Takes the oldest waiting job and runs it. Undefined when nothing was waiting. */
export async function workOnce(
  sql: Sql,
  id: string,
  opts: Parameters<typeof runOneJob>[2],
  onStart: (job: { id: string; number: number; projectSlug: string }) => void = () => {},
) {
  await failLostJobs(sql);
  const job = await claimNextJob(sql, id);
  if (!job) return undefined;
  onStart(job);
  return { job, out: await runOneJob(sql, job, opts) };
}

async function main() {
  guardOutput([process.env.ANTHROPIC_API_KEY, process.env.GROQ_API_KEY, process.env.GITHUB_APP_PRIVATE_KEY]);
  const say = (line: string) => console.log(`[worker, ${DEMO_LABEL}] ${line}`);
  const chosen = chooseModel(process.env, {
    onWait: (ms) => say(`waiting ${Math.ceil(ms / 1000)}s, to stay inside Groq's free limit`),
  });
  if (chosen.grade !== "smoke-test-only") {
    console.error(
      `[worker] refusing to run: ${chosen.provider} costs money. Set MODEL_PROVIDER to groq or ollama.`,
    );
    process.exit(2);
  }
  await keepClean(say);
  const mode = demoMode(chosen);
  const sql = connect();
  const id = `worker-${randomUUID()}`;
  const leave = await announce(sql, id, chosen);
  let current: string | undefined;

  const stop = async () => {
    // Said at once rather than discovered a minute later.
    if (current) {
      await finishJob(sql, current, {
        status: "failed",
        reason: "the worker was stopped; start the analysis again",
      });
    }
    await leave();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop); // its window was closed

  say(`ready, model ${chosen.modelId}. Waiting for an analysis to be started from the dashboard.`);
  for (;;) {
    try {
      const done = await workOnce(
        sql,
        id,
        {
          repoPath: join(import.meta.dirname, "..", "..", ".."),
          limits: mode.limits,
          model: chosen.model,
          provider: chosen.provider,
          drafter: { modelId: chosen.modelId, grade: chosen.grade },
          pricePerMTok: mode.pricePerMTok,
          askAgainIfUnusable: mode.askAgainIfUnusable,
        },
        (job) => {
          current = job.id;
          say(`analysis ${job.number} of ${job.projectSlug} started`);
        },
      );
      current = undefined;
      if (done) {
        say(
          `analysis ${done.job.number} ${!done.out.ok ? `stopped: ${done.out.reason}` : done.out.written?.left ? `is incomplete: ${done.out.written.left} of ${done.out.written.total} tools are missing` : "is ready for review"}`,
        );
        continue;
      }
    } catch (err) {
      // The database went away, most likely. Keep the program alive and try again.
      say(`could not look for work: ${(err as Error).message}`);
      await sleep(SPEAK_EVERY_MS);
    }
    await sleep(LOOK_EVERY_MS);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[worker] ${(err as Error).message}`);
    process.exit(1);
  });
}
