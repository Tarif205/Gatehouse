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
import { pathToFileURL } from "node:url";
import {
  acceptedContent,
  createMcpHandler,
  fromJsonSchema,
  inputRequired,
  McpServer,
} from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { REQUEST_ID_META_KEY, resolvePort, startListening } from "@packages/shared";
import { z } from "zod";
import { callApp } from "./app-caller.js";
import {
  type ConfirmationPayload,
  checkConfirmation,
  confirmationMessage,
  makeConfirmationCodec,
  newConfirmationPayload,
  spendConfirmation,
} from "./confirmation.js";
import { makeDb } from "./db/client.js";
import { runFiveChecks } from "./five-checks.js";
import { identityJwks } from "./identity-token.js";
import { loadRecordProtection } from "./record-protection.js";
import { saveActionRecord } from "./recorder.js";
import { checkForRepeat, unresolvedMessage } from "./repeat-guard.js";
import { checkPass } from "./sign-in-check.js";
import { isAllowedNow, loadLiveTools, loadLiveVersion, loadProject } from "./tool-loader.js";
import { getAppKey } from "./vault.js";

const jsonSchemaValidator = new AjvJsonSchemaValidator();

/** Just the parts of the SDK's tool context we read. */
type ToolCallContext = {
  mcpReq?: {
    _meta?: Record<string, unknown>;
    inputResponses?: Record<string, unknown>;
    requestState?: <T>() => T | undefined;
  };
};

/** The key our confirmation elicitation is filed under, on the way out and back. */
const CONFIRM_KEY = "confirm";

/** The only answer we accept. Anything else - declined, cancelled, absent - is not a yes. */
const yesNoSchema = z.object({ confirm: z.boolean() });

/**
 * The request ID the agent app sent, if it sent one (blueprint 13.1 layer 1).
 * Anything that is not a non-empty string is treated as absent rather than coerced.
 */
