/**
 * A developer saying "this is not a secret" about something the scan stopped an analysis for.
 *
 * Without it, one harmless test value would keep a repository from ever being analyzed. It is
 * written down with a name and a reason, and holds for that value in that file only. The value is
 * still removed from what the AI is shown, so a wrong answer here does not send it.
 */
import { isTestFile } from "@packages/shared";
import { z } from "zod";
import type { Sql } from "./db.js";

export const notSecretsSchema = z.strictObject({
  ids: z.array(z.number().int().nonnegative()).min(1).max(1000),
  decidedBy: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(500),
  /** "All findings in test files". A fixed rule says what a test file is, so nothing else slips in. */
  testFilesOnly: z.boolean().optional(),
});

type Finding = { file: string; line: number; type: string; fingerprint: string | null };

export async function notSecrets(
  sql: Sql,
  projectSlug: string,
  number: number,
  d: z.infer<typeof notSecretsSchema>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return await sql.begin(async (tx) => {
    const [job] = await tx`
      select j.status, i.secrets from job j join source_index i on i.job_id = j.id
      where j.project_slug = ${projectSlug} and j.number = ${number}`;
    if (job?.status !== "blocked") {
      return { ok: false as const, reason: "that analysis was not stopped by a possible secret" };
    }
    const found = job.secrets as Finding[];
    const chosen = [...new Set(d.ids)].map((id) => found[id]);
    // All of them are checked before any is written.
    if (!chosen.every((s) => s !== undefined)) return { ok: false as const, reason: "no such finding" };
    if (d.testFilesOnly && !chosen.every((s) => isTestFile(s.file))) {
      return { ok: false as const, reason: "one of these is not in a test file, so nothing was marked" };
    }
    if (chosen.some((s) => s.fingerprint === null)) {
      return {
        ok: false as const,
        reason:
          "the scan ran without SECRET_SCAN_KEY, so nothing can be marked. Set it in .env, restart, and analyze again",
      };
    }
    for (const s of chosen) {
      await tx`
        insert into not_a_secret (project_slug, file, fingerprint, type, line, decided_by, reason)
        values (${projectSlug}, ${s.file}, ${s.fingerprint}, ${s.type}, ${s.line}, ${d.decidedBy}, ${d.reason})
        on conflict do nothing`;
    }
    return { ok: true as const };
  });
}
