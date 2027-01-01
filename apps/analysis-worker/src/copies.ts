/**
 * The copies of a developer's code on this computer, and that none of them stays.
 *
 * An analysis needs its copy for seconds. It is deleted as soon as it was read, and also when the
 * analysis fails or the program is stopped. A program that was killed cannot delete anything, so
 * the worker deletes what was left behind: when it starts, and now and then while it waits.
 */

import { rmSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The number is the program that made it. Older versions of Gatehouse left that out. */
const A_COPY = /^gatehouse-code-(?:(\d+)-)?[A-Za-z0-9]{6}$/;
/** A copy in use is marked every minute, so one without a mark for this long is used by nobody. */
const MARK_EVERY_MS = 60_000;
const UNUSED_AFTER_MS = 10 * MARK_EVERY_MS;
const CLEAN_EVERY_MS = 10 * 60_000;
const ALL_OF_IT = { recursive: true, force: true } as const;
/** Five seconds: on Windows an open file cannot be deleted, and a git that was stopped takes a moment to end. */
const TRIES = 25;
const BETWEEN_TRIES_MS = 200;

const inUse = new Map<string, AbortController>();
const saidAbout = new Set<string>();

export type Copy = {
  dir: string;
  /** For the programs that write into it. They have to end before it can be deleted. */
  signal: AbortSignal;
  /** Deletes it. Never fails: what cannot be deleted now is tried again later. */
  dispose: () => Promise<void>;
};

/** A new, empty folder for one copy. */
export async function newCopy(): Promise<Copy> {
  deleteOnExit();
  const dir = await mkdtemp(join(tmpdir(), `gatehouse-code-${process.pid}-`));
  const end = new AbortController();
  inUse.set(dir, end);
  const mark = setInterval(() => {
    const now = new Date();
    utimes(dir, now, now).catch(() => {});
  }, MARK_EVERY_MS);
  mark.unref();
  return {
    dir,
    signal: end.signal,
    dispose: async () => {
      clearInterval(mark);
      await remove(dir, TRIES);
      inUse.delete(dir);
    },
  };
}

async function remove(dir: string, tries = 1): Promise<boolean> {
  try {
    await rm(dir, ALL_OF_IT);
    return true;
  } catch (err) {
    if (tries > 1) {
      await sleep(BETWEEN_TRIES_MS);
      return remove(dir, tries - 1);
    }
    if (!saidAbout.has(dir)) {
      console.error(
        `A copy of the code could not be deleted yet, it is tried again later: ${(err as Error).message}`,
      );
    }
    saidAbout.add(dir);
    return false;
  }
}

/** Deletes the copies that nobody uses any more, and gives how many that were. */
export async function deleteLeftovers(): Promise<number> {
  let deleted = 0;
  for (const entry of await readdir(tmpdir(), { withFileTypes: true })) {
    const name = A_COPY.exec(entry.name);
    const dir = join(tmpdir(), entry.name);
    // A link with such a name would lead to something that is not ours.
    if (!name || !entry.isDirectory() || inUse.has(dir)) continue;
    const marked = await stat(dir).then(
      (s) => s.mtimeMs,
      () => 0,
    );
    // The number of a program that ended may belong to another one by now, so both are asked.
    const isSilent = Date.now() - marked > UNUSED_AFTER_MS;
    if (!isSilent && (name[1] === undefined || isRunning(Number(name[1])))) continue;
    if (await remove(dir)) deleted++;
  }
  return deleted;
}

/** Deletes them now, and again every ten minutes for as long as this program runs. */
export async function keepClean(say: (line: string) => void): Promise<void> {
  const clean = async () => {
    try {
      const count = await deleteLeftovers();
      const what = count === 1 ? "a copy" : `${count} copies`;
      if (count > 0) say(`deleted ${what} of code that an earlier run left behind`);
    } catch (err) {
      say(`could not look for copies of code that were left behind: ${(err as Error).message}`);
    }
  };
  await clean();
  setInterval(clean, CLEAN_EVERY_MS).unref();
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // sends nothing, only asks
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // there, and not ours
  }
}

let isSet = false;
function deleteOnExit(): void {
  if (isSet) return;
  isSet = true;
  process.on("exit", () => {
    for (const end of inUse.values()) end.abort();
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (const dir of inUse.keys()) {
      // What is still there after this is deleted at the next start.
      for (let i = 0; i < TRIES; i++) {
        try {
          rmSync(dir, ALL_OF_IT);
          break;
        } catch {
          Atomics.wait(wait, 0, 0, BETWEEN_TRIES_MS);
        }
      }
    }
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    // Asked first, so that a program with its own way to stop is still counted and gets its turn.
    process.prependListener(signal, () => {
      if (process.listenerCount(signal) === 1) process.exit(1);
    });
  }
}