function readRequestId(ctx: ToolCallContext): string | undefined {
  const value = ctx?.mcpReq?._meta?.[REQUEST_ID_META_KEY];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function createRuntime(deps = { db: makeDb().db }) {
  const { db } = deps;

  /** Builds a fresh MCP server for one request, holding only what this customer may use. */
  const handler = createMcpHandler(async (ctx) => {
    const appSlug = String(ctx.authInfo?.extra?.appSlug ?? "");
    const customerId = String(ctx.authInfo?.extra?.customerId ?? "");
    const customerToken = ctx.authInfo?.token; // only used by identity mode B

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
          // cannot match a repeat the client never marked.
          const requestId = readRequestId(ctx2) ?? randomUUID();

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

          // Reading what the client sent is cheap and tells nobody anything, so it happens
          // before the checks. ASKING the person must not: a question would confirm the
          // tool exists and the inputs are valid to someone who may not be allowed at all.
          // So check 5 still runs last, and only a check-5 failure turns into a question.
          const confirmationOutcome = record.needsConfirmation
            ? checkConfirmation({
                verifiedState: ctx2.mcpReq?.requestState?.<ConfirmationPayload>(),
                answeredYes: acceptedContent(ctx2.mcpReq?.inputResponses, CONFIRM_KEY, yesNoSchema)?.confirm,
                projectSlug: appSlug,
                toolName: record.toolName,
                fingerprint,
              })
            : undefined;

          const checked = await runFiveChecks({
            db,
            record,
            customerId,
            inputs: args,
            confirmationGiven: confirmationOutcome?.kind === "confirmed",
          });

          if (!checked.ok) {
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

          // All five checks said yes. Before doing anything, has this already been done?
          const repeat = await checkForRepeat(db, {
            record,
            projectSlug: appSlug,
            customerId,
            requestId,
            fingerprint,
          });

          if (repeat.kind === "return_saved") {
            // It was done, whether or not its answer can still be opened. An unreadable one
            // (a rotated key, a changed row) must never turn into acting a second time.
            const saved = protection.open(repeat.earlier, repeat.earlier.result, repeat.earlier.resultKeyId);
            await saveActionRecord(
              db,
              {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                versionId: version?.id ?? null,
                checks: checked.checks,
                outcome: "repeat",
                detail:
                  `matched an earlier attempt by ${repeat.because}` +
                  (saved.ok ? "" : `; its saved answer could not be opened: ${saved.reason}`),
                appCalled: false, // nothing was done a second time
                ...record4,
                result: saved.ok ? saved.value : null,
              },
              protection,
            );
            // Say that it is the earlier answer, so neither the customer nor the assistant
            // reads it as a second action having happened.
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    saved.ok
                      ? {
                          alreadyDone: true,
                          note: "This was already done a moment ago; this is that same result, not a new one.",
                          result: saved.value,
                        }
                      : {
                          alreadyDone: true,
                          note: `This was already done, so it was not done again, but its result can no longer be shown here. Please check in ${project!.name}.`,
                        },
                  ),
                },
              ],
            };
          }

          if (repeat.kind === "unresolved") {
            // Sent once, never answered, and the app cannot dedupe. Say so; guess nothing.
            const message = unresolvedMessage(project!.name);
            await saveActionRecord(
              db,
              {
                projectSlug: appSlug,
                customerId,
                toolName: record.toolName,
                versionId: version?.id ?? null,
                checks: checked.checks,
                outcome: "outcome_unknown",
                detail: "earlier attempt unresolved and the app does not honour the request id",
                appCalled: false,
                ...record4,
              },
              protection,
            );
            return { isError: true, content: [{ type: "text" as const, text: message }] };
          }

          // `proceed` and `resend_to_app` both call the app. They differ only in why it is
          // safe: nothing matched, or the app dedupes on the id we are about to send.
          const appKey = await getAppKey(project!.appKeySecretName);
          const result = await callApp({
            project: project!,
            record,
            appKey,
            customerId,
            customerToken,
            identity: checked.identity,
            requestId,
            inputs: args,
          });

          const outcome =
            result.kind === "success"
              ? "success"
              : result.kind === "app_error"
                ? "app_error"
                : result.kind === "identity_unavailable"
                  ? "refused"
                  : result.kind === "outcome_unknown"
                    ? "outcome_unknown"
                    : "unavailable";

          await saveActionRecord(
            db,
            {
              projectSlug: appSlug,
              customerId,
              toolName: record.toolName,
              versionId: version?.id ?? null,
              checks: checked.checks,
              outcome,
              detail:
                result.kind === "unavailable" ||
                result.kind === "identity_unavailable" ||
                result.kind === "outcome_unknown"
                  ? result.detail
                  : `status ${(result as { status: number }).status}`,
              // Identity failures happen before anything is sent, so the app was not called.
              appCalled: result.kind !== "identity_unavailable",
              ...record4,
              // Saved so a repeat carrying this id can be answered without acting again.
              result: result.kind === "success" ? result.body : null,
            },
            protection,
          );

          // The app's own result is returned as it is - including its refusals (C8).
          if (result.kind === "success") {
            return { content: [{ type: "text" as const, text: JSON.stringify(result.body) }] };
          }
          if (result.kind === "app_error") {
            return {
              isError: true,
              content: [{ type: "text" as const, text: JSON.stringify(result.body) }],
            };
          }
          if (result.kind === "identity_unavailable") {
            return {
              isError: true,
              content: [
                { type: "text" as const, text: "That tool is not set up correctly, so it cannot be used." },
              ],
            };
          }
          if (result.kind === "outcome_unknown") {
            // "Nothing was changed" would be a claim we cannot make (blueprint 13, rule 4).
            return {
              isError: true,
              content: [{ type: "text" as const, text: unresolvedMessage(project!.name) }],
            };
          }
          return {
            isError: true,
            content: [
              { type: "text" as const, text: `${project!.name} is unavailable. Nothing was changed.` },
            ],
          };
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
      const tools = [];
      for (const record of records) {
        if (!(await isAllowedNow(db, record.versionId, customerId, record.toolName))) continue;
        tools.push({
          name: record.toolName,
          description: record.description,
          // The record's own JSON Schema, which is what the SDK would have emitted.
          inputSchema: record.inputSchema as { [k: string]: unknown; type: "object" },
        });
      }
      return { tools };
    });

    return server;
  });

  /** Layer 2: the front door. Reads the app from the link, checks the pass, then hands over. */
  async function fetchHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const appSlug = url.pathname.split("/").filter(Boolean)[0] ?? "";

    if (url.pathname === "/health") return new Response("ok", { status: 200 });

    // Tells assistants where to sign in, before they have a pass (MCP authorization rules).
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json({
        resource: `${url.origin}`,
        authorization_servers: [process.env.SIGN_IN_ISSUER ?? "http://localhost:4002"],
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
      return Response.json(
        { error: "unauthorized", reason: pass.reason },
        {
          status: 401,
          headers: {
            "www-authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource"`,
          },
        },
      );
    }

    return await handler.fetch(req, {
      authInfo: {
        token: token!,
        clientId: "mcp-client",
        scopes: [],
        extra: { appSlug, customerId: pass.customer.id },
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
  const { fetchHandler } = createRuntime();
  try {
    await listen(port, fetchHandler);
  } catch (err) {
    console.error(`\n${(err as Error).message}\n`);
    process.exit(1);
  }
}

export { randomUUID };
