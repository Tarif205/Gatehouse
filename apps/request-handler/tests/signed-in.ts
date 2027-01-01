/**
 * For tests of something else than signing in: a `fetch` that a signed-in developer would send.
 *
 * It signs in straight in the database, gives a project without an owner to that developer, and
 * signs in under the name in the body. What is then sent carries another name, so every test that
 * looks at a record also shows that a typed name counts for nothing. The product itself does none of
 * this, and sign-in.test.ts, which checks the real rules, uses none of it.
 */
import { randomUUID } from "node:crypto";
import { makeSql, type Sql } from "../src/db.js";
import { SESSION_COOKIE, startSession } from "../src/sessions.js";
import type { SignIn } from "../src/sign-in.js";

const NAMES = ["by", "changedBy", "requestedBy", "keptBy", "decidedBy", "publishedBy", "preparedBy"];
const no = () => Promise.reject(new Error("not in this test"));
/** For an API whose tests never go through the sign-in page. */
export const noSignIn: SignIn = { website: "http://127.0.0.1:5173", begin: no, finish: no, signOutUrl: no };

/** Signs somebody in, and gives the cookie their browser would send. */
export async function signedInAs(sql: Sql, username: string, issuer = "http://tests"): Promise<string> {
  const account = { issuer, subject: username, username, name: username };
  return `${SESSION_COOKIE}=${await startSession(sql, { account, idToken: "none" })}`;
}

const SUBJECT = `tester-${randomUUID()}`;
let sql: Sql | undefined;
let cookie: string | undefined;

export const signedInFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (!/^\/(projects|demo)\b/.test(url.pathname)) return await fetch(input, init);
  sql ??= makeSql();
  cookie ??= await signedInAs(sql, SUBJECT);
  let sent: Record<string, unknown> = {};
  try {
    sent = JSON.parse(String(init?.body ?? "{}"));
  } catch {}
  const field = NAMES.find((n) => typeof sent[n] === "string");
  const typed = field && sent[field];
  const body = field ? JSON.stringify({ ...sent, [field]: "a name somebody typed" }) : init?.body;
  await sql`update developer set username = ${typed ? String(typed) : "sara"} where subject = ${SUBJECT}`;
  const app = sent.app ?? url.searchParams.get("app") ?? url.pathname.split("/")[2] ?? "";
  await sql`
    update project set owner_id = (select id from developer where subject = ${SUBJECT})
    where slug = ${String(app)} and owner_id is null`;
  return await fetch(input, { ...init, body, headers: { ...(init?.headers as object), cookie } });
};
