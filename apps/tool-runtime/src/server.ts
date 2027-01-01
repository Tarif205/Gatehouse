/**
 * The tool runtime: our one shared MCP server.
 *
 * Three layers (04 section 5):
 *   1  MCP SDK      connection, message format, initialize
 *   2  front door   which app from /:app, check the pass
 *   3  handlers     list tools (from live records) / call a tool (five checks -> app -> record)
 *
 * There is no tool-specific code in this file. Tool name, description, inputs, method,
 * path and identity all come from capability records in PostgreSQL. The same code serves
 * every app, in every industry (blueprint section 3).
 */

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  acceptedContent,
  createMcpHandler,
  fromJsonSchema,
  inputRequired,
  McpServer,
} from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import {
  appOfLink,
  type CheckOutcome,
  customerSignInUrl,
  mcpLink,
  REQUEST_ID_META_KEY,
  resolvePort,
  startListening,
} from "@packages/shared";
import { z } from "zod";
import { startAbandonedCheck } from "./abandoned-check.js";
import { type AppCallResult, appCallTimeoutMs, callApp, positive } from "./app-caller.js";
import {
  BUILT_IN_META,
  builtInDescription,
  builtInName,
  hasAccessMessage,
  noAccessMessage,
} from "./check-my-access.js";
import {
  type ConfirmationPayload,
  checkConfirmation,
  checkDecision,
  confirmationMessage,
  databaseErrorCode,
  earlierAttemptMessage,
  makeConfirmationCodec,
  newConfirmationPayload,
  spendConfirmation,
} from "./confirmation.js";
import { type Db, makeDb } from "./db/client.js";
import { runFiveChecks } from "./five-checks.js";
import { identityJwks } from "./identity-token.js";
import { loadRecordProtection } from "./record-protection.js";
import { type ActionOutcome, saveActionRecord } from "./recorder.js";
import {
  beginAction,
  type HeldClaim,
  type RepeatDecision,
  settleAction,
  settlementFor,
  unresolvedMessage,
} from "./repeat-guard.js";
import {
  lookUpRequestId,
  REQUEST_ID_DETAIL,
  type RequestIdCheck,
  type RequestIdRefusal,
  readRequestId,
  requestIdRefusal,
  takeRequestId,
} from "./request-id.js";
import { startRetention } from "./retention.js";
import { type PassCheck, signedInPass } from "./sign-in-check.js";
import { isAllowedNow, loadLiveTools, loadLiveVersion, loadProject } from "./tool-loader.js";
import { getAppKey } from "./vault.js";

const jsonSchemaValidator = new AjvJsonSchemaValidator();

/** Just the parts of the SDK's tool context we read. */
type ToolCallContext = {
  mcpReq?: {
    _meta?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState?: <T>() => T | undefined;
  };
};

/** The key our confirmation elicitation is filed under, on the way out and back. */
const CONFIRM_KEY = "confirm";

/** The only answer we accept. Anything else - declined, cancelled, absent - is not a yes. */
const yesNoSchema = z.object({ confirm: z.boolean() });

/** The question about an earlier attempt nobody knows the outcome of, and its two answers. */
const EARLIER_KEY = "earlier";
const choiceSchema = z.object({ choice: z.enum(["already_happened", "run_again"]) });

/** How long a request waits for the same action already on its way. Capped by nothing else. */
function inProgressWaitMs(): number {
  return positive(process.env.IN_PROGRESS_WAIT_MS, 5_000);
}
const IN_PROGRESS_POLL_MS = 100;

/**
 * Has this client said it can put a question to the person? One that cannot gets the plain
 * refusal instead of a protocol error, so the customer at least learns what to go and check.
 */
