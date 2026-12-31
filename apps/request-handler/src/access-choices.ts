/**
 * Who may use a tool, as the developer chooses it: nobody yet, named customers, groups, or everyone
 * who is signed in. And who may never use it, which always wins.
 *
 * Where it is kept, so that every reader agrees:
 *   - `access_setting` has one row for a named customer: allowed, or denied
 *   - `access_rule` has a row only for "groups" and "everyone". Without one, only named customers
 *     count, and without those it is nobody. That is what a new tool has.
 *   - groups belong to the project, not to a version, and the runtime reads them on every call. They
 *     are never taken from the pass, which can be older than a removal.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { riskOf } from "@packages/shared";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import type { Sql } from "./db.js";

type Tx = TransactionSql<{ utc: Date }>;
type Refusal = { ok: false; reason: string };

/** The same text as the `sub` of a pass, so nothing about it is changed except the spaces around it. */
const customerId = z
  .string()
  .trim()
  .min(1, "Enter a customer ID.")
  .max(200, "Keep a customer ID under 200 characters.")
  .regex(/^\P{Cc}*$/u, "Write a customer ID on one line.");
const customers = z
  .array(customerId)
  .max(2000, "Name at most 2000 customers. Use a group for more.")
  .transform((ids) => [...new Set(ids)].sort());
const by = z.string({ error: "Enter your name." }).trim().min(1, "Enter your name.").max(100);

const stateSchema = z.strictObject({
  choice: z.enum(["nobody", "named", "groups", "everyone"], { error: "Choose who may use it." }),
  customers,
  groups: z.array(z.string()).transform((ids) => [...new Set(ids)].sort()),
  denied: customers,
});
/** What was on the screen. It is only compared, so an older ID that would not be accepted now still fits. */
const seen = z.array(z.string()).transform((ids) => [...new Set(ids)].sort());
export type AccessState = z.infer<typeof stateSchema>;

export const chooseSchema = z.strictObject({
  toolName: z.string().min(1),
  to: stateSchema.superRefine((s, ctx) => {
    const no = (message: string) => ctx.addIssue({ code: "custom", message });
    if (s.choice === "named" && s.customers.length === 0) no("Name at least one customer.");
    if (s.choice === "groups" && s.groups.length === 0) no("Choose at least one group, plan or role.");
    if (s.choice !== "named" && s.customers.length > 0) no("Named customers only go with that choice.");
    if (s.choice !== "groups" && s.groups.length > 0) no("Groups only go with that choice.");
    const both = s.customers.filter((c) => s.denied.includes(c));
    if (both.length > 0) no(`${both.join(", ")} cannot be both allowed and denied.`);
  }),
  /** What was on the screen. If it is different by now, somebody's change would be lost. */
  was: stateSchema.extend({ customers: seen, denied: seen }),
  by,
  reason: z.string().trim().max(500).optional(),
});

export type Group = { id: string; kind: "group" | "plan" | "role"; name: string; members: string[] };
export type ToolAccess = AccessState & { toolName: string; effect: string; risk: ReturnType<typeof riskOf> };
export type AccessChoices = {
  version: { id: string; number: number } | null;
  tools: ToolAccess[];
  groups: Group[];
};

/**
 * Held by everything that changes access or which version is live. Without it, access removed while
 * a version is being published could come back with the copy that was already made.
 */
export const lockAccess = (tx: Tx, projectSlug: string) =>
  tx`select pg_advisory_xact_lock(hashtextextended(${`access:${projectSlug}`}, 0))`;

async function readGroups(sql: Sql | Tx, projectSlug: string): Promise<Group[]> {
  const rows = await sql`
    select g.id, g.kind, g.name,
      coalesce(array_agg(m.customer_id) filter (where m.customer_id is not null), '{}') as members
    from access_group g left join access_group_member m on m.group_id = g.id
    where g.project_slug = ${projectSlug} group by g.id order by g.kind, g.name`;
  return rows.map((g) => ({ id: g.id, kind: g.kind, name: g.name, members: g.members.sort() }));
}

