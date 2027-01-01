/**
 * DEV-ONLY. Makes everything that signing in needs on this computer:   pnpm accounts:setup
 *
 * It writes the missing passwords to `.env`, makes a separate database for Keycloak in the same
 * PostgreSQL, starts Keycloak, and lets Gatehouse use HelpDesk's login page for HelpDesk's customers.
 * Run again, it changes no password and deletes nothing.
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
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
const KEYCLOAK = "http://localhost:8422";
export const ACCOUNT_LISTS = `${KEYCLOAK}/realms`;
/** HelpDesk's login, as its developer would enter it in Project settings. */
export const HELPDESK_LOGIN = {
  issuer: `${ACCOUNT_LISTS}/helpdesk`,
  clientId: "gatehouse",
  idField: "customer_id",
};
const RETURN_TO = "http://localhost:8423/signed-in";

/** What is empty or missing in `.env`, with a value for it. Never what is already there. */
export function missingValues(env: Record<string, string | undefined>): Record<string, string> {
  const secret = () => randomBytes(32).toString("base64url");
  const password = () => randomBytes(9).toString("base64url"); // typed or copied by a person
  const signingKey = () =>
    Buffer.from(
      JSON.stringify(
        generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }),
      ),
    ).toString("base64url");
  const wanted = {
    GATEHOUSE_URL: () => "http://127.0.0.1:5173",
    DEVELOPER_SIGN_IN_URL: () => `${ACCOUNT_LISTS}/gatehouse`,
    DEVELOPER_SIGN_IN_SECRET: secret,
    KEYCLOAK_DB_PASSWORD: secret,
    KEYCLOAK_ADMIN_PASSWORD: secret,
    SARA_PASSWORD: password,
    OMAR_PASSWORD: password,
    ALICE_PASSWORD: password,
    BOB_PASSWORD: password,
    CUSTOMER_SIGN_IN_KEY: signingKey,
    LOGIN_SECRET_HELPDESK: secret,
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
  await allowGatehouse(env);
  console.log(`
Ready. Two separate lists of accounts:
  Gatehouse developers   sara, omar    (they sign in on the Gatehouse website)
  HelpDesk customers     alice, bob    (they cannot sign in there)
The passwords are in .env, as SARA_PASSWORD and so on.

Next: pnpm start:demo
`);
}

/**
 * What a developer does once at their own login service: allow Gatehouse to send people there, and
 * say which field is the customer's ID. Done here through Keycloak's own administration.
 */
export async function allowGatehouse(env: Record<string, string | undefined>, returnTo = [RETURN_TO]) {
  const signedIn = await fetch(`${ACCOUNT_LISTS}/master/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: "admin",
      password: env.KEYCLOAK_ADMIN_PASSWORD ?? "",
    }),
  });
  if (!signedIn.ok) throw new Error("Keycloak did not accept KEYCLOAK_ADMIN_PASSWORD from .env.");
  const { access_token } = (await signedIn.json()) as { access_token: string };
  const ask = async (path: string, method = "GET", body?: object) => {
    const res = await fetch(`${KEYCLOAK}/admin/realms/helpdesk/${path}`, {
      method,
      headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Keycloak could not prepare HelpDesk's login (${res.status}).`);
    return res;
  };
  const client = {
    clientId: HELPDESK_LOGIN.clientId,
    name: "HelpDesk",
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    secret: env.LOGIN_SECRET_HELPDESK,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    redirectUris: returnTo,
    webOrigins: [],
    attributes: { "pkce.code.challenge.method": "S256" },
    protocolMappers: [
      {
        name: "customer_id",
        protocol: "openid-connect",
        // HelpDesk knows its customers by their user name, which nobody can change here.
        protocolMapper: "oidc-usermodel-attribute-mapper",
        config: {
          "user.attribute": "username",
          "claim.name": HELPDESK_LOGIN.idField,
          "jsonType.label": "String",
          "id.token.claim": "true",
          "access.token.claim": "false",
        },
      },
    ],
  };
  const [there] = (await (await ask(`clients?clientId=${client.clientId}`)).json()) as { id: string }[];
  if (there) await ask(`clients/${there.id}`, "PUT", { ...client, protocolMappers: undefined });
  else await ask("clients", "POST", client);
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