function canAskThePerson(ctx: ToolCallContext): boolean {
  const can = ctx.mcpReq?.envelope?.["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: unknown }
    | undefined;
  return typeof can?.elicitation === "object" && can.elicitation !== null;
}

/** One reading of what came back, for the record and for the claim. */
function readResult(r: AppCallResult): { outcome: ActionOutcome; detail: string; notSent: boolean } {
  switch (r.kind) {
    case "success":
    case "app_error":
      return { outcome: r.kind, detail: `status ${r.status}`, notSent: false };
    case "outcome_unknown":
      return { outcome: "outcome_unknown", detail: r.detail, notSent: false };
    case "unavailable":
      return { outcome: "unavailable", detail: r.detail, notSent: true };
    case "identity_unavailable":
      return { outcome: "refused", detail: r.detail, notSent: true };
  }
}

/** `checkPass` is given by whoever starts it. The product gives one thing only: see the end of this file. */
export function createRuntime({ db, checkPass }: { db: Db; checkPass: PassCheck }) {
  /** Builds a fresh MCP server for one request, holding only what this customer may use. */
  const handler = createMcpHandler(async (ctx) => {
    const appSlug = String(ctx.authInfo?.extra?.appSlug ?? "");
    const customerId = String(ctx.authInfo?.extra?.customerId ?? "");
    const customerToken = ctx.authInfo?.extra?.appToken as string | undefined; // only used by identity mode B

    // Sealed state for confirmations (slice 6). Verification runs BEFORE our handler, so
    // a tampered, expired, or someone-else's confirmation never reaches it.
    const stateCodec = await makeConfirmationCodec(customerId);
    const server = new McpServer(
      { name: "tool-runtime", version: "0.1.0" },
      { requestState: { verify: stateCodec.verify } },
    );
    const project = await loadProject(db, appSlug);
    const version = project ? await loadLiveVersion(db, appSlug) : undefined;
    const records = project ? await loadLiveTools(db, appSlug) : [];

    // EVERY live tool is REGISTERED, and the list is FILTERED separately (see below).
    //
    // Both are needed and they pull in opposite directions:
    //  - blueprint C5 wants the list to show only what this customer may use;
    //  - CLAUDE.md wants a clear refusal and an action record for EVERY attempt.
    //
    // Simply not registering a tool satisfies the first and breaks the second: the SDK
    // answers tools/call with "Tool X not found" before our handler runs, so the attempt
    // leaves no trace. The SDK's own `enabled` flag has the same hole - it answers
    // "Tool X disabled" from the same place. So we register everything, which keeps
    // tools/call reaching the five checks, and replace the tools/list handler instead.
    for (const record of records) {
      server.registerTool(
        record.toolName,
        {
          description: record.description,
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            record.inputSchema as never,
            jsonSchemaValidator,
          ),
        },
        async (inputs: Record<string, unknown>, ctx2: ToolCallContext) => {
          const args = inputs ?? {};
          // Blueprint 13.1 layer 1: the agent app marks a repeat with the same id. When it
          // sends none we make one, so every action record still carries one - it just
          // cannot match a repeat the client never marked. One in the wrong format is refused
          // below, and the record of that carries ours, because theirs could say anything.
          const { sent: sentRequestId, badFormat } = readRequestId(ctx2.mcpReq?._meta?.[REQUEST_ID_META_KEY]);
          const requestId = sentRequestId ?? randomUUID();

          // Without both keys this attempt could not be recorded safely, and finding that out
          // after the app has acted is too late. So refuse now, like any other broken set-up.
          const loaded = await loadRecordProtection();
          if (!loaded.ok) {
            await saveActionRecord(
              db,
              {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                versionId: version?.id ?? null,
                checks: [
                  { check: "pass_valid", passed: true },
                  { check: "tool_live", passed: false, reason: `records unprotected: ${loaded.reason}` },
                ],
                outcome: "refused",
                detail: loaded.reason,
                appCalled: false,
                requestId,
                safeToRepeat: record.safeToRepeat,
              },
              null,
            );
            return {
              isError: true,
              content: [
                { type: "text" as const, text: "That tool is not set up correctly, so it cannot be used." },
              ],
            };
          }
          const { protection } = loaded;
          const fingerprint = protection.fingerprint(
            { projectSlug: appSlug, customerId, toolName: record.toolName },
            args,
          );
          const record4 = {
            requestId,
            inputsFingerprint: fingerprint,
            safeToRepeat: record.safeToRepeat,
          };

          // An ID we made up has never been used, so there is nothing to look up or keep.
          const idUse = sentRequestId && {
            projectSlug: appSlug,
            customerId,
            requestId: sentRequestId,
            toolName: record.toolName,
            inputsFingerprint: fingerprint,
            inputsFingerprintKeyId: protection.fingerprintKeyId,
          };
          const checkRequestId = async (
            how: typeof lookUpRequestId,
          ): Promise<RequestIdCheck | RequestIdRefusal> =>
            badFormat ? "bad_format" : idUse ? await how(db, idUse) : "same_request";
          const refuseRequestId = async (why: RequestIdRefusal, checks: CheckOutcome[]) => {
            await saveActionRecord(
              db,
              {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                versionId: version?.id ?? null,
                checks,
                outcome: "refused",
                detail: REQUEST_ID_DETAIL[why],
                appCalled: false,
                ...record4,
              },
              protection,
            );
            return {
              isError: true,
              content: [{ type: "text" as const, text: requestIdRefusal(why, project?.name ?? "the app") }],
            };
          };

          // Reading what the client sent is cheap and tells nobody anything, so it happens
          // before the checks. ASKING the person must not: a question would confirm the
          // tool exists and the inputs are valid to someone who may not be allowed at all.
          // So check 5 still runs last, and only a check-5 failure turns into a question.
          const verifiedState = ctx2.mcpReq?.requestState?.<ConfirmationPayload>();
          const confirmationOutcome = record.needsConfirmation
            ? checkConfirmation({
                verifiedState,
                answeredYes: acceptedContent(ctx2.mcpReq?.inputResponses, CONFIRM_KEY, yesNoSchema)?.confirm,
                projectSlug: appSlug,
                toolName: record.toolName,
                fingerprint,
              })
            : undefined;

          // "Run it again" is a yes to exactly this action, given with more warning than the
          // usual question. The reverse is not true: a usual yes never means "again".
          const decision = checkDecision({
            verifiedState,
            choice: acceptedContent(ctx2.mcpReq?.inputResponses, EARLIER_KEY, choiceSchema)?.choice,
            projectSlug: appSlug,
            toolName: record.toolName,
            fingerprint,
          });

          const checked = await runFiveChecks({
            db,
            record,
            customerId,
            inputs: args,
            confirmationGiven: confirmationOutcome?.kind === "confirmed" || decision.kind === "decided",
          });

          if (!checked.ok) {
            // Allowed, and only waiting for a yes: do not ask a person to confirm something
            // that will be refused whatever they answer.
            if (checked.checks.find((c) => !c.passed)?.check === "confirmation") {
              const id = await checkRequestId(lookUpRequestId);
              if (id !== "same_request") return await refuseRequestId(id, checked.checks);
            }
            await saveActionRecord(
              db,
              {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                versionId: version?.id ?? null,
                checks: checked.checks,
                outcome: "refused",
                // When check 5 is the one that failed, the confirmation step knows more than
                // "needs confirmation": that one was forged, expired, for another action, or
                // for another person. The record keeps that reason, not the generic text.
                detail:
                  confirmationOutcome?.kind === "invalid" ? confirmationOutcome.reason : checked.refusal,
                appCalled: false, // the app is never called when a check says no
                ...record4,
              },
              protection,
            );
            // A failing check 5 is not a dead end: it is the moment to put the action to
            // the person. Every other failure stays a plain refusal.
            const failed = checked.checks.find((c) => !c.passed);
            if (failed?.check === "confirmation" && record.needsConfirmation) {
              const payload = newConfirmationPayload({
                projectSlug: appSlug,
                toolName: record.toolName,
                fingerprint,
              });
              // An invalid confirmation is not the same as a missing one: say what is wrong
              // and ask again for THIS action, rather than acting or failing silently.
              const preface =
                confirmationOutcome?.kind === "invalid" ? `${confirmationOutcome.reason}\n\n` : "";
              return inputRequired({
                inputRequests: {
                  [CONFIRM_KEY]: inputRequired.elicit({
                    message:
                      preface +
                      confirmationMessage({
                        effect: record.effect,
                        appName: project?.name ?? appSlug,
                        inputs: args,
                      }),
                    requestedSchema: {
                      type: "object",
                      properties: {
                        confirm: { type: "boolean", title: "Yes, do this", default: false },
                      },
                      required: ["confirm"],
                    },
                  }),
                },
                requestState: await stateCodec.mint(payload, ctx2 as never),
              }) as never;
            }
            return { isError: true, content: [{ type: "text" as const, text: checked.refusal }] };
          }

          // From here on this ID means this request, whatever becomes of it.
          const id = await checkRequestId(takeRequestId);
          if (id !== "same_request") return await refuseRequestId(id, checked.checks);

          // Confirmed. Spend it, so the same yes cannot be used a second time.
          if (record.needsConfirmation && confirmationOutcome?.kind === "confirmed") {
            const spent = await spendConfirmation(db, {
              nonce: confirmationOutcome.nonce,
              projectSlug: appSlug,
              customerId,
              toolName: record.toolName,
            });
            if (!spent.ok) {
              await saveActionRecord(
                db,
                {
                  projectSlug: appSlug,
                  customerId,
                  toolName: record.toolName,
                  versionId: version?.id ?? null,
                  checks: [
                    ...checked.checks.slice(0, -1),
                    { check: "confirmation" as const, passed: false, reason: spent.reason },
                  ],
                  outcome: "refused",
                  detail: spent.reason,
                  appCalled: false,
                  ...record4,
                },
                protection,
              );
              return { isError: true, content: [{ type: "text" as const, text: spent.reason }] };
            }
          }

          // All five checks said yes. From here on the action may happen, so everything below
          // is about it happening once.
          const say = (text: string, isError = true) => ({
            ...(isError ? { isError } : {}),
            content: [{ type: "text" as const, text }],
          });
          const attempt = {
            projectSlug: appSlug,
            customerId,
            toolName: record.toolName,
            versionId: version?.id ?? null,
            checks: checked.checks,
            ...record4,
          };
          /** Writes down an attempt that sent nothing. */
          const recordUnsent = (
            outcome: "refused" | "repeat" | "outcome_unknown",
            detail: string,
            claimId: string | null,
          ) => saveActionRecord(db, { ...attempt, outcome, detail, appCalled: false, claimId }, protection);
          const appName = project!.name;

          // Fetched before anything is claimed: failing to read it must not look like an
          // action that may have happened.
          const appKey = await getAppKey(project!.appKeySecretName);

          let held: HeldClaim | undefined;
          let ranAgain = false;
          if (!record.safeToRepeat) {
            const begin = (waitedFor?: string) =>
              beginAction(db, {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                record,
                versionId: attempt.versionId,
                checks: checked.checks,
                requestId,
                fingerprint,
                fingerprintKeyId: protection.fingerprintKeyId,
                answerLimitMs: appCallTimeoutMs(),
                decision: decision.kind === "decided" ? decision : undefined,
                waitedFor,
              });
            let next: RepeatDecision;
            try {
              next = await begin();
              // The same action is on its way. Wait a little, so this one can have its answer.
              const waitUntil = Date.now() + inProgressWaitMs();
              while (next.kind === "in_progress" && Date.now() < waitUntil) {
                await sleep(IN_PROGRESS_POLL_MS);
                next = await begin(next.claimId);
              }
            } catch (err) {
              // It could not be claimed, so it is not sent. The database's own message names
              // columns and values, so it goes nowhere.
              console.error(`[tool-runtime] could not claim an action: ${databaseErrorCode(err)}`);
              return say("That could not be recorded safely, so it was not sent. Nothing was changed.");
            }

            switch (next.kind) {
              case "in_progress":
                await recordUnsent("refused", "the same action is still in progress", next.claimId);
                return say(
                  `That is still in progress in ${appName}, so it was not sent again. Please ask again in a moment.`,
                );
              case "decision_used":
                await recordUnsent("refused", "that decision had already been used", null);
                return say("That choice has already been used, so nothing was sent. Please ask again.");
              case "already_happened":
                await recordUnsent("repeat", "a person said it had already happened", next.claimId);
                return say(
                  JSON.stringify({
                    alreadyDone: true,
                    note: `You told us this had already happened in ${appName}, so nothing was sent.`,
                  }),
                  false,
                );
              case "already_done": {
                // It was done, whether or not its answer can still be opened. An unreadable one
                // (a rotated key, a changed row) must never turn into acting a second time.
                const { answer } = next;
                const saved = !answer
                  ? ({ ok: false, reason: "its record has been removed" } as const)
                  : answer.result === null && answer.resultSavedAt
                    ? ({ ok: false, reason: "it was deleted when its time was up" } as const)
                    : protection.open(answer, answer.result, answer.resultKeyId);
                // The answer is not copied into this attempt's record: a copy would start its
                // own 24 hours, and the first record is the only one ever read.
                await recordUnsent(
                  "repeat",
                  `matched an earlier attempt by ${next.because}` +
                    (saved.ok ? "" : `; its saved answer could not be opened: ${saved.reason}`),
                  next.claimId,
                );
                // Say that it is the earlier answer, so neither the customer nor the assistant
                // reads it as a second action having happened.
                return say(
                  JSON.stringify(
                    saved.ok
                      ? {
                          alreadyDone: true,
                          note: "This was already done a moment ago; this is that same result, not a new one.",
                          result: saved.value,
                        }
                      : {
                          alreadyDone: true,
                          note: `This was already done, so it was not done again, but its result can no longer be shown here. Please check in ${appName}.`,
                        },
                  ),
                  false,
                );
              }
              case "ask": {
                // Sent once, never answered. Guess nothing: a person has to say.
                const { earlier } = next;
                const same = earlier.length === 1 && earlier[0]?.sameInputs ? earlier[0].id : null;
                await recordUnsent(
                  "outcome_unknown",
                  "an earlier attempt is unresolved, so nothing was sent" +
                    (decision.kind === "invalid" ? `; ${decision.reason}` : ""),
                  same,
                );
                if (!canAskThePerson(ctx2)) return say(unresolvedMessage(appName));
                const preface = decision.kind === "invalid" ? `${decision.reason}\n\n` : "";
                return inputRequired({
                  inputRequests: {
                    [EARLIER_KEY]: inputRequired.elicit({
                      message:
                        preface +
                        earlierAttemptMessage({ effect: record.effect, appName, inputs: args, earlier }),
                      requestedSchema: {
                        type: "object",
                        properties: {
                          choice: {
                            type: "string",
                            title: "What did you find?",
                            oneOf: [
                              { const: "already_happened", title: "It already happened" },
                              { const: "run_again", title: "Run it again" },
                            ],
                          },
                        },
                        required: ["choice"],
                      },
                    }),
                  },
                  requestState: await stateCodec.mint(
                    newConfirmationPayload({
                      projectSlug: appSlug,
                      toolName: record.toolName,
                      fingerprint,
                      decides: earlier.map((e) => e.id),
                    }),
                    ctx2 as never,
                  ),
                }) as never;
              }
              case "send":
                held = next.claim;
                ranAgain = next.because === "run_again";
            }
          }

          const result = await callApp({
            project: project!,
            record,
            appKey,
            customerId,
            customerToken,
            identity: checked.identity,
            idempotencyKey: held?.idempotencyKey ?? randomUUID(),
            inputs: args,
          });

          const read = readResult(result);
          const status = held ? settlementFor(read.notSent ? "not_sent" : read.outcome, held.attempt) : null;
          // A re-send that was refused leaves the question open, and that is the outcome.
          const outcome = status === "unknown" ? "outcome_unknown" : read.outcome;
          const saved = {
            ...attempt,
            outcome,
            detail:
              read.detail +
              (held && held.attempt > 1 ? `; re-sent with the original key, send ${held.attempt}` : "") +
              (ranAgain ? "; run again, as the customer chose" : ""),
            // Identity failures happen before anything is sent, so the app was not called.
            appCalled: result.kind !== "identity_unavailable",
            // Saved so a repeat can be answered without acting again.
            result: result.kind === "success" ? result.body : null,
          };
          if (!held || !status) {
            await saveActionRecord(db, saved, protection);
          } else {
            const claim = held;
            try {
              await settleAction(db, claim, status, saved, protection);
            } catch (err) {
              // The app has answered, so the customer gets that answer. The claim stays open,
              // which is the safe way to be wrong: the next attempt will ask.
              console.error(`[tool-runtime] could not settle claim ${claim.id}: ${databaseErrorCode(err)}`);
            }
            if (result.kind === "outcome_unknown" && result.late) {
              // Still listening. If an answer comes it settles this claim, unless a person has
              // decided or it has been re-sent. The customer has gone, so this is only a record.
              void result.late
                .then(async (late) => {
                  const end = readResult(late);
                  const settles = settlementFor(end.notSent ? "not_sent" : end.outcome, claim.attempt);
                  if (settles === "unknown") return;
                  await settleAction(
                    db,
                    claim,
                    settles,
                    {
                      ...attempt,
                      outcome: end.outcome,
                      detail: `late answer: ${end.detail}`,
                      appCalled: true,
                      result: late.kind === "success" ? late.body : null,
                    },
                    protection,
                  );
                })
                .catch((err) =>
                  console.error(
                    `[tool-runtime] could not save a late answer for claim ${claim.id}: ${databaseErrorCode(err)}`,
                  ),
                );
            }
          }

          // "Nothing was changed" would be a claim we cannot make (blueprint 13, rule 4).
          if (outcome === "outcome_unknown") return say(unresolvedMessage(appName));
          switch (result.kind) {
            // The app's own result is returned as it is - including its refusals (C8).
            case "success":
              return say(JSON.stringify(result.body), false);
            case "app_error":
              return say(JSON.stringify(result.body));
            case "identity_unavailable":
              return say("That tool is not set up correctly, so it cannot be used.");
            default:
              return say(`${appName} is unavailable. Nothing was changed.`);
          }
        },
      );
    }

    const usableNow = async () => {
      const usable = [];
      for (const record of records) {
        if (await isAllowedNow(db, record.versionId, customerId, record.toolName)) usable.push(record);
      }
      return usable;
    };

    // For a customer who may use nothing. Registered for everyone, because an assistant can call it
    // from a list it read before access was given; only listed when there is nothing else to list.
    const builtIn = builtInName(records.map((r) => r.toolName));
    if (project) {
      server.registerTool(
        builtIn,
        {
          description: builtInDescription(project.name),
          inputSchema: fromJsonSchema<Record<string, unknown>>(
            { type: "object" } as never,
            jsonSchemaValidator,
          ),
        },
        async () => {
          const allowed = (await usableNow()).length > 0;
          const text = allowed ? hasAccessMessage(project.name) : noAccessMessage(project);
          // Written down like every attempt, so the developer sees who is waiting for access.
          await saveActionRecord(
            db,
            {
              projectSlug: appSlug,
              customerId,
              toolName: builtIn,
              versionId: version?.id ?? null,
              checks: [
                { check: "pass_valid", passed: true },
                allowed
                  ? { check: "customer_allowed", passed: true }
                  : { check: "customer_allowed", passed: false, reason: "no access to any tool yet" },
              ],
              outcome: allowed ? "success" : "refused",
              detail: allowed ? "asked about access, and has it" : "asked about access, and has none yet",
              appCalled: false,
              requestId: randomUUID(),
              safeToRepeat: true,
            },
            null,
          );
          return { content: [{ type: "text" as const, text }] };
        },
      );
    }

    // Blueprint C5: the list shows only what this customer is allowed RIGHT NOW, read
    // fresh like check 3. Registering the tool above is what keeps a call to a tool that
    // is NOT in this list arriving at the five checks, so it is refused in words and
    // written to an action record rather than vanishing as a protocol error.
    //
    // This replaces the handler the SDK installed when the first tool was registered.
    // `setRequestHandler` overwrites by design; `assertCanSetRequestHandler` is a separate
    // opt-in guard the SDK uses internally, and we are deliberately not using it.
    server.server.setRequestHandler("tools/list", async () => {
      const tools = (await usableNow()).map((record) => ({
        name: record.toolName,
        description: record.description,
        // The record's own JSON Schema, which is what the SDK would have emitted.
        inputSchema: record.inputSchema as { [k: string]: unknown; type: "object" },
      }));
      if (tools.length > 0 || !project) return { tools };
      return {
        tools: [
          {
            name: builtIn,
            description: builtInDescription(project.name),
            inputSchema: { type: "object" as const, properties: {} },
            annotations: { readOnlyHint: true, openWorldHint: false },
            _meta: BUILT_IN_META,
          },
        ],
      };
    });

    return server;
  });

  /** Layer 2: the front door. Reads the app from the link, checks the pass, then hands over. */
  async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const appSlug = url.pathname.split("/").filter(Boolean)[0] ?? "";

    if (url.pathname === "/health") return new Response("ok", { status: 200 });

    // Tells assistants where to sign in, before they have a pass (MCP authorization rules).
    const about = url.pathname.slice(1).split("/");
    if (about[0] === ".well-known" && about[1] === "oauth-protected-resource" && about.length === 3) {
      const resource = mcpLink(about[2] ?? "");
      if (!appOfLink(resource)) return new Response("not found", { status: 404 });
      return Response.json({
        resource,
        authorization_servers: [customerSignInUrl()],
        scopes_supported: ["tools"],
        bearer_methods_supported: ["header"],
      });
    }

    // Our public key, so an app can verify a mode A identity token (03 section 13).
    if (url.pathname === "/.well-known/jwks.json") {
      try {
        return Response.json(await identityJwks(), {
          headers: { "cache-control": "public, max-age=300" },
        });
      } catch {
        // No key configured. Say so plainly rather than serve an empty key set, which
        // an app could mistake for "this platform signs nothing".
        return Response.json({ error: "no identity signing key configured" }, { status: 503 });
      }
    }

    if (!appSlug) return new Response("not found", { status: 404 });

    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const pass = await checkPass(token, appSlug);
    if (!pass.ok) {
      // "These tools are private, sign in first" (C2).
      const where = new URL(`/.well-known/oauth-protected-resource/${appSlug}`, mcpLink(""));
      return Response.json(
        { error: "unauthorized", reason: pass.reason },
        {
          status: 401,
          headers: {
            "www-authenticate": `Bearer ${token ? 'error="invalid_token", ' : ""}resource_metadata="${where.href}"`,
          },
        },
      );
    }

    return await handler.fetch(req, {
      authInfo: {
        token: token!,
        clientId: "mcp-client",
        scopes: [],
        extra: { appSlug, customerId: pass.customer.id, appToken: pass.appToken },
      },
    });
  }

  return { fetchHandler, close: () => handler.close() };
}

