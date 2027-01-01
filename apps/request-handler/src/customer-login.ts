/**
 * Where an app's customers sign in, and which assistants they have connected.
 *
 * The login decides who somebody is, so its address is checked when it is entered, and a change ends
 * every connection: the same ID can be another person at another login.
 */
import { type CustomerLogin, isSafeAddress } from "@packages/shared";
import { z } from "zod";
import type { Sql } from "./db.js";

/** Fields that can change, or go to somebody else later. That person would get the other's data. */
const NOT_AN_ID = new Set(
  "email name given_name family_name middle_name nickname preferred_username phone_number".split(" "),
);
export const customerLoginChangeSchema = z.strictObject({
  issuer: z.string({ error: "Enter the login address." }).transform((v, ctx) => {
    const no = (message: string) => {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    };
    const url = URL.parse(v.trim());
    if (!url) return no("The login address must be a full one, such as https://login.example.com.");
    if (!isSafeAddress(url)) {
      return no(
        "The login address must start with https://, because it decides who your customers are. Only a login on this computer may use http://.",
      );
    }
    if (url.username || url.password || url.search || url.hash) {
      return no("Give the login address without a user name, a question mark or a #.");
    }
    return v.trim().replace(/\/\.well-known\/openid-configuration$/, "");
  }),
  clientId: z
    .string({ error: "Enter the client ID." })
    .trim()
    .regex(/^[\x21-\x7e]{1,200}$/, "Enter the client ID, without spaces."),
  idField: z
    .string({ error: "Enter the field with the customer's ID." })
    .trim()
    .regex(/^[\w.:/-]{1,100}$/, "Enter the name of the field with the customer's ID, such as sub.")
    .refine((v) => !NOT_AN_ID.has(v), {
      message:
        "That field can change, or belong to somebody else later. Use one that never does, such as sub.",
    }),
  by: z.string().min(1),
});

/** Asks the login what it calls itself. Everything after this compares with exactly that name. */
async function nameOf(issuer: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const said = (await res.json()) as { issuer?: unknown; authorization_endpoint?: unknown };
    const same = (v: unknown) => typeof v === "string" && v.replace(/\/$/, "") === issuer.replace(/\/$/, "");
    return res.ok && same(said.issuer) && typeof said.authorization_endpoint === "string"
      ? (said.issuer as string)
      : undefined;
  } catch {
    return undefined;
  }
}

type Result = { ok: true } | { ok: false; reason: string };
export async function changeCustomerLogin(
  sql: Sql,
  slug: string,
  d: z.infer<typeof customerLoginChangeSchema>,
): Promise<Result> {
  const issuer = await nameOf(d.issuer);
  if (!issuer) {
    return {
      ok: false,
      reason: `No login with OpenID Connect answers at ${d.issuer}. Check the address, and that the login runs.`,
    };
  }
  const to: CustomerLogin = { issuer, clientId: d.clientId, idField: d.idField };
  return await sql.begin(async (tx) => {
    const [was] = await tx`
      select customer_login, customer_login = ${tx.json(to)} as same from project where slug = ${slug} for update`;
    if (!was) return { ok: false as const, reason: "no such app" };
    if (was.same) return { ok: true as const };
    await tx`update project set customer_login = ${tx.json(to)} where slug = ${slug}`;
    await end(tx as unknown as Sql, slug, null, `${d.by}, by changing the login`);
    const change = { customerLogin: { from: was.customer_login, to } };
    await tx`
      insert into project_change (project_slug, changed_by, changes)
      values (${slug}, ${d.by}, ${tx.json(change as never)})`;
    return { ok: true as const };
  });
}

/** One connection, or all of an app. What its assistant holds is deleted too. */
async function end(sql: Sql, slug: string, id: string | null, by: string): Promise<number> {
  const ended = await sql`
    update assistant_connection set ended_at = now(), ended_by = ${by}
    where project_slug = ${slug} and ended_at is null and (${id}::text is null or id = ${id}) returning id`;
  await sql`delete from sign_in_store where grant_id in ${sql(["", ...ended.map((e) => e.id as string)])}`;
  return ended.length;
}
export async function endConnection(sql: Sql, slug: string, id: string, by: string): Promise<Result> {
  const count = await sql.begin((tx) => end(tx as unknown as Sql, slug, id, by));
  return count > 0 ? { ok: true } : { ok: false, reason: "That connection has ended already." };
}

export type Connection = {
  id: string;
  customerId: string;
  assistant: string;
  vouchedBy: string | null;
  since: string;
  lastUsed: string;
};
/** The ones that work now, the newest first. */
export async function listConnections(sql: Sql, slug: string): Promise<Connection[]> {
  const rows = await sql`
    select id, customer_id, client_name, vouched_by, created_at, last_used_at from assistant_connection
    where project_slug = ${slug} and ended_at is null and expires_at > now()
    order by created_at desc limit 500`;
  return rows.map((r) => ({
    id: r.id,
    customerId: r.customer_id,
    assistant: r.client_name,
    vouchedBy: r.vouched_by,
    since: r.created_at.toISOString(),
    lastUsed: r.last_used_at.toISOString(),
  }));
}
