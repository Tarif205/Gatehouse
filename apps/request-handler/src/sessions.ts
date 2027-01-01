/**
 * Who is signed in, and which projects are theirs.
 *
 * The browser holds a random number in a cookie that the page's own scripts cannot read. The
 * database holds only its hash, so a copy of the database signs nobody in.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Sql } from "./db.js";
import type { SignedIn } from "./sign-in.js";

/** `username` is what records keep: a person cannot change it, or take one that is in use. */
export type Developer = { id: string; username: string; name: string };
export const SESSION_HOURS = 8;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function startSession(sql: Sql, { account, idToken }: SignedIn): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await sql.begin(async (tx) => {
    // The issuer with its own number for the account. A username alone could be given out again.
    const [developer] = await tx`
      insert into developer (id, issuer, subject, username, name)
      values (${randomUUID()}, ${account.issuer}, ${account.subject}, ${account.username}, ${account.name})
      on conflict (issuer, subject) do update set username = excluded.username, name = excluded.name
      returning id`;
    await tx`delete from developer_session where expires_at <= now()`;
    await tx`
      insert into developer_session (token_hash, developer_id, id_token, expires_at)
      values (${hash(token)}, ${developer?.id}, ${idToken}, now() + make_interval(hours => ${SESSION_HOURS}))`;
  });
  return token;
}

export async function readSession(sql: Sql, token: string | undefined): Promise<Developer | undefined> {
  if (!token) return undefined;
  const [developer] = await sql<Developer[]>`
    select d.id, d.username, d.name from developer_session s join developer d on d.id = s.developer_id
    where s.token_hash = ${hash(token)} and s.expires_at > now()`;
  return developer;
}

/** From now on the cookie is worth nothing, wherever a copy of it may be. */
export async function endSession(sql: Sql, token: string): Promise<string | undefined> {
  const [ended] =
    await sql`delete from developer_session where token_hash = ${hash(token)} returning id_token`;
  return ended?.id_token;
}

/** False for somebody else's project and for one that does not exist: nobody is told which. */
export async function owns(sql: Sql, developer: Developer, projectSlug: string): Promise<boolean> {
  const [project] = await sql`
    select 1 from project where slug = ${projectSlug} and owner_id = ${developer.id}`;
  return project !== undefined;
}

export const SESSION_COOKIE = "gatehouse_session";
/** Only for the minutes between leaving for the sign-in page and coming back. */
export const SIGN_IN_COOKIE = "gatehouse_sign_in";

export function readCookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}
/** Not readable by scripts, and not sent along when another website posts here. */
export function cookie(name: string, value: string, o: { path: string; seconds: number; secure: boolean }) {
  return `${name}=${value}; Path=${o.path}; Max-Age=${o.seconds}; HttpOnly; SameSite=Lax${o.secure ? "; Secure" : ""}`;
}
