/**
 * DEV-ONLY. Makes everything that signing in needs on this computer:   pnpm accounts:setup
 *
 * It writes the missing passwords to `.env`, makes a separate database for Keycloak in the same
 * PostgreSQL, and starts Keycloak. Run again, it changes no password and deletes nothing.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import postgres from "postgres";
import { withValues } from "../../../packages/github/src/env-file.js";

if (process.env.NODE_ENV === "production") {
  throw new Error("These accounts are made up and must never exist in production.");
}

const ROOT = join(import.meta.dirname, "..", "..", "..");
const ENV = join(ROOT, ".env");
export const ACCOUNT_LISTS = "http://localhost:8422/realms";

/** What is empty or missing in `.env`, with a value for it. Never what is already there. */
export function missingValues(env: Record<string, string | undefined>): Record<string, string> {
  const secret = () => randomBytes(32).toString("base64url");
  const password = () => randomBytes(9).toString("base64url"); // typed or copied by a person
  const wanted = {
    GATEHOUSE_URL: () => "http://127.0.0.1:5173",
    DEVELOPER_SIGN_IN_URL: () => `${ACCOUNT_LISTS}/gatehouse`,
    DEVELOPER_SIGN_IN_SECRET: secret,
    GITHUB_APP_DEVELOPER: () => "sara",
    KEYCLOAK_DB_PASSWORD: secret,
    KEYCLOAK_ADMIN_PASSWORD: secret,
    SARA_PASSWORD: password,
    OMAR_PASSWORD: password,
    ALICE_PASSWORD: password,
    BOB_PASSWORD: password,
  };
  return Object.fromEntries(
    Object.entries(wanted)
      .filter(([name]) => !env[name])
      .map(([name, make]) => [name, make()]),
  );
}

function docker(...args: string[]) {
  try {
    execFileSync("docker", args, { cwd: ROOT, stdio: "inherit" });
  } catch {
    throw new Error("Docker did not do it. Start Docker Desktop, wait until it runs, and try again.");
  }
}

async function main() {
  const before = await readFile(ENV, "utf8").catch(() => {
    throw new Error("There is no .env yet. Copy .env.example to .env and fill it in first.");
  });
  const added = missingValues(parseEnv(before));
  if (Object.keys(added).length > 0) await writeFile(ENV, withValues(before, added));
  const env = { ...parseEnv(before), ...added } as Record<string, string>;
  console.log(
    Object.keys(added).length > 0 ? `Added to .env: ${Object.keys(added).join(", ")}` : ".env is complete.",
  );

  const sql = postgres(env.DATABASE_URL ?? "", { max: 1, onnotice: () => {}, connect_timeout: 5 });
  const answers = () =>
    sql`select 1`.then(
      () => true,
      () => false,
    );
  if (!(await answers())) {
    console.log("Starting PostgreSQL.");
    docker("compose", "up", "-d", "--wait", "postgres");
    if (!(await answers())) throw new Error("The database does not answer. Is DATABASE_URL in .env right?");
  }
  // Keycloak gets an account of its own, which cannot read Gatehouse's tables.
  const [role] = await sql`select 1 from pg_roles where rolname = 'keycloak'`;
  const password = (env.KEYCLOAK_DB_PASSWORD ?? "").replaceAll("'", "''");
  await sql.unsafe(`${role ? "alter" : "create"} role keycloak login password '${password}'`);
  const [database] = await sql`select 1 from pg_database where datname = 'keycloak'`;
  if (!database) await sql`create database keycloak owner keycloak`;
  await sql.end();

  console.log("Starting Keycloak. The first time, 265 MB is downloaded.");
  docker("compose", "up", "-d", "--no-deps", "keycloak");
  for (let i = 0; !(await isUp()); i++) {
    if (i > 180) throw new Error("Keycloak did not start. See: docker logs gatehouse-keycloak-1");
    await sleep(1000);
  }
  console.log(`
Ready. Two separate lists of accounts:
  Gatehouse developers   sara, omar    (they sign in on the Gatehouse website)
  HelpDesk customers     alice, bob    (they cannot sign in there)
The passwords are in .env, as SARA_PASSWORD and so on.

Next: pnpm start:demo
`);
}

/** Both lists answer. */
export async function isUp(): Promise<boolean> {
  const answers = await Promise.all(
    ["gatehouse", "helpdesk"].map((list) =>
      fetch(`${ACCOUNT_LISTS}/${list}`, { signal: AbortSignal.timeout(5000) }).then(
        (r) => r.ok,
        () => false,
      ),
    ),
  );
  return answers.every(Boolean);
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("/setup-accounts.ts")) {
  main().catch((err: Error) => {
    console.error(`\n${err.message}\n`);
    process.exit(1);
  });
}
