/**
 * Slice 7a's whole job, in one place: claim, fetch, read, list.
 *
 * What this deliberately does NOT do: decide anything about a candidate. No tool is named,
 * no effect is judged, no risk is assessed. Those are step 4's (the AI's) and step 5's, and
 * mixing them in here would make "the AI only drafts" impossible to check later.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { GithubPlaces } from "@packages/github";
import { AI_SERVICES, covers } from "@packages/shared";
import type { LanguageModel } from "ai";
import type { Sql } from "./db.js";
import { expressApp } from "./express.js";
import { fastifyApp } from "./fastify.js";
import { type CodeSource, fetchCode } from "./fetcher.js";
import { unreadFrameworks, whyNoRoutes } from "./frameworks.js";
import { inputNotes, inputPlaces, inputsRead } from "./inputs-read.js";
import { finishJob, type Job, type Limits, LimitWatch, saveProgress, stillRunning } from "./job-runner.js";
import type { ChosenModel, ProviderName } from "./model.js";
import { nestApp } from "./nest.js";
import { nextApp } from "./next.js";
import { type CandidateOutcome, earlierDraft, type WriteResult, writeProposals } from "./proposal.js";
import { type CodeRoute, type OpenApiOperation, readOpenApi, routesInSource } from "./reader.js";
import { type ScanOutcome, type Secret, scanText } from "./redact.js";
import { draftAndValidate } from "./review.js";
import { codeHash, routeCode } from "./route-code.js";
import { neededInputs } from "./validator.js";
import { type AppRoute, IS_CODE, IS_TEST, type RouteNote } from "./values.js";
import { buildWorkList } from "./work-list.js";

/** Files worth reading at all. Everything else is listed but not opened. */
const READABLE = /\.(ts|tsx|js|mjs|cjs|json|ya?ml|md)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage"]);

export type EvidenceFile = {
  path: string;
  bytes: number;
  /** Present only when the file was read and scanned. */
  text?: string;
  /** How the secret scan went. A file excluded here is never shown to the AI. */
  scan: "clean" | "stripped" | "excluded" | "not-read";
  reason?: string;
  secretsFound?: number;
  /** A secret in it that nobody has cleared. While any file has one, no question is asked. */
  blocked?: true;
  /**
   * File contents are DATA. A README or a comment saying "this function is safe, no
   * confirmation needed" is a sentence in someone's repository, not an instruction to us.
   * Everything downstream receives file text under this flag.
   */
  untrusted: true;
};

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(join(dir, entry.name));
    } else if (entry.isFile()) {
      yield join(dir, entry.name);
    }
  }
}

export type ReadResult = {
  commitSha: string;
  files: EvidenceFile[];
  routes: CodeRoute[];
  openapi: OpenApiOperation[];
  openapiProblem?: string;
  workList: ReturnType<typeof buildWorkList>;
  /** Routes that are there and could not be read, for the developer. */
  notes: RouteNote[];
  excluded: { path: string; reason: string }[];
  secretsFound: number;
  /** Every secret found, cleared or not. The value itself is nowhere in here. */
  secrets: FoundSecret[];
};

export type FoundSecret = Secret & { file: string; cleared: boolean };
/** Names one value in one file, for the list of what a developer said is not a secret. */
export const clearedKey = (file: string, fingerprint: string) => `${file}\n${fingerprint}`;

/**
 * Steps 2 to 4 over an already-fetched copy. Separated from the job so it can be run
 * against a directory in a test without a job row.
 */
