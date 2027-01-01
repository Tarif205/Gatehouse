/**
 * "Connect GitHub": a developer shows which GitHub account is theirs.
 *
 *   /auth/github/connect    leaves for GitHub. Also the address GitHub goes to after an installation
 *   /auth/github/callback   comes back, with an answer that only this browser can use
 *   /auth/github/forget     takes the connection away
 *
 * The number of an installation that GitHub puts into the address is never looked at: anybody can
 * write one there. What counts is what GitHub says about the account that signed in.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Repository } from "@packages/github";
import type { Sql } from "./db.js";
import type { FindGithub } from "./github-source.js";
import { cookie, type Developer, owns, readCookie } from "./sessions.js";

export const GITHUB_COOKIE = "gatehouse_github";
/** Long enough to choose repositories at GitHub in between. */
const MINUTES = 60;

export type GithubConnection = { userId: string; login: string; repositories: Repository[] };
export async function readConnection(sql: Sql, developerId: string): Promise<GithubConnection | undefined> {
  const [row] = await sql<GithubConnection[]>`
    select github_user_id as "userId", login, repositories from github_connection
    where developer_id = ${developerId}`;
  return row;
}

const random = () => randomBytes(32).toString("base64url");

/** True when it was one of these addresses, and is answered. */
export async function githubRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  o: { sql: Sql; me: Developer | undefined; website: string; find: FindGithub },
): Promise<boolean> {
  const { sql, me, website } = o;
  const remember = (value: string, minutes = MINUTES) =>
    cookie(GITHUB_COOKIE, value, {
      path: "/auth/github",
      seconds: minutes * 60,
      secure: website.startsWith("https:"),
    });
  const go = (to: string, kept: string) => {
    res.writeHead(302, { location: to, "cache-control": "no-store", "set-cookie": kept });
    res.end();
    return true;
  };
  /** To the settings of the project it was for, with a word about what went wrong. */
  const back = (slug: string, problem = "") => {
    const to = new URL("/settings", website);
    if (slug) to.searchParams.set("project", slug);
    if (problem) to.searchParams.set("github", problem);
    return go(to.href, remember("", 0));
  };
  const redirect = `${website}/auth/github/callback`;
  const [state = "", verifier = "", developer = "", kept = ""] = (readCookie(req, GITHUB_COOKIE) ?? "").split(
    ".",
  );

  if (req.method === "GET" && url.pathname === "/auth/github/connect") {
    if (!me) return go(`${website}/login`, remember("", 0));
    // After an installation GitHub does not say which project it was for. The cookie still knows.
    const wanted = url.searchParams.get("project") ?? kept;
    const slug = wanted && (await owns(sql, me, wanted)) ? wanted : "";
    try {
      const github = o.find();
      if (!github) return back(slug);
      const before = url.searchParams.has("switch") ? undefined : await readConnection(sql, me.id);
      const next = { state: random(), verifier: random() };
      const challenge = createHash("sha256").update(next.verifier).digest("base64url");
      const there = await github.signInUrl({ redirect, state: next.state, challenge, login: before?.login });
      return go(there, remember([next.state, next.verifier, me.id, slug].join(".")));
    } catch (err) {
      console.error(`[github] ${(err as Error).message}`);
      return back(slug, "failed");
    }
  }

  if (req.method === "GET" && url.pathname === "/auth/github/callback") {
    if (!me) return go(`${website}/login`, remember("", 0));
    // Started in this browser, by this developer. Otherwise a link could connect another's account.
    if (!state || url.searchParams.get("state") !== state || developer !== me.id) {
      return back("", "failed");
    }
    const code = url.searchParams.get("code");
    if (!code) return back(kept, "refused");
    try {
      const user = await o.find()?.whoCameBack({ code, verifier, redirect });
      if (!user) return back(kept, "failed");
      await sql`
        insert into github_connection (developer_id, github_user_id, login, repositories)
        values (${me.id}, ${user.id}, ${user.login}, ${sql.json(user.repositories)})
        on conflict (developer_id) do update set github_user_id = excluded.github_user_id,
          login = excluded.login, repositories = excluded.repositories, connected_at = now()`;
      // The project stays known, for when they go on to choose repositories at GitHub.
      const to = new URL("/settings", website);
      if (kept) to.searchParams.set("project", kept);
      return go(to.href, remember(["", "", me.id, kept].join(".")));
    } catch (err) {
      console.error(`[github] ${(err as Error).message}`);
      return back(kept, "failed");
    }
  }

  if (req.method === "POST" && url.pathname === "/auth/github/forget" && me) {
    await sql`delete from github_connection where developer_id = ${me.id}`;
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  return false;
}
