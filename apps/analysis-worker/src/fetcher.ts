/**
 * Step 2: get ONE chosen version of the developer's code, read-only.
 *
 * Two rules from the blueprint shape this file:
 *   - never run the developer's code. So: no install, no build, nothing is imported from
 *     the fetched copy. `git archive` writes plain files and runs none of them.
 *   - one repository, one chosen version. The commit is resolved to a full sha and recorded
 *     with the job, so a proposal can always be traced to the exact text it was made from.
 *
 * `git` is the only program this worker ever starts, and an architecture test holds us to
 * that. The source is behind an interface so the GitHub reader drops in later without the
 * rest of the worker noticing - the same shape as `connectionType: "http"` leaving room for
 * the legacy adapter.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type CodeSource =
  | { kind: "local-git"; repoPath: string; ref: string; subpath?: string }
  | { kind: "github"; owner: string; repo: string; ref: string; subpath?: string };

export type FetchedCode = {
  /** Where the read-only copy lives. Nothing here is ever executed. */
  dir: string;
  /** The full commit sha the copy came from. */
  commitSha: string;
  /** Call when finished with the copy. */
  dispose: () => Promise<void>;
};

/** Resolve a ref (branch, tag, HEAD, short sha) to the full commit sha it names now. */
async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  const { stdout } = await run("git", ["-C", repoPath, "rev-parse", `${ref}^{commit}`]);
  return stdout.trim();
}

export async function fetchCode(source: CodeSource): Promise<FetchedCode> {
  if (source.kind === "github") {
    // Deliberately not built in 7a. A local commit is a real "one chosen version", so the
    // worker can be finished and tested without a GitHub token on the critical path.
    throw new Error("github source is not implemented yet; slice 7a uses local-git");
  }

  const commitSha = await resolveCommit(source.repoPath, source.ref);
  const dir = await mkdtemp(join(tmpdir(), "gatehouse-code-"));
  const indexFile = join(dir, ".gatehouse-index");
  const dispose = () => rm(dir, { recursive: true, force: true });

  try {
    // Writes the chosen commit's files into our own directory, using a THROWAWAY index:
    // without GIT_INDEX_FILE this would stage into the developer's real index and quietly
    // rewrite what they had staged. It runs nothing from the code, and it is git - the only
    // program this worker starts, which is what lets the architecture test be absolute.
    await run(
      "git",
      [
        `--git-dir=${join(source.repoPath, ".git")}`,
        `--work-tree=${dir}`,
        "checkout",
        commitSha,
        "--",
        source.subpath ?? ".",
      ],
      { env: { ...process.env, GIT_INDEX_FILE: indexFile } },
    );
    await rm(indexFile, { force: true });
  } catch (err) {
    await dispose();
    throw err;
  }

  // Root the copy at the app itself, not at the repository. A path in the evidence should
  // read `src/server.ts`, the way the developer sees their own app, rather than carrying our
  // monorepo's layout into every finding.
  return { dir: source.subpath ? join(dir, source.subpath) : dir, commitSha, dispose };
}
