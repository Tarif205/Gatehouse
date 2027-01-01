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

-- Slice 4 (failure F1). Added as ALTERs, not by editing the CREATEs above: a migration
-- that has already run is never altered, and every new column has a default so records
-- written before slice 4 stay valid.
ALTER TABLE "capability_record"
  ADD COLUMN IF NOT EXISTS "repeat_window_seconds" integer NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS "app_honours_request_id" boolean NOT NULL DEFAULT false;
ALTER TABLE "action_record"
  ADD COLUMN IF NOT EXISTS "request_id" text,
  ADD COLUMN IF NOT EXISTS "inputs_fingerprint" text,
  ADD COLUMN IF NOT EXISTS "result" jsonb,
  -- The tool's own "safe to repeat" as it was AT THE TIME. Snapshotted because the
  -- answer to "should this have been deduplicated?" must not change when a record is
  -- later edited - and because the index below needs it.
  ADD COLUMN IF NOT EXISTS "safe_to_repeat" boolean NOT NULL DEFAULT true;
-- At most one SUCCEEDED action per request ID, per customer, per tool, for tools that are
-- not safe to repeat. This is what makes "a repeat does not act twice" hold even when two
-- repeats arrive at the same instant, which code alone cannot promise.
--
-- It counts successes, not attempts, on purpose. An attempt whose outcome we never learned
-- must not occupy the slot: where the app deduplicates on the id, re-sending is the correct
-- move, and its success is the one and only success for that id.
CREATE UNIQUE INDEX IF NOT EXISTS "action_request_id_idx"
  ON "action_record" ("project_slug","customer_id","tool_name","request_id")
  WHERE "request_id" IS NOT NULL AND "safe_to_repeat" = false AND "outcome" = 'success';
CREATE INDEX IF NOT EXISTS "action_repeat_window_idx"
  ON "action_record" ("project_slug","customer_id","tool_name","inputs_fingerprint","created_at");
-- Which key hashed the inputs and which encrypted the saved answer, so keys can be rotated.
-- Nullable: a refusal saves no answer, and a call refused for a missing key has neither.
ALTER TABLE "action_record"
  ADD COLUMN IF NOT EXISTS "inputs_fingerprint_key_id" text,
  ADD COLUMN IF NOT EXISTS "result_key_id" text;

-- One row per ACTION, written and committed BEFORE the app is called (blueprint 13.1, the
-- "Request ID record"). The action record says what each attempt did; this says whether the
-- action itself is still open, so a crash between sending and recording leaves a trace.
CREATE TABLE IF NOT EXISTS "action_claim" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL,
  "customer_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "version_id" text,
  "checks" jsonb NOT NULL,
  "request_id" text NOT NULL,
  "inputs_fingerprint" text NOT NULL,
  "inputs_fingerprint_key_id" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "status" text NOT NULL,
  "attempt" integer NOT NULL DEFAULT 1,
  "first_sent_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  "deadline_at" timestamptz NOT NULL,
  "settled_at" timestamptz,
  "settled_by" text,
  "answer_record_id" text,
  "replaced_by" text
);
-- The slot. An action that MAY have happened holds it exactly like one still in progress,
-- and nothing here expires: only an answer or a person's decision frees it.
CREATE UNIQUE INDEX IF NOT EXISTS "action_claim_open_idx"
  ON "action_claim" ("project_slug","customer_id","tool_name","inputs_fingerprint")
  WHERE "status" IN ('in_progress','unknown');
CREATE INDEX IF NOT EXISTS "action_claim_request_idx"
  ON "action_claim" ("project_slug","customer_id","tool_name","request_id");
ALTER TABLE "action_record"
  -- Which action this attempt was about, so a repeat of ANY attempt finds the same action.
  ADD COLUMN IF NOT EXISTS "claim_id" text;
CREATE INDEX IF NOT EXISTS "action_record_request_idx"
  ON "action_record" ("project_slug","customer_id","tool_name","request_id");
