/** Signing in and out: /auth/sign-in, /auth/callback, /auth/me and /auth/sign-out. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Sql } from "./db.js";
import {
  cookie,
  endSession,
  readCookie,
  readSession,
  SESSION_COOKIE,
  SESSION_HOURS,
  SIGN_IN_COOKIE,
  startSession,
} from "./sessions.js";
import { type SignIn, SignInUnavailable } from "./sign-in.js";

const MINUTES_TO_SIGN_IN = 15;

/** True when it was one of these addresses, and is answered. */
export async function authRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  sql: Sql,
  signIn: SignIn,
): Promise<boolean> {
  const secure = signIn.website.startsWith("https:");
  const go = (to: string, cookies: string[] = []) => {
    res.writeHead(302, { location: to, "cache-control": "no-store", "set-cookie": cookies });
    res.end();
    return true;
  };
  const answer = (status: number, body: unknown, cookies: string[] = []) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "set-cookie": cookies,
    });
    res.end(JSON.stringify(body));
    return true;
  };
  const session = (value: string, seconds: number) =>
    cookie(SESSION_COOKIE, value, { path: "/", seconds, secure });
  const attempt = (value: string, seconds: number) =>
    cookie(SIGN_IN_COOKIE, value, { path: "/auth", seconds, secure });
  /** The person sees a sentence. What went wrong exactly is for the log here. */
  const failed = (err: unknown) => {
    console.error(`[sign-in] ${(err as Error).message}`);
    const problem = err instanceof SignInUnavailable ? "unavailable" : "failed";
    return go(`${signIn.website}/login?problem=${problem}`, [attempt("", 0)]);
  };

  if (req.method === "GET" && url.pathname === "/auth/sign-in") {
    // "localhost" and "127.0.0.1" are the same computer with separate cookies, so start at the
    // address the browser will come back to. Once only, whatever a proxy does to the host name.
    if (req.headers.host !== new URL(signIn.website).host && !url.searchParams.has("moved")) {
      return go(`${signIn.website}/auth/sign-in?moved=1`);
    }
    try {
      const { url: there, remember } = await signIn.begin();
      return go(there, [attempt(remember, MINUTES_TO_SIGN_IN * 60)]);
    } catch (err) {
      return failed(err);
    }
  }

  if (req.method === "GET" && url.pathname === "/auth/callback") {
    try {
      const done = await signIn.finish(url.pathname + url.search, readCookie(req, SIGN_IN_COOKIE) ?? "");
      const old = readCookie(req, SESSION_COOKIE);
      if (old) await endSession(sql, old);
      const token = await startSession(sql, done);
      return go(`${signIn.website}/login`, [session(token, SESSION_HOURS * 3600), attempt("", 0)]);
    } catch (err) {
      return failed(err);
    }
  }

  if (req.method === "GET" && url.pathname === "/auth/me") {
    const me = await readSession(sql, readCookie(req, SESSION_COOKIE));
    return me
      ? answer(200, { username: me.username, name: me.name })
      : answer(401, { error: "Sign in first." });
  }

  if (req.method === "POST" && url.pathname === "/auth/sign-out") {
    const token = readCookie(req, SESSION_COOKIE);
    const idToken = token && (await endSession(sql, token));
    // Without this step the sign-in page would let the same person straight in again.
    const next = idToken ? await signIn.signOutUrl(idToken).catch(() => undefined) : undefined;
    return answer(200, { next: next ?? "/login" }, [session("", 0)]);
  }
  return false;
}
