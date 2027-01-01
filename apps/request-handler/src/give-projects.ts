/**
 * Gives every project that has no owner yet to one developer:   pnpm projects:give sara
 *
 * Projects from before there was a sign-in belong to nobody, so nobody sees them. This is a command
 * for whoever runs Gatehouse, and not a button, because anybody signed in could click a button. A
 * project that has an owner is never touched.
 */
import { pathToFileURL } from "node:url";
import { makeSql, type Sql } from "./db.js";

export async function giveProjects(sql: Sql, issuer: string, username: string): Promise<string[]> {
  return await sql.begin(async (tx) => {
    const [developer] = await tx`
      select id from developer where issuer = ${issuer} and username = ${username}`;
    if (!developer) {
      throw new Error(
        `"${username}" has not signed in on the Gatehouse website yet. Do that once, then run this again.`,
      );
    }
    const given = await tx<{ slug: string }[]>`
      update project set owner_id = ${developer.id} where owner_id is null returning slug`;
    for (const { slug } of given) {
      await tx`
        insert into project_change (project_slug, changed_by, changes)
        values (${slug}, 'the command projects:give', ${tx.json({ owner: { from: null, to: username } })})`;
    }
    return given.map((p) => p.slug).sort();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const username = process.argv[2];
  const issuer = process.env.DEVELOPER_SIGN_IN_URL;
  const sql = makeSql();
  try {
    if (!username) throw new Error("Say who gets them: pnpm projects:give sara");
    if (!issuer) throw new Error("DEVELOPER_SIGN_IN_URL is empty in .env. Run: pnpm accounts:setup");
    const given = await giveProjects(sql, issuer, username);
    console.log(
      given.length > 0
        ? `Now ${username}'s: ${given.join(", ")}`
        : "Every project has an owner already. Nothing was changed.",
    );
  } catch (err) {
    console.error(`\n${(err as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