-- Attempts recorded BEFORE claims existed. Without this the upgrade forgets them, and a
-- repeat of any of them acts a second time. Only sends with no claim_id are looked at, and
-- each is given one here, so running this again finds nothing to do.
--   A success becomes "done", so its request ID is still answered from the saved answer.
INSERT INTO "action_claim" ("id","project_slug","customer_id","tool_name","version_id","checks",
    "request_id","inputs_fingerprint","inputs_fingerprint_key_id","idempotency_key","status",
    "first_sent_at","deadline_at","settled_at","settled_by","answer_record_id")
  SELECT 'before-claims:' || a."id", a."project_slug", a."customer_id", a."tool_name", a."version_id",
    a."checks", coalesce(a."request_id", a."id"),
    -- With no key ID the column held the raw inputs, which must not be copied anywhere.
    CASE WHEN a."inputs_fingerprint_key_id" IS NULL THEN 'none:' || a."id" ELSE a."inputs_fingerprint" END,
    coalesce(a."inputs_fingerprint_key_id", 'none'),
    coalesce(a."request_id", a."id"), -- what was really sent as the Idempotency-Key then
    'done', a."created_at", a."created_at", a."created_at", 'app', a."id"
  FROM "action_record" a
  WHERE a."claim_id" IS NULL AND a."app_called" AND NOT a."safe_to_repeat"
    AND a."customer_id" IS NOT NULL AND a."outcome" = 'success'
  ON CONFLICT DO NOTHING;
--   An unknown outcome blocks, unless a later send under the same request ID succeeded. The
--   same inputs may have been lost more than once: one claim, from the first, covers them all.
INSERT INTO "action_claim" ("id","project_slug","customer_id","tool_name","version_id","checks",
    "request_id","inputs_fingerprint","inputs_fingerprint_key_id","idempotency_key","status",
    "first_sent_at","deadline_at")
  SELECT 'before-claims:' || a."id", a."project_slug", a."customer_id", a."tool_name", a."version_id",
    a."checks", coalesce(a."request_id", a."id"),
    CASE WHEN a."inputs_fingerprint_key_id" IS NULL THEN 'none:' || a."id" ELSE a."inputs_fingerprint" END,
    coalesce(a."inputs_fingerprint_key_id", 'none'),
    coalesce(a."request_id", a."id"), 'unknown', a."created_at", a."created_at"
  FROM "action_record" a
  WHERE a."claim_id" IS NULL AND a."app_called" AND NOT a."safe_to_repeat"
    AND a."customer_id" IS NOT NULL AND a."outcome" = 'outcome_unknown'
    AND NOT EXISTS (
      SELECT 1 FROM "action_record" b
      WHERE b."outcome" = 'success' AND b."app_called" AND b."request_id" = a."request_id"
        AND b."project_slug" = a."project_slug" AND b."customer_id" = a."customer_id"
        AND b."tool_name" = a."tool_name" AND b."created_at" >= a."created_at")
  ORDER BY a."created_at"
  ON CONFLICT DO NOTHING;
UPDATE "action_record" a SET "claim_id" = c."id"
  FROM "action_claim" c
  WHERE a."claim_id" IS NULL AND a."app_called" AND NOT a."safe_to_repeat"
    AND a."outcome" IN ('success','outcome_unknown') AND c."id" LIKE 'before-claims:%'
    AND c."project_slug" = a."project_slug" AND c."customer_id" = a."customer_id"
    AND c."tool_name" = a."tool_name"
    AND (c."id" = 'before-claims:' || a."id"
      OR (a."outcome" = 'outcome_unknown' AND (c."request_id" = a."request_id"
        OR (c."status" = 'unknown' AND c."inputs_fingerprint" = a."inputs_fingerprint"))));
--   An ID that was only told "already done" means that same action, or it would act next time.
UPDATE "action_record" a SET "claim_id" = (
    SELECT c."id" FROM "action_claim" c
    WHERE c."project_slug" = a."project_slug" AND c."customer_id" = a."customer_id"
      AND c."tool_name" = a."tool_name" AND c."status" = 'done'
      AND c."inputs_fingerprint" = a."inputs_fingerprint"
      AND c."inputs_fingerprint_key_id" = a."inputs_fingerprint_key_id"
      AND c."first_sent_at" <= a."created_at"
    ORDER BY c."first_sent_at" DESC LIMIT 1)
  WHERE a."claim_id" IS NULL AND a."outcome" = 'repeat';
ALTER TABLE "capability_record"
  -- How long the app documents that it remembers an Idempotency-Key. Null: not stated, so
  -- the platform never relies on it. There is deliberately no default length.
  ADD COLUMN IF NOT EXISTS "idempotency_window_seconds" integer,
  -- Only true when the app documents that a 503 means nothing was processed.
  ADD COLUMN IF NOT EXISTS "unavailable_means_not_processed" boolean NOT NULL DEFAULT false;