/** Every approved tool of a version and who may use it. The live version when none is named. */
export async function readChoices(
  sql: Sql | Tx,
  projectSlug: string,
  versionId?: string,
): Promise<AccessChoices> {
  const [version] = await sql`
    select id, number from version where project_slug = ${projectSlug}
      and ${versionId === undefined ? sql`status = 'live'` : sql`id = ${versionId}`}`;
  const groups = await readGroups(sql, projectSlug);
  if (!version) return { version: null, tools: [], groups };
  const tools = await sql`
    select r.tool_name, r.effect, r.api_method, r.api_path, r.safe_to_repeat, a.choice, a.group_ids
    from capability_record r
      left join access_rule a on a.version_id = r.version_id and a.tool_name = r.tool_name
    where r.version_id = ${version.id} and r.status = 'approved' order by r.tool_name`;
  const settings = await sql`
    select customer_id, tool_name, allowed from access_setting where version_id = ${version.id}`;
  return {
    version: { id: version.id, number: version.number },
    groups,
    tools: tools.map((t) => {
      const ids = (allowed: boolean): string[] =>
        settings.flatMap((s) =>
          s.tool_name === t.tool_name && s.allowed === allowed ? [s.customer_id] : [],
        );
      const named = t.choice ? [] : ids(true).sort(); // beside a rule they do not count
      return {
        toolName: t.tool_name,
        effect: t.effect,
        risk: riskOf({
          method: t.api_method,
          path: t.api_path,
          toolName: t.tool_name,
          safeToRepeat: t.safe_to_repeat,
        }),
        choice: t.choice ?? (named.length > 0 ? "named" : "nobody"),
        customers: named,
        groups: t.choice === "groups" ? [...t.group_ids].sort() : [],
        denied: ids(false).sort(),
      };
    }),
  };
}

const stateOf = ({ choice, customers, groups, denied }: AccessState): AccessState => ({
  choice,
  customers,
  groups,
  denied,
});
export const label = (g: Pick<Group, "kind" | "name">) =>
  `${g.kind[0]?.toUpperCase()}${g.kind.slice(1)}: ${g.name}`;
/** As it is kept in the history: names, because a group can be renamed or deleted later. */
const inWords = (s: AccessState, groups: Group[]) => ({
  ...s,
  groups: s.groups.map((id) => {
    const g = groups.find((x) => x.id === id);
    return g ? label(g) : "a deleted group";
  }),
});

/** Sets who may use one live tool. It counts from the customer's next call. */
export async function chooseAccess(
  sql: Sql,
  projectSlug: string,
  c: z.infer<typeof chooseSchema>,
): Promise<{ ok: true; changed: boolean } | Refusal> {
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug);
    const { version, tools, groups } = await readChoices(tx, projectSlug);
    if (!version) return { ok: false as const, reason: "that app has no live version" };
    const now = tools.find((t) => t.toolName === c.toolName);
    if (!now) return { ok: false as const, reason: "the live version has no such tool" };
    const before = stateOf(now);
    if (!isDeepStrictEqual(before, stateOf(c.was))) {
      return {
        ok: false as const,
        reason: "somebody changed this since you opened it. Look at it again before you save",
      };
    }
    if (!c.to.groups.every((id) => groups.some((g) => g.id === id))) {
      return { ok: false as const, reason: "one of those groups does not exist any more" };
    }
    if (isDeepStrictEqual(before, stateOf(c.to))) return { ok: true as const, changed: false };

    await tx`delete from access_setting where version_id = ${version.id} and tool_name = ${c.toolName}`;
    await tx`delete from access_rule where version_id = ${version.id} and tool_name = ${c.toolName}`;
    const rows = [
      ...c.to.customers.map((id) => ({ id, allowed: true })),
      ...c.to.denied.map((id) => ({ id, allowed: false })),
    ];
    for (const r of rows) {
      await tx`insert into access_setting (id, version_id, customer_id, tool_name, allowed)
        values (${randomUUID()}, ${version.id}, ${r.id}, ${c.toolName}, ${r.allowed})`;
    }
    if (c.to.choice === "groups" || c.to.choice === "everyone") {
      await tx`insert into access_rule (version_id, tool_name, choice, group_ids)
        values (${version.id}, ${c.toolName}, ${c.to.choice}, ${c.to.groups})`;
    }
    await tx`
      insert into access_rule_change (version_id, tool_name, before, after, changed_by, reason)
      values (${version.id}, ${c.toolName}, ${tx.json(inWords(before, groups))},
        ${tx.json(inWords(stateOf(c.to), groups))}, ${c.by}, ${c.reason || null})`;
    return { ok: true as const, changed: true };
  });
}

/** An unchanged tool keeps its choice in the next version. Part of preparing it (publishing.ts). */
export async function copyRule(
  tx: Tx,
  from: { id: string; number: number },
  to: string,
  tool: string,
  who: string,
) {
  const { count } = await tx`
    insert into access_rule (version_id, tool_name, choice, group_ids)
    select ${to}, tool_name, choice, group_ids from access_rule
    where version_id = ${from.id} and tool_name = ${tool}`;
  if (count === 0) return;
  const [project] = await tx`select project_slug from version where id = ${to}`;
  const { tools, groups } = await readChoices(tx, project?.project_slug, from.id);
  const kept = tools.find((t) => t.toolName === tool);
  if (!kept) return;
  await tx`
    insert into access_rule_change (version_id, tool_name, before, after, changed_by, reason)
    values (${to}, ${tool}, null, ${tx.json(inWords(stateOf(kept), groups))}, ${who}, ${`copied from v${from.number}`})`;
}