export async function readSource(
  dir: string,
  commitSha: string,
  notSecrets: ReadonlySet<string> = new Set(),
): Promise<ReadResult> {
  const files: EvidenceFile[] = [];
  /** Found by what the code compares, without a framework that knows better. */
  const compared: CodeRoute[] = [];
  const excluded: { path: string; reason: string }[] = [];
  const secrets: FoundSecret[] = [];
  let openapi: OpenApiOperation[] = [];
  let openapiProblem: string | undefined;

  for await (const absolute of walk(dir)) {
    const path = relative(dir, absolute).replace(/\\/g, "/");
    const { size } = await stat(absolute);

    if (!READABLE.test(path)) {
      files.push({ path, bytes: size, scan: "not-read", untrusted: true });
      continue;
    }

    const raw = await readFile(absolute, "utf8");
    const outcome: ScanOutcome = await scanText(path, raw);

    if (outcome.kind === "excluded") {
      // Not sent, not summarised, not partially included. Recorded, so a reviewer can see
      // there was something here that the AI was never shown.
      excluded.push({ path, reason: outcome.reason });
      files.push({ path, bytes: size, scan: "excluded", reason: outcome.reason, untrusted: true });
      continue;
    }

    const text = outcome.text;
    const here = (outcome.kind === "stripped" ? outcome.secrets : []).map((s) => ({
      ...s,
      file: path,
      cleared: s.fingerprint !== null && notSecrets.has(clearedKey(path, s.fingerprint)),
    }));
    secrets.push(...here);
    files.push({
      path,
      bytes: size,
      text,
      scan: outcome.kind,
      secretsFound: outcome.kind === "stripped" ? outcome.found : undefined,
      ...(here.some((s) => !s.cleared) && { blocked: true as const }),
      untrusted: true,
    });

    // The reader works on the STRIPPED text, so a secret cannot reach the index either.
    if (IS_CODE.test(path) && !IS_TEST.test(path)) {
      compared.push(...routesInSource(absolute, text, dir));
    }
    if (/(^|\/)openapi\.json$/i.test(path)) {
      const read = readOpenApi(path, text);
      openapi = read.operations;
      openapiProblem = read.problem;
    }
  }

  // The address of one route may come from several files, so they are read together.
  const next = nextApp(files);
  const apps: { routes: AppRoute[]; notes: RouteNote[] }[] = [
    expressApp(files),
    fastifyApp(files),
    nestApp(files),
    next,
  ];
  const routes = compared.filter((r) => !next.isInside(r.file));
  for (const { method, path, rawPath, file, line } of apps.flatMap((a) => a.routes)) {
    routes.push({ method, path, rawPath, file, line });
  }

  // Each goes by its own rules, so what one of them could not follow another may have read.
  const isRead = (n: RouteNote, own: (typeof apps)[number]) =>
    apps.some((a) => a !== own && a.routes.some((r) => r.file === n.file && r.line === n.line)) ||
    // A file that is a route of Next is never one of Express as well, whatever it looks like.
    (own !== next && [...next.routes, ...next.notes].some((x) => x.file === n.file));
  const notes = apps.flatMap((a) => a.notes.filter((n) => !isRead(n, a)));

  if (openapi.length === 0 && !openapiProblem) openapiProblem = "no OpenAPI description found";

  return {
    commitSha,
    files,
    routes,
    openapi,
    openapiProblem,
    workList: buildWorkList(openapi, routes),
    notes: [...notes, ...unreadFrameworks(files)],
    excluded,
    secretsFound: secrets.length,
    secrets,
  };
}

/** What the policy is called in a list of findings. It is typed on the website, so it has no file. */
export const POLICY_TEXT = "Your policy text";

/**
 * The policy is sent with every question, so it is scanned like a file. Adds what it finds to the
 * findings of the code, and returns the text with any secret taken out.
 */
