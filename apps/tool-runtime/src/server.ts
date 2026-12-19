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
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { callApp } from "./app-caller.js";
import { makeDb } from "./db/client.js";
import { runFiveChecks } from "./five-checks.js";
import { identityJwks } from "./identity-token.js";
import { saveActionRecord } from "./recorder.js";
import { checkPass } from "./sign-in-check.js";
import { loadLiveTools, loadLiveVersion, loadProject } from "./tool-loader.js";
import { getAppKey } from "./vault.js";

const jsonSchemaValidator = new AjvJsonSchemaValidator();

export function createRuntime(deps = { db: makeDb().db }) {
  const { db } = deps;

  /** Builds a fresh MCP server for one request, holding only what this customer may use. */
  const handler = createMcpHandler(async (ctx) => {
    const appSlug = String(ctx.authInfo?.extra?.appSlug ?? "");
    const customerId = String(ctx.authInfo?.extra?.customerId ?? "");
    const customerToken = ctx.authInfo?.token; // only used by identity mode B

    const server = new McpServer({ name: "tool-runtime", version: "0.1.0" });
    const project = await loadProject(db, appSlug);
    const version = project ? await loadLiveVersion(db, appSlug) : undefined;
    const records = project ? await loadLiveTools(db, appSlug) : [];

    // EVERY live tool is registered, including ones this customer may not use.
    //
    // Filtering the list was tried and reverted: an unregistered tool makes the SDK answer
    // tools/call with "unknown tool" before our handler runs, so there is no clear refusal
    // and - worse - no action record. The blueprint requires a record for every attempt
    // (CLAUDE.md), and an attempt we cannot see is worse than a tool we showed and refused.
    // Whether the list should instead be filtered is an open product question.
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
        async (inputs: Record<string, unknown>) => {
          const checked = await runFiveChecks({ db, record, customerId, inputs: inputs ?? {} });

          if (!checked.ok) {
            await saveActionRecord(db, {
              projectSlug: appSlug,
              customerId,
              toolName: record.toolName,
              versionId: version?.id ?? null,
              checks: checked.checks,
              outcome: "refused",
              detail: checked.refusal,
              appCalled: false, // the app is never called when a check says no
            });
            return { isError: true, content: [{ type: "text" as const, text: checked.refusal }] };
          }

          const appKey = await getAppKey(project!.appKeySecretName);
          const result = await callApp({
            project: project!,
            record,
            appKey,
            customerId,
            customerToken,
            identity: checked.identity,
            inputs: inputs ?? {},
          });

          const outcome =
            result.kind === "success"
              ? "success"
              : result.kind === "app_error"
                ? "app_error"
                : result.kind === "identity_unavailable"
                  ? "refused"
                  : "unavailable";

          await saveActionRecord(db, {
            projectSlug: appSlug,
            customerId,
            toolName: record.toolName,
            versionId: version?.id ?? null,
            checks: checked.checks,
            outcome,
            detail:
              result.kind === "unavailable" || result.kind === "identity_unavailable"
                ? result.detail
                : `status ${(result as { status: number }).status}`,
            // Identity failures happen before anything is sent, so the app was not called.
            appCalled: result.kind !== "identity_unavailable",
          });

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
          return {
            isError: true,
            content: [
              { type: "text" as const, text: `${project!.name} is unavailable. Nothing was changed.` },
            ],
          };
        },
      );
    }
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
export function listen(port: number, fetchHandler: (r: Request) => Promise<Response>) {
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
  server.listen(port, () => console.log(`[tool-runtime] listening on http://localhost:${port}`));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { fetchHandler } = createRuntime();
  listen(Number(process.env.TOOL_RUNTIME_PORT ?? 4555), fetchHandler);
}

export { randomUUID };
