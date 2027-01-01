/**
 * DEV-ONLY. A stand-in for GitHub: its API and its git server, on this computer, for tests.
 *
 * It is strict where GitHub is: it checks who signed, how long that lasts, and what each pass may do.
 * The app's key is made anew each time, so no key is written down anywhere.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

if (process.env.NODE_ENV === "production") throw new Error("the stand-in for GitHub is for tests only");

const run = promisify(execFile);
export type FakeRepository = {
  id: number;
  full_name: string;
  default_branch: string;
  private: boolean;
  size: number;
  /** Where its commits are. */
  dir: string;
  /** Whether the owner gave the app access. */
  allowed: boolean;
  /** Who is an admin there, and who may only see it. Their numbers. */
  admins: number[];
  readers: number[];
};
/** People with an account there. */
export const SARA = { id: 501, login: "sara-gh" };
export const OMAR = { id: 502, login: "omar-gh" };
type Pass = { repositories: number[] | null; permissions: Record<string, string>; ended: boolean };

export async function standInForGithub() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  const home = await mkdtemp(join(tmpdir(), "gatehouse-fake-github-"));
  const repositories: FakeRepository[] = [];
  const passes = new Map<string, Pass>();
  const seen: string[] = [];
  const world = {
    id: "4242",
    pem,
    clientId: "Iv1.fake",
    secret: `secret${randomUUID().replaceAll("-", "")}`,
    /** The only address people are sent back to. */
    callback: "http://127.0.0.1:5173/auth/github/callback",
    people: [{ ...SARA }, { ...OMAR }],
    /** Who is signed in at GitHub in the browser. Nobody clicks Authorize when it is undefined. */
    person: SARA as typeof SARA | undefined,
    /** The name went to this person just now, between two questions. */
    nameTakenBy: undefined as undefined | number,
    /** Started sign-ins, and the passes of people. */
    codes: new Map<string, { person: number; challenge: string }>(),
    userPasses: new Map<string, { person: number; ended: boolean }>(),
    env: {
      GITHUB_APP_ID: "4242",
      GITHUB_APP_PRIVATE_KEY: Buffer.from(pem).toString("base64"),
      GITHUB_APP_CLIENT_SECRET: "",
    },
    repositories,
    passes,
    /** Every request, as "METHOD /path". */
    seen,
    /** What the app is allowed to do, as set on GitHub. */
    permissions: { contents: "read", metadata: "read" } as Record<string, string>,
    suspended: false,
    /** Answer this many of the next API requests with this status. */
    trouble: { times: 0, status: 500, headers: {} as Record<string, string> },
    /** Give a pass for more than was asked. */
    generous: undefined as undefined | "every repository" | "another repository" | "writing",
    places: { api: "", web: "", waitMs: 1 },
    /** Commits these files, and leaves out the rest of the version before. */
    commit: async (repo: FakeRepository, files: Record<string, string>, message = "more") => {
      await run("git", ["-C", repo.dir, "rm", "-rqf", "--ignore-unmatch", "."]);
      for (const [name, text] of Object.entries(files)) {
        await mkdir(dirname(join(repo.dir, name)), { recursive: true });
        await writeFile(join(repo.dir, name), text);
      }
      await run("git", ["-C", repo.dir, "add", "-A", "-f"]);
      return await world.record(repo, message);
    },
    /** Commits what is staged. */
    record: async (repo: FakeRepository, message = "more") => {
      const who = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
      await run("git", ["-C", repo.dir, ...who, "commit", "-qm", message, "--allow-empty"]);
      return (await run("git", ["-C", repo.dir, "rev-parse", "HEAD"])).stdout.trim();
    },
    add: async (full_name: string, files: Record<string, string>, over: Partial<FakeRepository> = {}) => {
      const dir = join(home, randomUUID());
      const repo: FakeRepository = {
        id: 1000 + repositories.length,
        full_name,
        default_branch: "main",
        private: true,
        size: 10,
        dir,
        allowed: true,
        admins: [SARA.id],
        readers: [],
        ...over,
      };
      await run("git", ["init", "-q", "-b", "main", dir]);
      // As on GitHub: any commit can be asked for by its number.
      await run("git", ["-C", dir, "config", "uploadpack.allowAnySHA1InWant", "true"]);
      await run("git", ["-C", dir, "config", "core.autocrlf", "false"]);
      repositories.push(repo);
      await world.commit(repo, files, "first");
      return repo;
    },
    close: async () => {
      await new Promise((r) => server.close(r));
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };

  world.env.GITHUB_APP_CLIENT_SECRET = world.secret;
  const isApp = (bearer: string) => {
    const [head = "", body = "", mark = ""] = bearer.split(".");
    if (!verify("RSA-SHA256", Buffer.from(`${head}.${body}`), publicKey, Buffer.from(mark, "base64url")))
      return false;
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
    const { iat, exp, iss } = read(body);
    const now = Date.now() / 1000;
    return read(head).alg === "RS256" && iss === world.id && iat <= now && exp > now && exp <= now + 600;
  };
  const json = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const read = async (req: IncomingMessage) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c as Buffer);
    return Buffer.concat(parts);
  };
  const shown = ({ dir: _dir, allowed: _allowed, admins: _a, readers: _r, ...r }: FakeRepository) => r;
  const page = <T>(url: URL, all: T[]) => {
    const per = Number(url.searchParams.get("per_page") ?? 30);
    const at = (Number(url.searchParams.get("page") ?? 1) - 1) * per;
    return all.slice(at, at + per);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    seen.push(`${req.method} ${url.pathname}`);
    const [kind = "", given = ""] = (req.headers.authorization ?? "").split(" ");

    // --- the git server ---
    const git = /^\/([^/]+\/[^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(url.pathname);
    if (git) {
      const repo = repositories.find((r) => r.full_name === git[1]);
      const pass = passes.get(
        Buffer.from(given, "base64")
          .toString()
          .replace(/^x-access-token:/, ""),
      );
      if (
        kind !== "Basic" ||
        !repo ||
        !pass ||
        pass.ended ||
        pass.permissions.contents !== "read" ||
        !pass.repositories?.includes(repo.id)
      ) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
        return res.end();
      }
      const first = git[2] === "info/refs";
      const child = spawn(
        "git",
        ["upload-pack", "--stateless-rpc", ...(first ? ["--http-backend-info-refs"] : []), repo.dir],
        { env: { ...process.env, GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") } },
      );
      res.writeHead(200, {
        "content-type": `application/x-git-upload-pack-${first ? "advertisement" : "result"}`,
      });
      if (first) res.write("001e# service=git-upload-pack\n0000");
      child.stdout.pipe(res);
      child.stdin.end(first ? undefined : await read(req));
      return;
    }

    // --- the API ---
    if (world.trouble.times > 0) {
      world.trouble.times--;
      res.writeHead(world.trouble.status, world.trouble.headers);
      return res.end("{}");
    }
    const allowed = repositories.filter((r) => r.allowed);

    // --- people signing in ---
    if (url.pathname === "/login/oauth/authorize") {
      const q = url.searchParams;
      const back = new URL(world.callback);
      if (q.get("client_id") !== world.clientId || q.get("redirect_uri") !== world.callback) {
        return json(res, 404, {});
      }
      if (q.get("code_challenge_method") !== "S256") return json(res, 400, {});
      if (world.person) {
        const code = randomUUID();
        world.codes.set(code, { person: world.person.id, challenge: q.get("code_challenge") ?? "" });
        back.searchParams.set("code", code);
      } else back.searchParams.set("error", "access_denied");
      back.searchParams.set("state", q.get("state") ?? "");
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === "/login/oauth/access_token" && req.method === "POST") {
      const d = JSON.parse((await read(req)).toString());
      if (req.headers.accept !== "application/json") return res.end("error=ask_for_json");
      if (d.client_id !== world.clientId || d.client_secret !== world.secret) {
        return json(res, 200, { error: "incorrect_client_credentials" });
      }
      const started = world.codes.get(d.code);
      world.codes.delete(d.code); // works once
      const answer = createHash("sha256").update(String(d.code_verifier)).digest("base64url");
      if (!started || started.challenge !== answer || d.redirect_uri !== world.callback) {
        return json(res, 200, { error: "bad_verification_code" });
      }
      const token = `person-${randomUUID()}`;
      world.userPasses.set(token, { person: started.person, ended: false });
      return json(res, 200, { access_token: token, token_type: "bearer" });
    }
    if (url.pathname === `/applications/${world.clientId}/token`) {
      const said = Buffer.from(given, "base64").toString();
      if (kind !== "Basic" || said !== `${world.clientId}:${world.secret}`) return json(res, 401, {});
      const theirs = world.userPasses.get(JSON.parse((await read(req)).toString()).access_token);
      if (!theirs || theirs.ended) return json(res, 404, {});
      if (req.method !== "DELETE") return json(res, 200, {});
      theirs.ended = true;
      res.writeHead(204);
      return res.end();
    }
    if (kind !== "Bearer") return json(res, 401, {});
    const theirs = world.userPasses.get(given);
    if (theirs) {
      const person = world.people.find((p) => p.id === theirs.person);
      if (theirs.ended || !person) return json(res, 401, {});
      const sees = allowed.filter((r) => [...r.admins, ...r.readers].includes(person.id));
      const at = { id: 77, suspended_at: world.suspended ? "2026-01-01T00:00:00Z" : null };
      if (url.pathname === "/user") return json(res, 200, person);
      if (url.pathname === "/user/installations") {
        return json(res, 200, { installations: page(url, sees.length ? [at] : []) });
      }
      if (url.pathname === "/user/installations/77/repositories" && sees.length) {
        return json(res, 200, {
          repositories: page(url, sees).map((r) => ({
            ...shown(r),
            permissions: { admin: r.admins.includes(person.id), pull: true },
          })),
        });
      }
      return json(res, 404, {});
    }
    const pass = passes.get(given);
    if (!pass) {
      if (!isApp(given)) return json(res, 401, { message: "A JSON web token could not be decoded" });
      const installation = { id: 77, suspended_at: world.suspended ? "2026-01-01T00:00:00Z" : null };
      if (url.pathname === "/app")
        return json(res, 200, {
          name: "Fake Gatehouse",
          html_url: "https://github.com/apps/fake-gatehouse",
          client_id: world.clientId,
          permissions: world.permissions,
        });
      if (url.pathname === "/app/installations") return json(res, 200, [installation]);
      if (url.pathname === "/app/installations/77/access_tokens" && req.method === "POST") {
        const asked = JSON.parse((await read(req)).toString());
        const ids: number[] | undefined = asked.repository_ids;
        if (world.suspended) return json(res, 403, {});
        if (ids?.some((id) => !allowed.some((r) => r.id === id))) return json(res, 422, {});
        const token = `pass-${randomUUID()}`;
        const permissions =
          world.generous === "writing" ? { ...asked.permissions, contents: "write" } : asked.permissions;
        passes.set(token, {
          repositories:
            world.generous === "every repository"
              ? null
              : world.generous === "another repository"
                ? allowed.filter((r) => !ids?.includes(r.id)).map((r) => r.id)
                : (ids ?? null),
          permissions,
          ended: false,
        });
        return json(res, 201, { token, permissions: { metadata: "read", ...permissions } });
      }
      const of = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname);
      if (of)
        return allowed.some((r) => r.full_name === of[1]) ? json(res, 200, installation) : json(res, 404, {});
      return json(res, 404, {});
    }
    if (pass.ended) return json(res, 401, {});
    const mine = allowed.filter((r) => !pass.repositories || pass.repositories.includes(r.id));
    if (url.pathname === "/installation/token" && req.method === "DELETE") {
      pass.ended = true;
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === "/installation/repositories") {
      return json(res, 200, { total_count: mine.length, repositories: page(url, mine).map(shown) });
    }
    const who = /^\/user\/(\d+)$/.exec(url.pathname);
    if (who) {
      const person = world.people.find((p) => p.id === Number(who[1]));
      return json(res, person ? 200 : 404, person ?? {});
    }
    const asks = /^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (asks) {
      const at = mine.find((r) => r.full_name === asks[1]);
      const person = world.people.find((p) => p.login === asks[2]);
      if (!at || !person) return json(res, 404, {});
      const permission = at.admins.includes(person.id)
        ? "admin"
        : at.readers.includes(person.id) || !at.private
          ? "read"
          : "none";
      return json(res, 200, { permission, user: { ...person, id: world.nameTakenBy ?? person.id } });
    }
    const about = /^\/repos\/([^/]+\/[^/]+)\/(commits|contents)\/(.+)$/.exec(url.pathname);
    const repo = mine.find((r) => r.full_name === about?.[1]);
    if (!about || !repo || !pass.permissions.contents) return json(res, 404, {});
    const what = decodeURIComponent(about[3] ?? "");
    try {
      if (about[2] === "commits") {
        const { stdout } = await run("git", ["-C", repo.dir, "rev-parse", "--verify", `${what}^{commit}`]);
        return res.end(stdout.trim());
      }
      const { stdout } = await run("git", [
        "-C",
        repo.dir,
        "cat-file",
        "-t",
        `${url.searchParams.get("ref")}:${what}`,
      ]);
      return json(res, 200, stdout.trim() === "tree" ? [] : {});
    } catch {
      return json(res, about[2] === "commits" ? 422 : 404, {});
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  world.places = { api: at, web: at, waitMs: 1 };
  return world;
}
export type FakeGithub = Awaited<ReturnType<typeof standInForGithub>>;