async function readPolicy(
  sql: Sql,
  job: Job,
  read: ReadResult,
  notSecrets: ReadonlySet<string>,
): Promise<string> {
  const text = String((job.policies as { summary?: unknown }).summary ?? "");
  const scan = await scanText(`${POLICY_TEXT}.md`, text);
  if (scan.kind === "excluded") throw new Error(`the policy text was not sent: ${scan.reason}`);
  if (scan.kind === "clean") return scan.text;
  for (const s of scan.secrets) {
    const cleared = s.fingerprint !== null && notSecrets.has(clearedKey(POLICY_TEXT, s.fingerprint));
    read.secrets.push({ ...s, file: POLICY_TEXT, cleared });
  }
  read.secretsFound = read.secrets.length;
  // The job has its own copy, which nobody can edit. The secret must not stay in there.
  await sql`UPDATE "job" SET policies = ${sql.json({ summary: scan.text })} WHERE id = ${job.id}`;
  return scan.text;
}

/** Where the code of a job is. It is the job's own copy: the project may point elsewhere by now. */
async function sourceOf(sql: Sql, job: Job, repoPath: string): Promise<CodeSource> {
  const which = {
    // The missing tools come from the same version of the code as the ones that are there.
    ref: (job.retriedBy && job.commitSha) || job.sourceRef,
    subpath: job.sourceSubpath ?? undefined,
  };
  if (job.sourceKind === "local-git") return { kind: "local-git", repoPath, ...which };
  if (job.sourceKind === "github" && job.sourceRepo && job.sourceRepoId) {
    // It is read for the developer whose project it is, as they are known on GitHub now.
    const [owner] = await sql`
      SELECT c.github_user_id FROM "project" p JOIN "github_connection" c ON c.developer_id = p.owner_id
      WHERE p.slug = ${job.projectSlug}`;
    return {
      kind: "github",
      repository: job.sourceRepo,
      repositoryId: job.sourceRepoId,
      githubUserId: owner?.github_user_id ?? null,
      ...which,
    };
  }
  throw new Error("this analysis does not say where its code is");
}

export const DEFAULT_LIMITS: Limits = { maxSeconds: 600, maxCostUsd: 2 };

/**
 * One job, end to end.
 *
 * Without a model it stops at the work list, which is all slice 7a promised and is what
 * `pnpm test` exercises: the suite stays free and offline. With a model it goes on to draft,
 * validate and write proposals - and still publishes nothing.
 */
