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
 * that. The source is behind an interface, so the rest of the worker does not notice whether the
 * code came from this computer or from GitHub.
 *
 * A repository on GitHub may hold anything, so git gets no chance to act on it: no links to other
 * places on this computer, no filters, no hooks, no other repositories inside it.
 */

import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { appFromEnv, connectGithub, type GithubPlaces, GithubProblem } from "@packages/github";
import { type Copy, newCopy } from "./copies.js";

const run = promisify(execFile);

export type CodeSource =
  | { kind: "local-git"; repoPath: string; ref: string; subpath?: string }
  | {
      kind: "github";
      repository: string;
      repositoryId: string;
      /** GitHub's number for the developer it is read for. Null when they connected no account. */
      githubUserId: string | null;
      ref: string;
      subpath?: string;
    };

export type FetchedCode = {
  /** Where the read-only copy lives. Nothing here is ever executed. */
  dir: string;
  /** The full commit sha the copy came from. */
  commitSha: string;
  /** Deletes the copy. Call it as soon as the files were read. */
  dispose: () => Promise<void>;
};

/** Resolve a ref (branch, tag, HEAD, short sha) to the full commit sha it names now. */
async function resolveCommit(repoPath: string, ref: string): Promise<string> {
  const { stdout } = await run("git", ["-C", repoPath, "rev-parse", `${ref}^{commit}`]);
  return stdout.trim();
}

/** Larger than this, with its history, and it is more likely the wrong repository than an app. */
const MOST_KB = 1_000_000;
const FETCH_MS = 180_000;

async function fetchFromGithub(
  source: Extract<CodeSource, { kind: "github" }>,
  places?: GithubPlaces,
): Promise<FetchedCode> {
  const app = appFromEnv();
  if (!app) throw new GithubProblem("no GitHub App is set up in .env, so the code cannot be read");
  if (!source.githubUserId) {
    throw new GithubProblem(
      "nobody has shown yet that this repository is theirs. Connect GitHub on the Project settings page",
    );
  }
  const repo = await connectGithub(app, places).open(
    source.repositoryId,
    source.repository,
    source.githubUserId,
  );
  let copy: Copy | undefined;
  try {
    if (repo.sizeKb > MOST_KB) {
      throw new GithubProblem(`${repo.fullName} is larger than 1 GB, which is more than Gatehouse reads`);
    }
    const commitSha = await repo.commit(source.ref);
    copy = await newCopy();
    const { dir, dispose, signal } = copy;
    const store = join(dir, "store");
    const code = join(dir, "code");
    await mkdir(code);
    const settings = {
      // In the environment, where a list of running programs does not show it.
      [`http.${repo.url}.extraHeader`]: `Authorization: Basic ${Buffer.from(`x-access-token:${repo.pass}`).toString("base64")}`,
      "http.followRedirects": "false",
      "credential.helper": "",
      "core.symlinks": "false",
      "core.hooksPath": "/dev/null",
      "core.longpaths": "true",
    };
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: String(Object.keys(settings).length),
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    };
    Object.entries(settings).forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    const git = (args: string[]) => run("git", args, { env, signal, timeout: FETCH_MS });
    try {
      await git(["init", "--quiet", "--bare", "--template=", store]);
      // Counts above the repository's own .gitattributes, which could ask for a filter to be run.
      await mkdir(join(store, "info"), { recursive: true });
      await writeFile(join(store, "info", "attributes"), "* -filter -text -ident -working-tree-encoding\n");
      await git([
        `--git-dir=${store}`,
        "fetch",
        "--quiet",
        "--depth=1",
        "--no-tags",
        "--no-recurse-submodules",
        repo.url,
        commitSha,
      ]);
      const what = source.subpath ?? ".";
      await git([
        "--literal-pathspecs",
        `--git-dir=${store}`,
        `--work-tree=${code}`,
        "checkout",
        commitSha,
        "--",
        what,
      ]);
    } catch (err) {
      const said = String((err as { stderr?: unknown }).stderr ?? "");
      if (/did not match any file/.test(said)) {
        throw new GithubProblem(`there is no folder "${source.subpath}" in this version of ${repo.fullName}`);
      }
      const why = said.trim().split(/\r?\n/).at(-1);
      throw new GithubProblem(
        `the code of ${repo.fullName} could not be copied from GitHub${why && `: ${why}`}`,
      );
    }
    // Only the chosen files are left, not the version they came from.
    await rm(store, { recursive: true, force: true, maxRetries: 3 });
    return { dir: source.subpath ? join(code, source.subpath) : code, commitSha, dispose };
  } catch (err) {
    await copy?.dispose();
    throw err;
  } finally {
    await repo.close();
  }
}

export async function fetchCode(source: CodeSource, github?: GithubPlaces): Promise<FetchedCode> {
  if (source.kind === "github") return fetchFromGithub(source, github);

  const commitSha = await resolveCommit(source.repoPath, source.ref);
  const { dir, dispose, signal } = await newCopy();
  const indexFile = join(dir, ".gatehouse-index");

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
      { env: { ...process.env, GIT_INDEX_FILE: indexFile }, signal },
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
