/**
 * What one acceptance run leaves behind, and the rules about taking three of them.
 *
 * A result nobody can trace is an anecdote. Each run writes one file naming the commit, the
 * model, the settings, the money, the time and every answer the model gave - including the
 * ones the validator threw away, which are the ones a summary would leave out.
 *
 * The file is created BEFORE the first call. A run that crashes or is interrupted therefore
 * still counts as a run that did not pass, and cannot be quietly had another go at.
 */

import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const RUNS_PER_SERIES = 3;

/** Everything that decides what an acceptance run does. A change here is a different commit. */
const WHAT_RUNS = [
  "apps/analysis-worker/src",
  "apps/analysis-worker/package.json",
  "packages",
  "fixtures",
  "package.json",
  "pnpm-lock.yaml",
];

/** The commit being tested, or a refusal if the files on disk are not that commit. */
export async function committedVersion(repoPath: string): Promise<string> {
  const { stdout: changed } = await run("git", ["-C", repoPath, "status", "--porcelain", "--", ...WHAT_RUNS]);
  if (changed.trim()) {
    throw new Error(`these files are not committed, so no commit describes this run:\n${changed.trimEnd()}`);
  }
  const { stdout } = await run("git", ["-C", repoPath, "rev-parse", "HEAD"]);
  return stdout.trim();
}

export type RunIdentity = { commit: string; model: string; settings: Record<string, unknown> };

/**
 * Opens the next run of the series for this commit, or refuses.
 *
 * Refuses a fourth run, a run whose model or settings differ from the earlier ones, and a run
 * after one that did not pass - unless the owner has seen that one and said to go on.
 */
export async function openRun(
  resultsDir: string,
  identity: RunIdentity,
  opts: { afterFailure: boolean },
): Promise<{ number: number; file: string; startedAt: string }> {
  const dir = join(resultsDir, identity.commit.slice(0, 10));
  await mkdir(dir, { recursive: true });
  const earlier = (await readdir(dir)).filter((n) => /^run-\d+\.json$/.test(n)).sort();

  if (earlier.length >= RUNS_PER_SERIES) {
    throw new Error(`all ${RUNS_PER_SERIES} runs of this commit are done; there is no fourth`);
  }
  for (const name of earlier) {
    const was = JSON.parse(await readFile(join(dir, name), "utf8")) as RunIdentity & { result?: string };
    const same = (r: RunIdentity) => JSON.stringify([r.commit, r.model, r.settings]);
    if (same(was) !== same(identity)) {
      throw new Error(`${name} used a different commit, model or settings; the runs would not be comparable`);
    }
    if (was.result !== "PASSED" && !opts.afterFailure) {
      throw new Error(
        `${name} did not pass (${was.result}). Stop and show it to the owner. ` +
          `Only if they say to go on: add --after-failure`,
      );
    }
  }

  const number = earlier.length + 1;
  const file = join(dir, `run-${number}.json`);
  const startedAt = new Date().toISOString();
  const opening = { run: number, ...identity, startedAt, result: "NOT FINISHED" };
  // "wx": two runs started together must not both believe they are the same one.
  await writeFile(file, `${JSON.stringify(opening, null, 2)}\n`, { flag: "wx" });
  return { number, file, startedAt };
}

/** Removes our key from text, whatever put it there. Also anything shaped like such a key. */
export function withoutKeys(text: string, keys: (string | undefined)[]): string {
  let out = text;
  for (const key of keys) if (key) out = out.replaceAll(key, "[key removed]");
  return out.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[key removed]");
}

/**
 * Puts that filter in front of everything this process prints.
 *
 * On the stream rather than on our own print calls: the line that leaks a key is the one
 * somebody else's library wrote.
 */
export function guardOutput(keys: (string | undefined)[]): void {
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) =>
      write(typeof chunk === "string" ? withoutKeys(chunk, keys) : chunk, ...rest)) as typeof stream.write;
  }
}

export async function saveRun(file: string, record: unknown, keys: (string | undefined)[]): Promise<void> {
  await writeFile(file, withoutKeys(`${JSON.stringify(record, null, 2)}\n`, keys));
}