// --- groups, plans and roles -------------------------------------------------

export const groupSchema = z.strictObject({
  /** Missing for a new one. */
  id: z.string().optional(),
  kind: z.enum(["group", "plan", "role"], { error: "Choose group, plan or role." }),
  name: z
    .string()
    .trim()
    .min(1, "Enter a name.")
    .max(60, "Keep the name under 60 characters.")
    .regex(/^\P{Cc}*$/u, "Write the name on one line."),
  members: customers,
  /** The members on the screen, for one that exists. */
  was: seen.optional(),
  by,
});

export async function saveGroup(
  sql: Sql,
  projectSlug: string,
  g: z.infer<typeof groupSchema>,
): Promise<{ ok: true; id: string } | Refusal> {
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug);
    const [project] = await tx`select 1 from project where slug = ${projectSlug}`;
    if (!project) return { ok: false as const, reason: "Project not found" };
    const all = await readGroups(tx, projectSlug);
    const before = all.find((x) => x.id === g.id);
    if (g.id !== undefined && !before)
      return { ok: false as const, reason: "that one does not exist any more" };
    if (before && !isDeepStrictEqual(before.members, g.was)) {
      return {
        ok: false as const,
        reason: "somebody changed its customers since you opened it. Look at it again before you save",
      };
    }
    const same = (x: Group) => x.kind === g.kind && x.name.toLowerCase() === g.name.toLowerCase();
    if (all.some((x) => x.id !== g.id && same(x))) {
      return { ok: false as const, reason: `there is a ${g.kind} with that name already` };
    }
    const id = before?.id ?? randomUUID();
    await tx`insert into access_group (id, project_slug, kind, name) values (${id}, ${projectSlug}, ${g.kind}, ${g.name})
      on conflict (id) do update set kind = excluded.kind, name = excluded.name`;
    await tx`delete from access_group_member where group_id = ${id}`;
    for (const member of g.members) {
      await tx`insert into access_group_member (group_id, customer_id) values (${id}, ${member})`;
    }
    const after = { name: label(g), members: g.members };
    await tx`insert into access_group_change (project_slug, before, after, changed_by)
      values (${projectSlug}, ${before ? tx.json({ name: label(before), members: before.members }) : null},
        ${tx.json(after)}, ${g.by})`;
    return { ok: true as const, id };
  });
}

export const deleteGroupSchema = z.strictObject({ by });

/** Only one that no current tool uses, so deleting can never be how somebody quietly loses access. */
export async function deleteGroup(
  sql: Sql,
  projectSlug: string,
  id: string,
  who: string,
): Promise<{ ok: true } | Refusal> {
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug);
    const group = (await readGroups(tx, projectSlug)).find((g) => g.id === id);
    if (!group) return { ok: false as const, reason: "that one does not exist any more" };
    const used = await tx`
      select a.tool_name from access_rule a join version v on v.id = a.version_id
      where v.project_slug = ${projectSlug} and v.status <> 'old' and ${id} = any(a.group_ids)
      order by a.tool_name`;
    if (used.length > 0) {
      const tools = [...new Set(used.map((u) => u.tool_name))].join(", ");
      return { ok: false as const, reason: `it is still used by ${tools}. Change who may use that first` };
    }
    await tx`delete from access_group where id = ${id}`;
    await tx`insert into access_group_change (project_slug, before, after, changed_by)
      values (${projectSlug}, ${tx.json({ name: label(group), members: group.members })}, null, ${who})`;
    return { ok: true as const };
  });
}

/** Who changed what, newest first: choices, single customers, and groups. */
export async function accessHistory(sql: Sql, projectSlug: string) {
  return await sql`
    select * from (
      select 'choice' as what, c.created_at as at, c.changed_by as by, c.reason, c.tool_name, c.before, c.after
        from access_rule_change c join version v on v.id = c.version_id
        where v.project_slug = ${projectSlug} and v.status = 'live'
      union all
      select 'customer', c.created_at, c.changed_by, c.reason, c.tool_name,
          case when c.previous is not null then jsonb_build_object('customer', c.customer_id, 'allowed', c.previous) end,
          jsonb_build_object('customer', c.customer_id, 'allowed', c.allowed)
        from access_change c join version v on v.id = c.version_id
        where v.project_slug = ${projectSlug} and v.status = 'live'
      union all
      select 'group', c.created_at, c.changed_by, null, null, c.before, c.after
        from access_group_change c where c.project_slug = ${projectSlug}
    ) h order by at desc limit 200`;
}