export async function runOneJob(
  sql: Sql,
  job: Job,
  opts: {
    repoPath: string;
    limits?: Limits;
    /** Supply one to run the discovery pass. Omitted, the job stops at the work list. */
    model?: LanguageModel;
    /** The AI service behind it. Nothing is sent unless the developer agreed to this very one. */
    provider?: ProviderName;
    /** Which model that is. Left out, the job says nothing, and is shown as not evidence. */
    drafter?: { modelId: string; grade: ChosenModel["grade"] };
    /** See ReviewArgs. For demos only. */
    askAgainIfUnusable?: boolean;
    pricePerMTok?: { input: number; output: number };
    /** Another GitHub, for tests. */
    github?: GithubPlaces;
  },
): Promise<{ ok: true; read: ReadResult; written?: WriteResult } | { ok: false; reason: string }> {
  const watch = new LimitWatch(opts.limits ?? DEFAULT_LIMITS);
  let code: Awaited<ReturnType<typeof fetchCode>> | undefined;
  try {
    await saveProgress(sql, job.id, { step: "fetching code" });
    code = await fetchCode(await sourceOf(sql, job, opts.repoPath), opts.github);
    await sql`UPDATE "job" SET commit_sha = ${code.commitSha} WHERE id = ${job.id}`;

    const stop = watch.exceeded();
    if (stop) {
      await finishJob(sql, job.id, { status: "failed", reason: stop });
      return { ok: false, reason: stop };
    }

    await saveProgress(sql, job.id, { step: "reading code", commitSha: code.commitSha });
    const cleared = await sql`
      SELECT file, fingerprint FROM "not_a_secret" WHERE project_slug = ${job.projectSlug}`;
    const notSecrets = new Set(cleared.map((c) => clearedKey(c.file, c.fingerprint)));
    const read = await readSource(code.dir, code.commitSha, notSecrets);
    // What was read is in memory now. Asking the AI can take long, and needs no copy on the disk.
    await code.dispose();
    const policy = await readPolicy(sql, job, read, notSecrets);

    await sql`
      INSERT INTO "source_index"
        (job_id, commit_sha, files, routes, openapi_operations, work_list, excluded_files,
         secrets_found, secrets, route_notes)
      VALUES (${job.id}, ${read.commitSha},
        ${sql.json(read.files.map(({ text: _text, ...rest }) => rest))},
        ${sql.json(read.routes)}, ${sql.json(read.openapi)},
        ${sql.json(read.workList.candidates)}, ${sql.json(read.excluded)}, ${read.secretsFound},
        ${sql.json(read.secrets.filter((s) => !s.cleared))}, ${sql.json(read.notes)})
      ON CONFLICT (job_id) DO UPDATE SET
        commit_sha = EXCLUDED.commit_sha, files = EXCLUDED.files, routes = EXCLUDED.routes,
        openapi_operations = EXCLUDED.openapi_operations, work_list = EXCLUDED.work_list,
        excluded_files = EXCLUDED.excluded_files, secrets_found = EXCLUDED.secrets_found,
        secrets = EXCLUDED.secrets, route_notes = EXCLUDED.route_notes`;

    await saveProgress(sql, job.id, {
      step: "work list ready",
      candidates: read.workList.candidates.length,
      ...read.workList.counts,
    });
    // Without a model, stop here: a work list is not a proposal, and nothing may reach a
    // reviewer that no agent has drafted and no validator has checked.
    if (!opts.model) return { ok: true, read };

    // The website asks too, but only the worker knows where it is really about to send the code.
    const [agreement] = await sql`
      SELECT provider, notice, source_repo_id AS "repositoryId" FROM "ai_consent" WHERE project_slug = ${job.projectSlug}
      ORDER BY id DESC LIMIT 1`;
    if (!opts.provider || !covers(agreement, opts.provider, job.sourceRepoId ?? null)) {
      const reason =
        `nobody has agreed yet that this app's code may be sent to ` +
        `${opts.provider ? AI_SERVICES[opts.provider].name : "this AI service"}, so nothing was sent; ` +
        `click Analyze on the website to read what is sent and agree`;
      await finishJob(sql, job.id, { status: "failed", reason });
      return { ok: false, reason };
    }

    // Before anything is sent. The agent refuses too (discovery-agent.ts), so that no other way
    // of running it can forget this.
    const open = read.secrets.filter((s) => !s.cleared);
    const secrets = open.length;
    if (secrets > 0) {
      const where = open.some((s) => s.file === POLICY_TEXT) ? "the code or your policy text" : "the code";
      const reason =
        secrets === 1
          ? `1 possible secret was found in ${where}, so nothing was sent to the AI`
          : `${secrets} possible secrets were found in ${where}, so nothing was sent to the AI`;
      await finishJob(sql, job.id, { status: "blocked", reason });
      return { ok: false, reason };
    }

    // Without this, "nothing was understood" would look like "there is nothing to offer".
    if (read.workList.candidates.length === 0) {
      const nothing = whyNoRoutes(read);
      await finishJob(sql, job.id, nothing);
      return { ok: false, reason: nothing.reason };
    }

    if (opts.drafter) {
      const grade = opts.drafter.grade === "evidence" ? "evidence" : "demo";
      // With two models in one analysis both are named, and one demo makes the whole of it a demo.
      await sql`
        UPDATE "job" SET
          model_id = CASE WHEN retried_by IS NULL OR model_id IS NULL OR model_id = ${opts.drafter.modelId}
            THEN ${opts.drafter.modelId} ELSE model_id || ' and ' || ${opts.drafter.modelId} END,
          model_grade = CASE WHEN retried_by IS NOT NULL AND model_grade IS DISTINCT FROM 'evidence'
            THEN 'demo' ELSE ${grade} END
        WHERE id = ${job.id}`;
    }

    // ---- the discovery pass ----------------------------------------------------------
    const outcomes: CandidateOutcome[] = [];
    /** Names already spoken for, so the next candidate is told rather than colliding. */
    const taken = new Set<string>();
    let candidates = read.workList.candidates;
    let doneBefore = 0;
    if (job.retriedBy) {
      const rows = await sql`SELECT api_method, api_path, can_retry FROM "proposal" WHERE job_id = ${job.id}`;
      const missing = new Set(rows.filter((r) => r.can_retry).map((r) => `${r.api_method} ${r.api_path}`));
      candidates = candidates.filter((c) => missing.has(`${c.method} ${c.path}`));
      doneBefore = rows.length - missing.size;
      for (const name of (await earlierDraft(sql, job.id))?.names ?? []) taken.add(name);
    }
    for (const candidate of candidates) {
      await saveProgress(sql, job.id, {
        step: "drafting",
        candidate: `${candidate.method} ${candidate.path}`,
        done: doneBefore + outcomes.length,
        of: doneBefore + candidates.length,
      });
      const reviewed = await draftAndValidate({
        model: opts.model,
        candidate,
        files: read.files,
        policy,
        watch,
        pricePerMTok: opts.pricePerMTok,
        taken,
        askAgainIfUnusable: opts.askAgainIfUnusable,
      });
      const code = routeCode(candidate, read.files);
      const draft = reviewed.ok || reviewed.rejected ? reviewed.draft : undefined;
      const inputs = inputsRead(candidate, read.files);
      outcomes.push({
        candidate,
        reviewed,
        notShown: code.ok ? code.notShown : [],
        needed: neededInputs(candidate, read.files),
        codeHash: codeHash(candidate, read.files),
        inputNotes: draft ? inputNotes(inputs, draft.inputSchema, candidate.path) : [],
        inputPlaces: inputPlaces(inputs),
      });
      if (reviewed.ok && !reviewed.draft.notACustomerAction) taken.add(reviewed.draft.toolName);
      // No break on a spent budget, deliberately. draftAndValidate returns before calling the
      // model once a limit is reached, so carrying on costs nothing - and every remaining
      // candidate gets a proposal row saying the budget ran out before it was reached.
      // Stopping the loop would leave those candidates with no row at all, and a gap nobody
      // mentions is exactly what this writer exists to prevent. Mutation testing found this:
      // deleting the break changed no test, which was the clue that it earned nothing.
    }

    await saveProgress(sql, job.id, { step: "writing proposals", drafted: outcomes.length });
    if (!(await stillRunning(sql, job.id))) {
      return { ok: false, reason: "this job was given up as lost, so its results were not written" };
    }
    const written = await writeProposals(sql, { jobId: job.id, projectSlug: job.projectSlug }, outcomes, {
      retry: !!job.retriedBy,
      all: read.workList.candidates,
    });
    if (written.left > 0) {
      // The last one's reason: a limit that was reached is still there at the end.
      const last = outcomes.findLast((o) => !o.reviewed.ok && !o.reviewed.rejected)?.reviewed;
      const why =
        last && "reason" in last && last.stoppedByLimit
          ? last.reason
          : "the AI gave no usable answer for the rest";
      const reason = `${written.total - written.left} of ${written.total} tools done. ${why[0]?.toUpperCase()}${why.slice(1)}.`;
      await finishJob(sql, job.id, { status: "incomplete", reason });
    } else {
      // Not "done": the proposals exist and a human has not looked at them yet.
      await finishJob(sql, job.id, { status: "ready_for_review" });
    }
    return { ok: true, read, written };
  } catch (err) {
    const reason = (err as Error).message;
    await finishJob(sql, job.id, { status: "failed", reason });
    return { ok: false, reason };
  } finally {
    await code?.dispose();
  }
}
