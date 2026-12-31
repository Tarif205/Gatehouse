/**
 * The five checks, in the order blueprint section 12 fixes them:
 *   1 pass valid  2 tool live  3 customer allowed right now  4 inputs correct  5 confirmation
 *
 * Any "no" produces a clear refusal AND THE APP IS NEVER CALLED
 * (CLAUDE.md, "Rules that must never be broken").
 *
 * Check 1 happens at the front door before this runs, because the pass decides who the
 * customer is; its outcome is passed in so the action record carries all five results.
 */
import { Ajv } from "@modelcontextprotocol/server/validators/ajv";
import {
  type CheckOutcome,
  customerInAddress,
  FORBIDDEN_INPUT_FIELDS,
  fillAddress,
  type IdentityMechanism,
  pathParameters,
  resolveIdentityMechanism,
} from "@packages/shared";
import addFormats from "ajv-formats";
import type { Db } from "./db/client.js";
import { isAllowedNow, type LiveTool } from "./tool-loader.js";

const ajv = new Ajv({ allErrors: true, strict: false });
// @ts-expect-error ajv-formats ships CJS-shaped typings
addFormats(ajv);

export type FiveChecksResult =
  /** On a pass the resolved identity mechanism travels with the result, so the caller
   *  cannot build a request without one having been checked first. */
  | { ok: true; checks: CheckOutcome[]; identity: IdentityMechanism }
  | { ok: false; checks: CheckOutcome[]; refusal: string };

export async function runFiveChecks(args: {
  db: Db;
  record: LiveTool | undefined;
  customerId: string;
  inputs: Record<string, unknown>;
  confirmationGiven?: boolean;
}): Promise<FiveChecksResult> {
  const { db, record, customerId, inputs } = args;
  const checks: CheckOutcome[] = [{ check: "pass_valid", passed: true }];

  const stop = (check: CheckOutcome, refusal: string): FiveChecksResult => {
    checks.push(check);
    return { ok: false, checks, refusal };
  };

  // --- 2. tool live --------------------------------------------------------
  if (!record) {
    return stop(
      { check: "tool_live", passed: false, reason: "tool is not in the live version" },
      "That tool is not available.",
    );
  }
  if (record.connectionType !== "http") {
    // Phase 2 (blueprint section 16) is not implemented. Fail closed, never guess.
    return stop(
      { check: "tool_live", passed: false, reason: `connection type ${record.connectionType} not supported` },
      "That tool cannot be called yet.",
    );
  }
  // Identity must be usable HERE, before anything is built, so a bad setting can never
  // reach the app. In production a missing, unreadable or dev-only setting is refused and
  // never falls back to a plain header (03 section 13).
  const identity = resolveIdentityMechanism(record.identityMechanism, {
    production: process.env.NODE_ENV === "production",
  });
  if (!identity.ok) {
    return stop(
      { check: "tool_live", passed: false, reason: `identity mechanism unusable: ${identity.reason}` },
      "That tool is not set up correctly, so it cannot be used.",
    );
  }
  if (pathParameters(record.apiPath).length > 0 && !record.otherAddresses) {
    return stop(
      { check: "tool_live", passed: false, reason: "the app's other addresses are not known for this tool" },
      "That tool is not set up correctly, so it cannot be used.",
    );
  }
  // An address that says who the customer is needs a developer's word that the pass may fill it in.
  const who = customerInAddress(record.apiPath);
  if (who.refused || who.name !== (record.customerInAddress ?? null)) {
    return stop(
      { check: "tool_live", passed: false, reason: who.refused ?? "filling in from the pass is not set up" },
      "That tool is not set up correctly, so it cannot be used.",
    );
  }
  checks.push({ check: "tool_live", passed: true });

  // --- 3. customer allowed right now (read fresh) --------------------------
  const allowed = await isAllowedNow(db, record.versionId, customerId, record.toolName);
  if (!allowed) {
    return stop(
      { check: "customer_allowed", passed: false, reason: "no current permission for this tool" },
      "You do not have permission to use that tool.",
    );
  }
  checks.push({ check: "customer_allowed", passed: true });

  // --- 4. inputs correct; identity is never an input ------------------------
  const smuggled: string[] = FORBIDDEN_INPUT_FIELDS.filter((f) => Object.hasOwn(inputs, f));
  const fromPass = who.name;
  if (fromPass && Object.keys(inputs).some((k) => k.toLowerCase() === fromPass.toLowerCase())) {
    smuggled.push(fromPass);
  }
  if (smuggled.length > 0) {
    return stop(
      {
        check: "inputs_correct",
        passed: false,
        reason: `identity may not be an input: ${smuggled.join(", ")}`,
      },
      "Identity cannot be supplied as an input; it comes from your sign-in.",
    );
  }
  const validate = ajv.compile(record.inputSchema as object);
  if (!validate(inputs)) {
    // schemaPath, not instancePath: this text is stored in the action record, and an
    // instance path can contain a key the customer typed. A schema path is the developer's.
    const why = (validate.errors ?? []).map((e) => `${e.schemaPath} ${e.message}`).join("; ");
    return stop(
      { check: "inputs_correct", passed: false, reason: why },
      `Those inputs are not valid: ${why}`,
    );
  }
  const filled = fillAddress(record.apiPath, inputs, record.otherAddresses, {
    name: record.customerInAddress,
    customerId,
  });
  if (!filled.ok) {
    return stop(
      { check: "inputs_correct", passed: false, reason: `the address: ${filled.reason}` },
      `Those inputs are not valid: ${filled.reason}`,
    );
  }
  checks.push({ check: "inputs_correct", passed: true });

  // --- 5. confirmation, if the record requires it ---------------------------
  if (record.needsConfirmation && !args.confirmationGiven) {
    return stop(
      { check: "confirmation", passed: false, reason: "confirmation required and not given" },
      "That action needs your confirmation first.",
    );
  }
  checks.push({ check: "confirmation", passed: true });

  return { ok: true, checks, identity: identity.mechanism };
}
