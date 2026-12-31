/**
 * Reading one repository through the owner's own GitHub App.
 *
 * It is a package of its own because two programs need it: the request handler, to let a developer
 * choose a repository, and the analysis worker, to read it. The tool runtime, which customers reach,
 * must never import it (an architecture test holds us to that).
 *
 * What keeps the access small:
 *   - every pass is asked for ONE repository and for reading its code, and is checked to be that
 *   - a pass that only lists repositories cannot read code
 *   - a pass is handed back when the work is done. GitHub ends it after an hour in any case
 *   - the app's key and the passes are in no message, no record and no command line
 */
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** Something a developer has to know or do. The message is meant for them. */
export class GithubProblem extends Error {}

export type GithubApp = { id: string; key: KeyObject };
export type Repository = { id: string; fullName: string; defaultBranch: string; private: boolean };

/** The app from `.env`. Undefined when none is set up; a half or broken setting says so. */
export function appFromEnv(env: NodeJS.ProcessEnv = process.env): GithubApp | undefined {
  const id = env.GITHUB_APP_ID?.trim();
  const key = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!id && !key) return undefined;
  if (!id || !key) {
    throw new GithubProblem(
      `${id ? "GITHUB_APP_PRIVATE_KEY" : "GITHUB_APP_ID"} is empty in .env. The README says how to set up the GitHub App.`,
    );
  }
  return makeApp(id, key);
}

/** The key as GitHub's .pem file has it, or that file in base64, which fits on one line of `.env`. */
export function makeApp(id: string, key: string): GithubApp {
  try {
    const pem = key.includes("-----BEGIN") ? key : Buffer.from(key, "base64").toString("utf8");
    const read = createPrivateKey(pem);
    if (read.asymmetricKeyType !== "rsa") throw new Error("not an RSA key");
    return { id, key: read };
  } catch {
    // Not the reason: it could quote the key.
    throw new GithubProblem("The GitHub App's private key cannot be read. Save it again as the README says.");
  }
}

type Json = Record<string, unknown>;
type Call = { method?: string; body?: Json; accept?: string };
type Answer = { status: number; body: unknown };
/** The outside world, replaced in tests. */
export type GithubPlaces = { api?: string; web?: string; waitMs?: number };

const NO_ACCESS = (repository: string) =>
  new GithubProblem(
    `GitHub does not let Gatehouse read ${repository}. Give the GitHub App access to it on GitHub, or connect another repository.`,
  );
const only = (permissions: unknown, wanted: string) => {
  const p = (permissions ?? {}) as Json;
  return p[wanted] === "read" && Object.values(p).every((v) => v === "read");
};
const asRepository = (r: Json): Repository => ({
  id: String(r.id),
  fullName: String(r.full_name),
  defaultBranch: String(r.default_branch),
  private: r.private === true,
});

export type OpenRepository = Repository & {
  /** As GitHub gives it, in kilobytes, with its whole history. */
  sizeKb: number;
  /** Where git reads it from. */
  url: string;
  /** For this repository only, to read only. Never write it down. */
  pass: string;
  /** The full commit a branch, a tag or a commit means now. */
  commit: (ref: string) => Promise<string>;
  hasFolder: (commit: string, folder: string) => Promise<boolean>;
  /** Hands the pass back. */
  close: () => Promise<void>;
};
export type Github = ReturnType<typeof connectGithub>;

