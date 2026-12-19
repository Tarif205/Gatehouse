/** Creates slice 1's tables. Additive only; a migration that has run is never altered. */
import { pathToFileURL } from "node:url";
import postgres from "postgres";
export const DDL = `
CREATE TABLE IF NOT EXISTS "project" (
  "slug" text PRIMARY KEY,
  "name" text NOT NULL,
  "api_base_url" text NOT NULL,
  "app_key_secret_name" text NOT NULL
);
CREATE TABLE IF NOT EXISTS "version" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug"),
  "number" integer NOT NULL,
  "status" text NOT NULL,
  "published_at" timestamp
);
CREATE INDEX IF NOT EXISTS "version_project_status_idx" ON "version" ("project_slug","status");
CREATE TABLE IF NOT EXISTS "capability_record" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug"),
  "version_id" text NOT NULL REFERENCES "version"("id"),
  "tool_name" text NOT NULL,
  "description" text NOT NULL,
  "input_schema" jsonb NOT NULL,
  "connection_type" text NOT NULL DEFAULT 'http',
  "api_method" text NOT NULL,
  "api_path" text NOT NULL,
  "identity_mechanism" jsonb NOT NULL,
  "effect" text NOT NULL,
  "needs_confirmation" boolean NOT NULL DEFAULT false,
  "safe_to_repeat" boolean NOT NULL DEFAULT false,
  "status" text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "capability_version_tool_idx" ON "capability_record" ("version_id","tool_name");
CREATE TABLE IF NOT EXISTS "access_setting" (
  "id" text PRIMARY KEY,
  "version_id" text NOT NULL REFERENCES "version"("id"),
  "customer_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "allowed" boolean NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "access_unique_idx" ON "access_setting" ("version_id","customer_id","tool_name");
CREATE TABLE IF NOT EXISTS "access_change" (
  "id" text PRIMARY KEY,
  "version_id" text NOT NULL REFERENCES "version"("id"),
  "customer_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "allowed" boolean NOT NULL,
  "previous" boolean,
  "changed_by" text NOT NULL,
  "reason" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "access_change_version_idx" ON "access_change" ("version_id","customer_id");
CREATE TABLE IF NOT EXISTS "action_record" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL,
  "customer_id" text,
  "tool_name" text NOT NULL,
  "version_id" text,
  "checks" jsonb NOT NULL,
  "outcome" text NOT NULL,
  "detail" text,
  "app_called" boolean NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
`;
export async function push(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  await sql.unsafe(DDL);
  await sql.end();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  push().then(() => console.log("[db] tables ready"));
}
