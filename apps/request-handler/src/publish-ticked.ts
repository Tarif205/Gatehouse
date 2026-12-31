/**
 * The one Publish button: the ticked tools of one analysis go live, and nothing else does.
 *
 * It adds no rule and skips none. It takes the same steps as before in one go: a decision for each
 * tool, the comparison with the live version, the confirmed changes, publishing. All of it happens
 * or none of it, so a refusal at the last step leaves no half-made decisions behind.
 *
 * The request carries each tool as it was on the screen. When one is different by now, nothing is
 * published: what goes live is what the developer read.
 */
import { isDeepStrictEqual } from "node:util";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import { lockAccess } from "./access-choices.js";
import type { Sql } from "./db.js";
import { prepareIn, publishIn } from "./publishing.js";
import { type Decision, decideIn, decisionSchema, readReview } from "./reviewing.js";

export const publishTickedSchema = z.strictObject({
  publishedBy: z.string().trim().min(1).max(100),
  ticked: z
    .array(z.strictObject({ proposalId: z.string(), tool: z.record(z.string(), z.unknown()) }))
    .min(1, "tick at least one tool")
    .max(500),
  /** The version that was live on the screen, which the tools were compared with. */
  comparedWith: z.string().nullable(),
  /** The changed tools whose customers the developer knows will lose them. */
  confirmedChanges: z.array(z.string()).max(500),
  /** Every tool that is live now and not in this version, as the developer read it. Customers lose these. */
  takenAway: z.array(z.string()).max(500),
});

type Result = { ok: true; version: number } | { ok: false; reason: string };
class Refused extends Error {}

export async function publishTicked(
  sql: Sql,
  projectSlug: string,
  number: number,
  body: z.infer<typeof publishTickedSchema>,
): Promise<Result> {
  try {
    return await sql.begin((tx) => all(tx, projectSlug, number, body));
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.message }; // everything is undone
    throw err;
  }
}

async function all(
  tx: TransactionSql<{ utc: Date }>,
  projectSlug: string,
  number: number,
  { publishedBy, ticked, comparedWith, confirmedChanges, takenAway }: z.infer<typeof publishTickedSchema>,
): Promise<Result> {
  const must = <T extends { ok: true }>(r: T | { ok: false; reason: string }): T => {
    if (!r.ok) throw new Refused(r.reason);
    return r as T;
  };
  await lockAccess(tx, projectSlug); // first, so nobody waits for this while holding the version
  const found = await readReview(tx, projectSlug, number);
  if (!found?.version) throw new Refused("this analysis has no tools to publish");
  const { id, number: version } = found.version;
  // Locked before anything is compared, so nobody can edit a tool between the look and the publish.
  await tx`select 1 from version where id = ${id} for update`;
  const review = await readReview(tx, projectSlug, number);
  if (review?.version?.status !== "draft") throw new Refused("that version has been published already");
  if ((review.live?.id ?? null) !== comparedWith) {
    throw new Refused(
      "another version went live since you opened this page. Load it again and look once more",
    );
  }

  const wanted = new Map(ticked.map((t) => [t.proposalId, t.tool]));
  for (const { proposalId, tool } of ticked) {
    const now = review.tools.find((t) => t.proposalId === proposalId);
    if (!now) throw new Refused("one of the ticked tools does not belong to this analysis");
    if (!isDeepStrictEqual(now.tool, tool)) {
      throw new Refused(`"${now.tool.toolName}" was changed since you opened this page. Load it again`);
    }
    if (now.status === "approved") continue; // publishing looks at it again
    const name = now.tool.toolName;
    if (now.locks.length > 0) throw new Refused(`${name}: ${now.locks.join("; ")}`);
    if (now.open.length > 0) throw new Refused(`${name}: open it first. ${now.open.join("; ")}`);
    const decision = decisionSchema.safeParse({ decision: "approve", decidedBy: publishedBy, tool });
    if (!decision.success) {
      throw new Refused(`${name}: open it first. ${decision.error.issues.map((i) => i.message).join("; ")}`);
    }
    must(await decideIn(tx, projectSlug, proposalId, decision.data));
  }
  const going = new Set(ticked.map((t) => t.tool.toolName));
  const lost = (review.live?.toolNames ?? []).filter((name) => !going.has(name));
  const unread = lost.filter((name) => !takenAway.includes(name));
  if (unread.length > 0 || takenAway.length !== lost.length) {
    throw new Refused(
      `publishing takes away ${lost.join(", ") || "nothing"}, and that is not what you confirmed. Load the page again`,
    );
  }
  // Approved before, and not ticked now. Left as it is, it would go live too.
  for (const t of review.tools.filter((t) => t.status === "approved" && !wanted.has(t.proposalId))) {
    const leaveOut: Decision = {
      decision: "reject",
      decidedBy: publishedBy,
      reason: `Not ticked when version ${version} was published`,
    };
    must(await decideIn(tx, projectSlug, t.proposalId, leaveOut));
  }

  // Compared once already with these same tools: doing it again would undo access changed since.
  const [draft] = await tx`select access_prepared, access_copied_from from version where id = ${id}`;
  if (!draft?.access_prepared || draft.access_copied_from !== comparedWith) {
    must(await prepareIn(tx, projectSlug, id, publishedBy));
  }
  await tx`
    update capability_record set access_review = 'confirmed'
    where version_id = ${id} and access_review = 'pending' and tool_name = any(${confirmedChanges})`;
  must(await publishIn(tx, projectSlug, id, publishedBy)); // refuses a change that was not confirmed
  return { ok: true, version };
}
