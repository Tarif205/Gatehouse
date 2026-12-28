/**
 * Saves one finished analysis to a file, so the dashboard can show it without a database, a
 * network or a model. For a demo that must not depend on any of them.
 *
 *   pnpm --filter @apps/request-handler save-run <analysis number> [project]
 *
 * It is a copy of what a real run wrote, failures included, and nothing in it is edited here.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Analysis, listAnalyses } from "./analyses.js";
import { makeSql, type Sql } from "./db.js";

export type SavedRun = { savedAt: string; project: string; analysis: Analysis };
const FILE = join(import.meta.dirname, "..", "..", "dashboard", "src", "saved-run.json");

export async function saveRun(sql: Sql, project: string, number: number, file = FILE): Promise<SavedRun> {
  const [analysis] = (await listAnalyses(sql, project, { number })) ?? [];
  if (!analysis) throw new Error(`${project} has no analysis number ${number}`);
  if (analysis.status !== "ready_for_review") {
    throw new Error(`analysis ${number} is "${analysis.status}", so there is nothing finished to save`);
  }
  const saved = { savedAt: new Date().toISOString(), project, analysis };
  await writeFile(file, `${JSON.stringify(saved, null, 2)}\n`);
  return saved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const number = Number(process.argv[2]);
  if (!Number.isInteger(number)) {
    console.error("usage: pnpm --filter @apps/request-handler save-run <analysis number> [project]");
    process.exit(2);
  }
  const sql = makeSql();
  try {
    const saved = await saveRun(sql, process.argv[3] ?? "helpdesk", number);
    console.log(`saved analysis ${number} (${saved.analysis.modelId ?? "model not recorded"}) to ${FILE}`);
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
