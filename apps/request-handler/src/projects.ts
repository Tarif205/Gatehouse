/**
 * Creating a project on the website, and changing what was entered.
 *
 * The app's key and every customer's pass are sent to the app's address, so where that may be is
 * checked here. The key itself is never asked for: the project keeps the NAME of a setting in
 * `.env`, and that name is made here, so nobody can point a project at another setting.
 */
import { z } from "zod";
import type { Sql } from "./db.js";

const ON_THIS_COMPUTER = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The address as it will be used, or the reason it cannot be. */
export function appAddress(typed: string): { ok: true; origin: string } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  let url: URL;
  try {
    url = new URL(typed.trim());
  } catch {
    return no("The app address must be a full one, such as https://api.example.com.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return no("The app address must start with https:// (or http:// for an app on this computer).");
  }
  if (url.username || url.password) return no("Leave the user name and password out of the app address.");
  // A tool's own address replaces everything after the host, so a path here would silently be lost.
  if (url.pathname !== "/" || url.search || url.hash) {
    return no(`Give only the start of the app address: ${url.origin}`);
  }
  if (url.protocol === "http:" && !ON_THIS_COMPUTER.has(url.hostname)) {
    return no(
      "The app address must start with https://, because your app's key and your customers' passes are sent there. Only an app on this computer may use http://.",
    );
  }
  return { ok: true, origin: url.origin };
}

const isContact = (v: string) =>
  /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v) || /^https:\/\/[^\s<>"]+$/.test(v);
const oneLine = (what: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `Enter ${what}.`)
    .max(max, `Keep ${what} under ${max} characters.`)
    .regex(/^\P{Cc}*$/u, `Write ${what} on one line.`);

export const settingsSchema = z.strictObject({
  name: oneLine("the app name", 80),
  address: z.string().transform((v, ctx) => {
    const read = appAddress(v);
    if (read.ok) return read.origin;
    ctx.addIssue({ code: "custom", message: read.reason });
    return z.NEVER;
  }),
  contact: oneLine("the owner contact", 200).refine(isContact, {
    message: "The owner contact must be an email address or a link that starts with https://.",
  }),
  policy: z
    .string()
    .trim()
    .min(1, "Say in a sentence or two what customers may do.")
    .max(2000, "Keep the policy under 2000 characters."),
  by: oneLine("your name", 100),
});
export const newProjectSchema = settingsSchema.extend({
  slug: z
    .string()
    .trim()
    .regex(
      /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/,
      "The short name may have small letters, numbers and hyphens, up to 40, and not start or end with a hyphen.",
    )
    // The runtime answers this address itself, so such a project could never be reached.
    .refine((v) => v !== "health", {
      message: "That short name is used by Gatehouse itself. Choose another.",
    }),
});

/** Every reason at once, each a full sentence. */
export const reasons = (error: z.ZodError) =>
  [...new Set(error.issues.map((i) => (i.code === "unrecognized_keys" ? "Unknown field." : i.message)))].join(
    " ",
  );

export type ProjectInList = { slug: string; name: string; live: number | null };
export async function listProjects(sql: Sql): Promise<ProjectInList[]> {
  return await sql<ProjectInList[]>`
    select p.slug, p.name,
      (select max(number) from version v where v.project_slug = p.slug and v.status = 'live') as live
    from project p order by lower(p.name), p.slug`;
}

export async function createProject(
  sql: Sql,
  d: z.infer<typeof newProjectSchema>,
): Promise<{ ok: true; slug: string } | { ok: false; reason: string }> {
  const keyName = `APP_KEY_${d.slug.toUpperCase().replaceAll("-", "_")}`;
  return await sql.begin(async (tx) => {
    // Two projects with one key would send the first app's key to the second one's address.
    const [row] = await tx`
      insert into project (slug, name, api_base_url, app_key_secret_name, owner_contact, source_policy)
      select ${d.slug}, ${d.name}, ${d.address}, ${keyName}, ${d.contact}, ${d.policy}
      where not exists (select 1 from project where app_key_secret_name = ${keyName})
      on conflict (slug) do nothing returning slug`;
    if (!row) {
      return { ok: false as const, reason: `Another project already uses the short name "${d.slug}".` };
    }
    await tx`
      insert into project_change (project_slug, changed_by, changes)
      values (${d.slug}, ${d.by}, ${tx.json({ created: true, name: d.name, address: d.address, contact: d.contact })})`;
    return { ok: true as const, slug: d.slug };
  });
}

export type CodeSource = {
  /** The branch or tag. */
  ref: string;
  subpath: string | null;
  /** On GitHub, as owner/name, with GitHub's number for it. Null for code on this computer. */
  repository: string | null;
  repositoryId: string | null;
};
export const sourceOf = (p: Record<string, unknown> | undefined): CodeSource | null =>
  p?.source_ref
    ? {
        ref: p.source_ref as string,
        subpath: p.source_subpath as string | null,
        repository: p.source_repo as string | null,
        repositoryId: p.source_repo_id as string | null,
      }
    : null;

export type ProjectSettings = {
  slug: string;
  name: string;
  address: string;
  contact: string | null;
  policy: string | null;
  /** The name of the setting in `.env` that holds the app's key. Never the key. */
  keyName: string;
  /** The code an analysis reads. Null when none is connected. */
  source: CodeSource | null;
  changed: { by: string; at: string } | null;
};
export async function readSettings(sql: Sql, slug: string): Promise<ProjectSettings | undefined> {
  const [p] = await sql`select * from project where slug = ${slug}`;
  if (!p) return undefined;
  const [last] = await sql`
    select changed_by, created_at from project_change where project_slug = ${slug} order by id desc limit 1`;
  return {
    slug: p.slug,
    name: p.name,
    address: p.api_base_url,
    contact: p.owner_contact,
    policy: p.source_policy,
    keyName: p.app_key_secret_name,
    source: sourceOf(p),
    changed: last ? { by: last.changed_by, at: last.created_at.toISOString() } : null,
  };
}

export async function changeSettings(
  sql: Sql,
  slug: string,
  d: z.infer<typeof settingsSchema>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    const [was] = await tx`
      select name, api_base_url, owner_contact, source_policy from project where slug = ${slug} for update`;
    if (!was) return { ok: false as const, reason: "no such app" };
    const changes: Record<string, unknown> = {};
    if (was.name !== d.name) changes.name = { from: was.name, to: d.name };
    if (was.api_base_url !== d.address) changes.address = { from: was.api_base_url, to: d.address };
    if (was.owner_contact !== d.contact) changes.contact = { from: was.owner_contact, to: d.contact };
    // Not its text: a secret typed there by mistake must be gone once it is taken out.
    if (was.source_policy !== d.policy) changes.policy = "changed";
    if (Object.keys(changes).length === 0) return { ok: true as const };
    await tx`
      update project set name = ${d.name}, api_base_url = ${d.address}, owner_contact = ${d.contact},
        source_policy = ${d.policy} where slug = ${slug}`;
    await tx`
      insert into project_change (project_slug, changed_by, changes)
      values (${slug}, ${d.by}, ${tx.json(changes as never)})`;
    return { ok: true as const };
  });
}