/** Node http -> web standard Request, so the SDK's fetch face can serve it. */
export function buildNodeServer(fetchHandler: (r: Request) => Promise<Response>) {
  const server = createServer(async (req, res) => {
    const url = `http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const one of v) headers.append(k, one);
    }

    const request = new Request(url, {
      method: req.method,
      headers,
      body,
      duplex: "half",
    } as unknown as RequestInit);

    const response = await fetchHandler(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(response.body ? Buffer.from(await response.arrayBuffer()) : undefined);
  });
  return server;
}

/** Starts the runtime, saying clearly what went wrong if the port will not open. */
export async function listen(port: number, fetchHandler: (r: Request) => Promise<Response>) {
  return await startListening(buildNodeServer(fetchHandler), {
    port,
    envName: "TOOL_RUNTIME_PORT",
    label: "tool-runtime",
    onReady: (p) => console.log(`[tool-runtime] listening on http://localhost:${p}`),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { port, from } = resolvePort({ fallbackEnvName: "TOOL_RUNTIME_PORT", default: 8420 });
  console.log(`[tool-runtime] port ${port} (from ${from})`);
  const { db } = makeDb();
  const { fetchHandler } = createRuntime({ db, checkPass: signedInPass(db) });
  startAbandonedCheck(db);
  startRetention(db);
  try {
    await listen(port, fetchHandler);
  } catch (err) {
    console.error(`\n${(err as Error).message}\n`);
    process.exit(1);
  }
}

export { randomUUID };
