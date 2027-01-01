/**
 * Connecting one repository on GitHub to a project.
 *
 * The browser sends only the repository's number. Its name comes from GitHub, and it has to be one
 * that the GitHub App may read and that the developer is an admin of. Each developer sees only the
 * repositories of the GitHub account they showed to be theirs (github-connection.ts).
 */
import { appFromEnv, connectGithub, type Github, GithubProblem, type Repository } from "@packages/github";
import { z } from "zod";
import type { Sql } from "./db.js";
import type { GithubConnection } from "./github-connection.js";

/** Undefined when no GitHub App is set up. Replaced in tests. */
export type FindGithub = () => Github | undefined;
export const githubFromEnv: FindGithub = () => {
  const app = appFromEnv();
  return app && connectGithub(app);
};

const by = z
  .string({ error: "Enter your name." })
  .trim()
  .min(1, "Enter your name.")
  .max(100, "Keep your name under 100 characters.");
export const connectSchema = z.strictObject({
  repositoryId: z.string({ error: "Choose a repository." }).regex(/^\d{1,15}$/, "Choose a repository."),
  /** A branch or a tag. The newest version of it is read. */
  branch: z
    .string({ error: "Enter a branch." })
    .trim()
    .min(1, "Enter a branch.")
    .max(200, "That branch name is too long.")
    .regex(/^[^\s\p{Cc}~^:?*[\\-][^\s\p{Cc}~^:?*[\\]*$/u, "That is not a name a branch can have."),
  folder: z
    .string()
    .trim()
    .max(300, "That folder is too long.")
    .transform((v) => v.replace(/^\.?\/+|\/+$/g, ""))
    .refine(
      (v) =>
        v === "" ||
        (!/[\\\p{Cc}]/u.test(v) &&
          v.split("/").every((p) => !["", ".", "..", ".git"].includes(p.toLowerCase()))),
      { message: "Write the folder as it is in the repository, such as apps/api." },
    )
    .optional(),
  by,
});
export const disconnectSchema = z.strictObject({ by });

export type GithubState =
  | { state: "none" }
  /** There is one, without the secret that connecting an account needs. */
  | { state: "no-secret" }
  /** This developer has not shown yet which GitHub account is theirs. */
  | { state: "not-connected" }
  | { state: "problem"; problem: string }
  | { state: "ready"; login: string; name: string; accessUrl: string; repositories: Repository[] };

const problemOf = (err: unknown): string => {
  if (err instanceof GithubProblem) return err.message;
  throw err;
};

export async function githubState(find: FindGithub, mine?: GithubConnection): Promise<GithubState> {
  try {
    const github = find();
    if (!github) return { state: "none" };
    const { name, accessUrl } = await github.about();
    if (!github.hasSecret) return { state: "no-secret" };
    if (!mine) return { state: "not-connected" };
    return { state: "ready", login: mine.login, name, accessUrl, repositories: mine.repositories };
  } catch (err) {
    return { state: "problem", problem: problemOf(err) };
  }
}

export async function connectRepository(
  sql: Sql,
  slug: string,
  d: z.infer<typeof connectSchema>,
  find: FindGithub,
  mine: GithubConnection | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!mine) return no("Connect your GitHub account first.");
  const [project] = await sql`select 1 from project where slug = ${slug}`;
  if (!project) return no("no such app");
  let name: string;
  try {
    const github = find();
    if (!github) return no("No GitHub App is set up yet.");
    await github.about(); // refuses an app that may do more than read
    const chosen = mine.repositories.find((r) => r.id === d.repositoryId);
    if (!chosen) return no("That is not one of the repositories you can connect.");
    const repo = await github.open(chosen.id, chosen.fullName, mine.userId); // asks GitHub again
    try {
      const commit = await repo.commit(d.branch);
      if (d.folder && !(await repo.hasFolder(commit, d.folder))) {
        return no(`There is no folder "${d.folder}" on ${d.branch} of ${repo.fullName}.`);
      }
      name = repo.fullName;
    } finally {
      await repo.close();
    }
  } catch (err) {
    return no(problemOf(err));
  }
  return await change(sql, slug, d.by, {
    source_kind: "github",
    source_repo: name,
    source_repo_id: d.repositoryId,
    source_ref: d.branch,
    source_subpath: d.folder || null,
  });
}

export const disconnectRepository = (sql: Sql, slug: string, who: string) =>
  change(sql, slug, who, {
    source_kind: "local-git",
    source_repo: null,
    source_repo_id: null,
    source_ref: null,
    source_subpath: null,
  });

type Source = {
  source_kind: "github" | "local-git";
  source_repo: string | null;
  source_repo_id: string | null;
  source_ref: string | null;
  source_subpath: string | null;
};
async function change(sql: Sql, slug: string, who: string, to: Source) {
  return await sql.begin(async (tx) => {
    const [was] = await tx`
      select source_kind, source_repo, source_repo_id, source_ref, source_subpath from project
      where slug = ${slug} for update`;
    if (!was) return { ok: false as const, reason: "no such app" };
    if (was.source_kind === "local-git" && was.source_ref) {
      return {
        ok: false as const,
        reason: "This project reads code on this computer. Create a new project for a repository on GitHub.",
      };
    }
    const said = (s: Record<string, unknown>) =>
      s.source_repo ? { repository: s.source_repo, branch: s.source_ref, folder: s.source_subpath } : null;
    const code = { from: said(was), to: said(to) };
    if (JSON.stringify(code.from) === JSON.stringify(code.to) && was.source_repo_id === to.source_repo_id) {
      return { ok: true as const };
    }
    await tx`update project set ${tx(to)} where slug = ${slug}`;
    await tx`
      insert into project_change (project_slug, changed_by, changes)
      values (${slug}, ${who}, ${tx.json({ code } as never)})`;
    return { ok: true as const };
  });
}