-- One record per SEND, however many runtimes and customers reach it at once. Attempts that sent
-- nothing have no send number. A late answer updates the record of the send it belongs to.
ALTER TABLE "action_record" ADD COLUMN IF NOT EXISTS "send_number" integer;
CREATE UNIQUE INDEX IF NOT EXISTS "action_record_send_idx"
  ON "action_record" ("claim_id","send_number") WHERE "send_number" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "action_claim_deadline_idx"
  ON "action_claim" ("deadline_at") WHERE "status" = 'in_progress';

-- What each request ID was first used for. When the table is new, every ID already used is
-- carried over, earliest first, so an upgrade does not free them. Used means the attempt passed
-- the five checks, whether or not it was sent: one that waited, or was given a saved answer, was
-- answered under that ID. Claims are read too, because a crash leaves one and no action record.
-- Raw inputs from before fingerprints were hashed are not copied; those IDs cannot be compared.
DO $$ BEGIN
  IF to_regclass('request_id') IS NULL THEN
    CREATE TABLE "request_id" (
      "project_slug" text NOT NULL,
      "customer_id" text NOT NULL,
      "request_id" text NOT NULL,
      "tool_name" text NOT NULL,
      "inputs_fingerprint" text NOT NULL,
      "inputs_fingerprint_key_id" text NOT NULL,
      "first_used_at" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("project_slug","customer_id","request_id")
    );
    INSERT INTO "request_id"
      SELECT DISTINCT ON (u."project_slug", u."customer_id", u."request_id") u.* FROM (
        SELECT a."project_slug", a."customer_id", a."request_id", a."tool_name",
          CASE WHEN a."inputs_fingerprint_key_id" IS NULL THEN 'none'
            ELSE coalesce(a."inputs_fingerprint", 'none') END,
          coalesce(a."inputs_fingerprint_key_id", 'none'), a."created_at" AS "used_at"
        FROM "action_record" a
        WHERE a."request_id" IS NOT NULL AND a."customer_id" IS NOT NULL
          AND NOT (a."checks" @> '[{"passed": false}]')
        UNION ALL
        SELECT c."project_slug", c."customer_id", c."request_id", c."tool_name",
          c."inputs_fingerprint", c."inputs_fingerprint_key_id", c."first_sent_at"
        FROM "action_claim" c
      ) u
      ORDER BY u."project_slug", u."customer_id", u."request_id", u."used_at";
  END IF;
END $$;

-- Retention (retention.ts). A project may keep data for less time, never for more.
ALTER TABLE "project"
  ADD COLUMN IF NOT EXISTS "answer_retention_hours" integer NOT NULL DEFAULT 24
    CHECK ("answer_retention_hours" BETWEEN 1 AND 24),
  ADD COLUMN IF NOT EXISTS "record_retention_days" integer NOT NULL DEFAULT 365
    CHECK ("record_retention_days" BETWEEN 1 AND 365);
-- When the answer was saved. Null for answers from before this: their record's time is used.
ALTER TABLE "action_record" ADD COLUMN IF NOT EXISTS "result_saved_at" timestamp;
-- Which action an ID was about, kept here once the action record that said so is deleted.
ALTER TABLE "request_id" ADD COLUMN IF NOT EXISTS "claim_id" text;
CREATE INDEX IF NOT EXISTS "action_record_answer_age_idx"
  ON "action_record" ("project_slug", (coalesce("result_saved_at","created_at")))
  WHERE "result" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "action_record_age_idx" ON "action_record" ("project_slug","created_at");
CREATE INDEX IF NOT EXISTS "action_claim_settled_idx" ON "action_claim" ("project_slug","settled_at")
  WHERE "settled_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "request_id_age_idx" ON "request_id" ("project_slug","first_used_at");

-- Slice 5 (publishing). Additive, same reason as above.
ALTER TABLE "capability_record"
  -- Whether a developer still has to confirm this tool's access before the version can go
  -- live (blueprint 8.8). 'not_required' for an unchanged or new tool, 'pending' for one
  -- whose operation, effect or risk changed, 'confirmed' once the developer has said so.
  ADD COLUMN IF NOT EXISTS "access_review" text NOT NULL DEFAULT 'not_required';
ALTER TABLE "version"
  -- Who published it, and which version its access was copied from.
  ADD COLUMN IF NOT EXISTS "published_by" text,
  ADD COLUMN IF NOT EXISTS "access_copied_from" text;
