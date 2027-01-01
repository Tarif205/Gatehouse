/**
 * "Keep the live wording": puts the name, the effect and the descriptions of the live tool back on a
 * proposed one, so that its customers keep their access.
 *
 * An AI puts the same code into other words each time, and another name or effect counts as another
 * tool. This is only for that case. It is offered when nothing else is different: the address, the
 * name, type and limits of every input, which are required and where each is sent, both answers about risk, and the code
 * itself (`keepable` in changes.ts). The page asks the same function as this does, and everything is
 * looked at again here.
 *
 * It approves nothing and publishes nothing. What the AI wrote stays in `proposal`.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { lockAccess } from "./access-choices.js";
import type { Sql } from "./db.js";
import { readReview } from "./reviewing.js";

export const keepWordingSchema = z.strictObject({
  keptBy: z
    .string({ error: "Enter your name for the record." })
    .trim()
    .min(1, "Enter your name for the record.")
    .max(100),
  /** The live version that was on the screen. */
  comparedWith: z.string(),
});

export async function keepWording(
  sql: Sql,
  projectSlug: string,
  proposalId: string,
  { keptBy, comparedWith }: z.infer<typeof keepWordingSchema>,
): Promise<{ ok: true; toolName: string } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    await lockAccess(tx, projectSlug); // nothing else may go live meanwhile
    const [p] = await tx`
      select j.number, r.id as record_id, r.version_id from proposal p join job j on j.id = p.job_id
        join capability_record r on r.id = p.capability_record_id
      where p.id = ${proposalId} and p.project_slug = ${projectSlug}`;
    if (!p) return { ok: false as const, reason: "no such proposed tool for this app" };
    await tx`select 1 from version where id = ${p.version_id} for update`;
    const review = await readReview(tx, projectSlug, p.number);
    if (review?.live?.id !== comparedWith) {
      return { ok: false as const, reason: "another version is live now; reload the page and look again" };
    }
    const now = review.tools.find((t) => t.proposalId === proposalId);
    if (!now?.liveWording) {
      return {
        ok: false as const,
        reason: "the live wording can only be kept while nothing but the words is different; reload the page",
      };
    }
    const { toolName, effect, description, inputSchema } = now.liveWording;
    await tx`
      update capability_record set tool_name = ${toolName}, effect = ${effect}, description = ${description},
        input_schema = ${tx.json(inputSchema as never)}
      where id = ${p.record_id}`;
    await tx`update version set access_prepared = false where id = ${p.version_id}`;
    const before = {
      toolName: now.tool.toolName,
      effect: now.tool.effect,
      description: now.tool.description,
      inputSchema: now.tool.inputSchema,
    };
    await tx`
      insert into kept_wording (id, proposal_id, live_version_id, kept_by, before, after)
      values (${randomUUID()}, ${proposalId}, ${comparedWith}, ${keptBy}, ${tx.json(before as never)},
        ${tx.json(now.liveWording as never)})`;
    return { ok: true as const, toolName };
  });
}