export function connectGithub(app: GithubApp, places: GithubPlaces = {}) {
  const { api = "https://api.github.com", web = "https://github.com", waitMs = 1000 } = places;

  const ourselves = () => {
    const part = (v: Json) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    // A minute back, in case this computer's clock is ahead. GitHub allows ten minutes at most.
    const text = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 480, iss: app.id })}`;
    return `${text}.${sign("RSA-SHA256", Buffer.from(text), app.key).toString("base64url")}`;
  };

  async function call(
    pass: string,
    path: string,
    { method = "GET", body, accept }: Call = {},
  ): Promise<Answer> {
    for (let tried = 1; ; tried++) {
      let res: Response | undefined;
      let text = "";
      try {
        res = await fetch(api + path, {
          method,
          signal: AbortSignal.timeout(15_000),
          headers: {
            authorization: `Bearer ${pass}`,
            accept: accept ?? "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": "gatehouse",
          },
          body: body && JSON.stringify(body),
        });
        text = await res.text();
      } catch {
        res = undefined; // no answer, or half of one
      }
      if (!res || res.status >= 500) {
        if (tried >= 3) throw new GithubProblem("GitHub cannot be reached right now. Try again later.");
        await sleep(waitMs * tried);
        continue;
      }
      if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
        throw new GithubProblem("GitHub has had too many questions from this app. Try again in an hour.");
      }
      if (res.status === 401) {
        throw new GithubProblem(
          "GitHub does not accept the GitHub App's number and key. Check GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY in .env.",
        );
      }
      if (accept) return { status: res.status, body: text };
      let read: unknown;
      try {
        read = JSON.parse(text);
      } catch {
        // nothing in it
      }
      return { status: res.status, body: read };
    }
  }

  async function passFor(installation: unknown, permissions: Json, repositoryId?: string) {
    const { status, body } = await call(ourselves(), `/app/installations/${installation}/access_tokens`, {
      method: "POST",
      body: { permissions, ...(repositoryId && { repository_ids: [Number(repositoryId)] }) },
    });
    const given = body as Json;
    if (status !== 201 || typeof given?.token !== "string") return undefined;
    const pass = given.token;
    const close = async () => {
      await call(pass, "/installation/token", { method: "DELETE" }).catch(() => {}); // it ends by itself too
    };
    return { pass, close, permissions: given.permissions };
  }

  /** The repositories this pass can see. */
  async function visible(pass: string): Promise<Json[]> {
    const all: Json[] = [];
    for (let page = 1; page <= 10; page++) {
      const { body } = await call(pass, `/installation/repositories?per_page=100&page=${page}`);
      const some = (body as { repositories?: Json[] })?.repositories ?? [];
      all.push(...some);
      if (some.length < 100) break;
    }
    return all;
  }

  /** What the app is called, where to give it access, and whether it may only read. */
  async function about(): Promise<{ name: string; accessUrl: string }> {
    const { status, body } = await call(ourselves(), "/app");
    const a = body as Json;
    if (status !== 200) throw new GithubProblem("GitHub does not know this GitHub App.");
    if (!only(a.permissions, "contents")) {
      throw new GithubProblem(
        'This GitHub App may not do exactly what is needed. In its settings on GitHub, set "Contents" to "Read-only" and leave everything else at "No access" (GitHub sets "Metadata" to "Read-only" by itself).',
      );
    }
    return { name: String(a.name), accessUrl: `${a.html_url}/installations/new` };
  }

  /** Every repository the owner gave the app access to. The passes used here cannot read code. */
  async function repositories(): Promise<Repository[]> {
    const { body } = await call(ourselves(), "/app/installations?per_page=100");
    const found: Repository[] = [];
    for (const i of Array.isArray(body) ? (body as Json[]) : []) {
      if (i.suspended_at) continue;
      const given = await passFor(i.id, { metadata: "read" });
      if (!given) continue;
      try {
        found.push(...(await visible(given.pass)).map(asRepository));
      } finally {
        await given.close();
      }
    }
    return found.sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  /**
   * Opens one repository to read it. It is known by its number: a name can be given to another
   * repository later, and that one was never agreed to.
   */
  async function open(id: string, fullName: string): Promise<OpenRepository> {
    const at = await call(ourselves(), `/repos/${fullName}/installation`);
    const installation = at.body as Json;
    if (at.status !== 200) throw NO_ACCESS(fullName);
    const given = await passFor(installation.id, { contents: "read" }, id);
    if (!given) throw NO_ACCESS(fullName);
    try {
      const seen = await visible(given.pass);
      const [repo] = seen;
      if (!repo || seen.length !== 1 || String(repo.id) !== id || !only(given.permissions, "contents")) {
        throw new GithubProblem(
          "GitHub gave a pass for more than reading this one repository, so it was not used.",
        );
      }
      const name = String(repo.full_name); // the name it has now
      return {
        ...asRepository(repo),
        sizeKb: Number(repo.size) || 0,
        url: `${web}/${name}.git`,
        pass: given.pass,
        close: given.close,
        commit: async (ref) => {
          const { status, body } = await call(
            given.pass,
            `/repos/${name}/commits/${encodeURIComponent(ref)}`,
            {
              accept: "application/vnd.github.sha",
            },
          );
          if (status !== 200 || typeof body !== "string" || !/^[0-9a-f]{40}$/.test(body)) {
            throw new GithubProblem(`${name} has no branch or tag called "${ref}".`);
          }
          return body;
        },
        hasFolder: async (commit, folder) => {
          const path = folder.split("/").map(encodeURIComponent).join("/");
          const { body } = await call(given.pass, `/repos/${name}/contents/${path}?ref=${commit}`);
          return Array.isArray(body);
        },
      };
    } catch (err) {
      await given.close();
      throw err;
    }
  }

  return { about, repositories, open };
}