-- AT MOST ONE live version per project. This is what makes "draft to live is one atomic
-- change" true: the switch happens in a transaction, and the database refuses any moment
-- where two versions of the same project are both live.
CREATE UNIQUE INDEX IF NOT EXISTS "version_one_live_idx"
  ON "version" ("project_slug") WHERE "status" = 'live';

-- Slice 6 (confirmation). Additive, same reason as above.
-- One row per confirmation that has been SPENT. A confirmation is sealed and carries its
-- own expiry, but sealing alone does not stop it being presented twice - so the nonce is
-- recorded here the first time it is accepted and refused for ever after.
CREATE TABLE IF NOT EXISTS "confirmation_used" (
  "nonce" text PRIMARY KEY,
  "project_slug" text NOT NULL,
  "customer_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "used_at" timestamp NOT NULL DEFAULT now()
);

-- Slice 7a: the analysis worker. Added, never by editing the statements above.
CREATE TABLE IF NOT EXISTS "job" (
  "id" text PRIMARY KEY,
  "number" integer NOT NULL,
  "project_slug" text NOT NULL REFERENCES "project"("slug"),
  "source_kind" text NOT NULL,
  "source_ref" text NOT NULL,
  "source_subpath" text,
  "commit_sha" text,
  "policies" jsonb NOT NULL,
  "status" text NOT NULL,
  "progress" jsonb,
  "failure_reason" text,
  "requested_by" text NOT NULL,
  "claimed_by" text,
  "claimed_at" timestamp,
  "created_at" timestamp NOT NULL DEFAULT now(),
  "finished_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "job_number_idx" ON "job" ("project_slug","number");
CREATE INDEX IF NOT EXISTS "job_claimable_idx" ON "job" ("status","created_at");
-- One index of what the reader found, per job. Replaced wholesale when a job re-runs.
CREATE TABLE IF NOT EXISTS "source_index" (
  "job_id" text PRIMARY KEY REFERENCES "job"("id") ON DELETE CASCADE,
  "commit_sha" text NOT NULL,
  "files" jsonb NOT NULL,
  "routes" jsonb NOT NULL,
  "openapi_operations" jsonb NOT NULL,
  "work_list" jsonb NOT NULL,
  "excluded_files" jsonb NOT NULL,
  "secrets_found" integer NOT NULL DEFAULT 0,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "proposal" (
  "id" text PRIMARY KEY,
  "job_id" text NOT NULL REFERENCES "job"("id") ON DELETE CASCADE,
  "project_slug" text NOT NULL REFERENCES "project"("slug"),
  "api_method" text NOT NULL,
  "api_path" text NOT NULL,
  "tool_name" text,
  "description" text,
  "effect" text,
  "input_schema" jsonb,
  "evidence" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "needs_confirmation" text,
  "safe_to_repeat" text,
  "not_a_customer_action" boolean NOT NULL DEFAULT false,
  "reason_not_a_customer_action" text,
  "outcome" text NOT NULL,
  "problems" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "attempts" integer NOT NULL DEFAULT 0,
  "detail" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "proposal_job_operation_idx" ON "proposal" ("job_id","api_method","api_path");
CREATE TABLE IF NOT EXISTS "finding" (
  "id" text PRIMARY KEY,
  "proposal_id" text NOT NULL REFERENCES "proposal"("id") ON DELETE CASCADE,
  "level" text NOT NULL,
  "message" text NOT NULL,
  "file" text NOT NULL,
  "line" integer NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "finding_proposal_idx" ON "finding" ("proposal_id");
-- Which model drafted a job's proposals, and whether its drafts may be believed. Null: not
-- recorded, which every reader must treat as not evidence.
ALTER TABLE "job"
  ADD COLUMN IF NOT EXISTS "model_id" text,
  ADD COLUMN IF NOT EXISTS "model_grade" text CHECK ("model_grade" IN ('evidence','demo'));
-- The first answer did not fit the form, and it was asked for once more. Only demos do that.
ALTER TABLE "proposal" ADD COLUMN IF NOT EXISTS "asked_again" boolean NOT NULL DEFAULT false;

-- Step 2 of the demo plan: review. Which record a proposal became, so a decision about one is
-- a decision about the other even after the developer renames the tool.
ALTER TABLE "proposal"
  ADD COLUMN IF NOT EXISTS "capability_record_id" text REFERENCES "capability_record"("id") ON DELETE SET NULL;
-- Analyses from before the link existed. The worker copied these fields as they were, so an
-- exact match in the same project is the same draft; one that matches two records is left alone.
UPDATE "proposal" p SET "capability_record_id" = m."record_id"
FROM (
  SELECT p2."id" AS "proposal_id", min(r."id") AS "record_id"
  FROM "proposal" p2 JOIN "capability_record" r ON r."project_slug" = p2."project_slug"
    AND r."status" = 'proposed' AND r."tool_name" = p2."tool_name" AND r."api_method" = p2."api_method"
    AND r."api_path" = p2."api_path" AND r."description" = p2."description" AND r."effect" = p2."effect"
  WHERE p2."capability_record_id" IS NULL AND p2."outcome" = 'accepted'
  GROUP BY p2."id" HAVING count(*) = 1
) m WHERE m."proposal_id" = p."id";
-- Whether the draft's access was compared with the live version since its last change. Without
-- it, a tool approved after the comparison would go live without its change being flagged.
ALTER TABLE "version" ADD COLUMN IF NOT EXISTS "access_prepared" boolean NOT NULL DEFAULT false;
-- Every decision ever made. The latest one is what holds; the earlier ones are never edited.
CREATE TABLE IF NOT EXISTS "review_decision" (
  "id" text PRIMARY KEY,
  "proposal_id" text NOT NULL REFERENCES "proposal"("id") ON DELETE CASCADE,
  "decision" text NOT NULL CHECK ("decision" IN ('approve','reject')),
  "decided_by" text NOT NULL,
  "reason" text,
  "approved_tool" jsonb,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "review_decision_proposal_idx" ON "review_decision" ("proposal_id","created_at");

-- Step 3 of the demo plan: starting an analysis from the website. Which code belongs to a
-- project is set up here and never sent by the browser, or a request could name any folder
-- the worker can read. Null: no code is connected, so nothing can be analysed.
ALTER TABLE "project"
  ADD COLUMN IF NOT EXISTS "source_ref" text,
  ADD COLUMN IF NOT EXISTS "source_subpath" text,
  ADD COLUMN IF NOT EXISTS "source_policy" text;
-- A worker says here that it is alive. Without it, "waiting" and "nobody is listening" look
-- the same, and a job whose worker was killed would run for ever.
CREATE TABLE IF NOT EXISTS "worker" (
  "id" text PRIMARY KEY,
  "model_id" text NOT NULL,
  "model_grade" text NOT NULL,
  "seen_at" timestamp NOT NULL DEFAULT now()
);

-- Secret scanning that blocks. Where each possible secret is and what kind; never its value.
ALTER TABLE "source_index" ADD COLUMN IF NOT EXISTS "secrets" jsonb NOT NULL DEFAULT '[]'::jsonb;
-- What a developer said is not a secret, by a keyed hash of the value in that file. Another
-- value in the same place is asked about again.
CREATE TABLE IF NOT EXISTS "not_a_secret" (
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "file" text NOT NULL,
  "fingerprint" text NOT NULL,
  "type" text NOT NULL,
  "line" integer NOT NULL,
  "decided_by" text NOT NULL,
  "reason" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  PRIMARY KEY ("project_slug","file","fingerprint")
);

-- Who agreed that a project's code may be sent to which AI service, and to what exact words.
-- Rows are only added. The newest one counts, so another service or another text asks again.
CREATE TABLE IF NOT EXISTS "ai_consent" (
  "id" bigserial PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "notice" text NOT NULL,
  "agreed_by" text NOT NULL,
  "agreed_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "ai_consent_newest_idx" ON "ai_consent" ("project_slug","id");
-- Which service a worker sends code to. Null for a worker from before this, which cannot be agreed to.
ALTER TABLE "worker" ADD COLUMN IF NOT EXISTS "provider" text;

-- Incomplete analyses. Which operations got no answer and may be asked about again, and who asked.
-- False for older rows: nobody recorded why those had no answer.
ALTER TABLE "proposal" ADD COLUMN IF NOT EXISTS "can_retry" boolean NOT NULL DEFAULT false;
ALTER TABLE "job" ADD COLUMN IF NOT EXISTS "retried_by" text;
-- The inputs the app's code reads, which no tool for the operation may leave out.
ALTER TABLE "proposal" ADD COLUMN IF NOT EXISTS "needed_inputs" jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Routes that are in the code and could not be read: where, and why.
ALTER TABLE "source_index" ADD COLUMN IF NOT EXISTS "route_notes" jsonb NOT NULL DEFAULT '[]'::jsonb;

-- For a tool whose address has a part to fill in: the app's other addresses that a value must not
-- turn it into. Null for tools from before this, which then have to be analyzed again.
ALTER TABLE "capability_record" ADD COLUMN IF NOT EXISTS "other_addresses" jsonb;
-- Where an input is sent that the app's code does not look for in the usual place, such as
-- {"id": "query"} for a POST. Null for the others, and for tools from before this.
ALTER TABLE "capability_record" ADD COLUMN IF NOT EXISTS "input_places" jsonb;

-- Projects made on the website. Whom a customer can ask, and who entered or changed what.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "owner_contact" text;
CREATE TABLE IF NOT EXISTS "project_change" (
  "id" bigserial PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "changed_by" text NOT NULL,
  "changes" jsonb NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "project_change_newest_idx" ON "project_change" ("project_slug","id");

-- Code from GitHub. GitHub's own number of the repository, because a name can be given to another
-- one later. A job keeps its own copy, and an agreement says which repository it was for.
ALTER TABLE "project"
  ADD COLUMN IF NOT EXISTS "source_kind" text NOT NULL DEFAULT 'local-git',
  ADD COLUMN IF NOT EXISTS "source_repo" text,
  ADD COLUMN IF NOT EXISTS "source_repo_id" text;
ALTER TABLE "job"
  ADD COLUMN IF NOT EXISTS "source_repo" text,
  ADD COLUMN IF NOT EXISTS "source_repo_id" text;

-- How the app learns who the customer is. Chosen once for the app, and written into the tools of a
-- version when it is published. Null until a developer chooses, and nothing is published before.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "identity_mechanism" jsonb;
-- The part of an address that a developer lets the customer's pass fill in, such as userId.
ALTER TABLE "capability_record" ADD COLUMN IF NOT EXISTS "customer_in_address" text;
ALTER TABLE "ai_consent" ADD COLUMN IF NOT EXISTS "source_repo_id" text;

-- Whether a proposal was made since the worker reads which inputs the code needs. Without that, a
-- tool can lack one and nobody is told, so it cannot be approved. The worker writes true. An older
-- analysis counts when any of its rows holds something that only the newer worker wrote.
ALTER TABLE "proposal" ADD COLUMN IF NOT EXISTS "inputs_checked" boolean NOT NULL DEFAULT false;
UPDATE "proposal" p SET "inputs_checked" = true
WHERE NOT p."inputs_checked" AND EXISTS (
  SELECT 1 FROM "proposal" q LEFT JOIN "capability_record" r ON r."id" = q."capability_record_id"
  WHERE q."job_id" = p."job_id" AND (q."needed_inputs" <> '[]'::jsonb OR r."other_addresses" IS NOT NULL));

-- Who may use a tool, beyond named customers. No row: only the named ones, so a new tool is for
-- nobody. A denied customer (access_setting) is refused whatever is chosen here.
CREATE TABLE IF NOT EXISTS "access_rule" (
  "version_id" text NOT NULL REFERENCES "version"("id") ON DELETE CASCADE,
  "tool_name" text NOT NULL,
  "choice" text NOT NULL CHECK ("choice" IN ('groups','everyone')),
  "group_ids" text[] NOT NULL DEFAULT '{}',
  PRIMARY KEY ("version_id","tool_name")
);
-- Each saved choice, before and after, with names instead of numbers.
CREATE TABLE IF NOT EXISTS "access_rule_change" (
  "id" bigserial PRIMARY KEY,
  "version_id" text NOT NULL REFERENCES "version"("id") ON DELETE CASCADE,
  "tool_name" text NOT NULL,
  "before" jsonb,
  "after" jsonb NOT NULL,
  "changed_by" text NOT NULL,
  "reason" text,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "access_rule_change_idx" ON "access_rule_change" ("version_id","id");
-- Groups, plans and roles of an app's customers. The same for every version, and read on every call.
CREATE TABLE IF NOT EXISTS "access_group" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "kind" text NOT NULL CHECK ("kind" IN ('group','plan','role')),
  "name" text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "access_group_name_idx" ON "access_group" ("project_slug","kind",lower("name"));
CREATE TABLE IF NOT EXISTS "access_group_member" (
  "group_id" text NOT NULL REFERENCES "access_group"("id") ON DELETE CASCADE,
  "customer_id" text NOT NULL,
  PRIMARY KEY ("group_id","customer_id")
);
CREATE TABLE IF NOT EXISTS "access_group_change" (
  "id" bigserial PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "before" jsonb,
  "after" jsonb,
  "changed_by" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "access_group_change_idx" ON "access_group_change" ("project_slug","id");

-- A hash of the code of one route with all its helpers, never the code itself. Null when a part of
-- it could not be followed, or for an older analysis: then nobody can say that it is unchanged.
ALTER TABLE "proposal" ADD COLUMN IF NOT EXISTS "code_hash" text;
-- Each time a developer put the words of the live tool back on a proposed one.
CREATE TABLE IF NOT EXISTS "kept_wording" (
  "id" text PRIMARY KEY,
  "proposal_id" text NOT NULL REFERENCES "proposal"("id") ON DELETE CASCADE,
  "live_version_id" text NOT NULL REFERENCES "version"("id") ON DELETE CASCADE,
  "kept_by" text NOT NULL,
  "before" jsonb NOT NULL,
  "after" jsonb NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "kept_wording_proposal_idx" ON "kept_wording" ("proposal_id","created_at");

-- The developers who signed in. "subject" is the sign-in service's own number for an account.
CREATE TABLE IF NOT EXISTS "developer" (
  "id" text PRIMARY KEY,
  "issuer" text NOT NULL,
  "subject" text NOT NULL,
  "username" text NOT NULL,
  "name" text NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  UNIQUE ("issuer","subject")
);
-- Who is signed in now. The hash of what the browser holds, never that itself.
CREATE TABLE IF NOT EXISTS "developer_session" (
  "token_hash" text PRIMARY KEY,
  "developer_id" text NOT NULL REFERENCES "developer"("id") ON DELETE CASCADE,
  "id_token" text NOT NULL,
  "expires_at" timestamp NOT NULL
);
-- Whose project it is. Null for one from before there was a sign-in: then nobody sees it.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "owner_id" text REFERENCES "developer"("id");
CREATE INDEX IF NOT EXISTS "project_owner_idx" ON "project" ("owner_id");

-- Which GitHub account a developer proved to be theirs, by GitHub's own number for it, and the
-- repositories they could connect at that moment. Never a pass: GitHub is asked again on every use.
CREATE TABLE IF NOT EXISTS "github_connection" (
  "developer_id" text PRIMARY KEY REFERENCES "developer"("id") ON DELETE CASCADE,
  "github_user_id" text NOT NULL,
  "login" text NOT NULL,
  "repositories" jsonb NOT NULL,
  "connected_at" timestamp NOT NULL DEFAULT now()
);

-- Where an app's customers sign in: {issuer, clientId, idField}. Null until the developer enters it.
ALTER TABLE "project" ADD COLUMN IF NOT EXISTS "customer_login" jsonb;
-- A customer let one assistant use one app. Looked at on every call, so ending it counts at once.
CREATE TABLE IF NOT EXISTS "assistant_connection" (
  "id" text PRIMARY KEY,
  "project_slug" text NOT NULL REFERENCES "project"("slug") ON DELETE CASCADE,
  "customer_id" text NOT NULL,
  "client_id" text NOT NULL,
  "client_name" text NOT NULL,
  -- The website that vouches for the name. Null when the assistant chose it itself.
  "vouched_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "last_used_at" timestamptz NOT NULL DEFAULT now(),
  "expires_at" timestamptz NOT NULL,
  "ended_at" timestamptz,
  "ended_by" text
);
CREATE INDEX IF NOT EXISTS "assistant_connection_idx" ON "assistant_connection" ("project_slug","created_at");
-- What the customers' sign-in service remembers. Hashes of what others hold, never that itself.
CREATE TABLE IF NOT EXISTS "sign_in_store" (
  "model" text NOT NULL,
  "id_hash" text NOT NULL,
  "payload" jsonb NOT NULL,
  "grant_id" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "expires_at" timestamptz,
  "consumed_at" timestamptz,
  PRIMARY KEY ("model","id_hash")
);
CREATE INDEX IF NOT EXISTS "sign_in_store_grant_idx" ON "sign_in_store" ("grant_id");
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
