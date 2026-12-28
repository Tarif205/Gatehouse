/**
 * The request handler's access surface - the thin HTTP edge over `access.ts`.
 *
 * Only what slice 3 needs: set access, see what is set, see who changed it. The full
 * NestJS request handler (jobs, review, publish) arrives later and will wrap the same
 * functions; nothing in `access.ts` has to change when it does.
 *
 * Developer authentication is NOT built yet: this surface trusts its caller and must not
 * be exposed. It refuses to start unless that is acknowledged.
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { resolvePort, startListening } from "@packages/shared";
import { accessChangeRequestSchema, listAccess, listAccessChanges, setAccess } from "./access.js";
import { listAnalyses } from "./analyses.js";
import { makeSql, type Sql } from "./db.js";
import {
  confirmTool,
  confirmToolSchema,
  prepareAccess,
  publish,
  reviewVersion,
  rollback,
} from "./publishing.js";

const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export function createAccessApi(sql: Sql) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);

      if (url.pathname === "/health") return json(res, 200, { ok: true });

      if (parts[0] !== "projects" || !parts[1]) return json(res, 404, { error: "not found" });
      const projectSlug = parts[1];

      // Only expose the fields the console displays. In particular, omit app keys,
      // request bodies, fingerprints, result payloads and raw check details.
      if (req.method === "GET" && parts[2] === "dashboard") {
        const [project] = await sql`select name, slug from project where slug = ${projectSlug}`;
        if (!project) return json(res, 404, { error: "Project not found" });
        const versions = await sql`select id, number, status, published_at, published_by,
          access_copied_from from version where project_slug = ${projectSlug} order by number desc`;
        const tools = await sql`select version_id, tool_name, description, effect, api_method,
          api_path, needs_confirmation, safe_to_repeat, access_review from capability_record
          where project_slug = ${projectSlug} and status = 'approved' order by tool_name`;
        const calls = await sql`select tool_name, customer_id, outcome, created_at, app_called
          from action_record where project_slug = ${projectSlug} order by created_at desc limit 500`;
        return json(res, 200, { project, versions, tools, calls });
      }

      if (req.method === "GET" && parts[2] === "analyses" && !parts[3]) {
        const analyses = await listAnalyses(sql, projectSlug);
        if (!analyses) return json(res, 404, { error: "Project not found" });
        return json(res, 200, { analyses });
      }

      const readBody = async <T>(): Promise<T> => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        return JSON.parse(raw || "{}") as T;
      };

      // --- publishing (slice 5) --------------------------------------------
      // /projects/:slug/versions/:versionId/<action>
      if (parts[2] === "versions" && parts[3]) {
        const versionId = parts[3];
        const action = parts[4];

        if (req.method === "GET" && action === "review") {
          const tools = await reviewVersion(sql, projectSlug, versionId);
          if (!tools) return json(res, 404, { error: "no such version for this app" });
          return json(res, 200, { versionId, tools });
        }
        if (req.method === "POST" && action === "prepare") {
          const b = await readBody<{ preparedBy?: string }>();
          if (!b.preparedBy) return json(res, 422, { error: "preparedBy is required" });
          const result = await prepareAccess(sql, projectSlug, versionId, b.preparedBy);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "POST" && action === "confirm") {
          const parsed = confirmToolSchema.safeParse(await readBody());
          if (!parsed.success) {
            return json(res, 422, { error: "invalid request", detail: parsed.error.issues });
          }
          const result = await confirmTool(sql, projectSlug, versionId, parsed.data.toolName);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "POST" && action === "publish") {
          const b = await readBody<{ publishedBy?: string }>();
          if (!b.publishedBy) return json(res, 422, { error: "publishedBy is required" });
          const result = await publish(sql, projectSlug, versionId, b.publishedBy);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        // Access on a DRAFT, so pre-filled copies can be changed before publishing.
        if (req.method === "POST" && action === "access") {
          const parsed = accessChangeRequestSchema.safeParse(await readBody());
          if (!parsed.success) {
            return json(res, 422, { error: "invalid request", detail: parsed.error.issues });
          }
          const result = await setAccess(sql, projectSlug, parsed.data, versionId);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "GET" && action === "access") {
          return json(res, 200, { access: await listAccess(sql, projectSlug, versionId) });
        }
        return json(res, 404, { error: "not found" });
      }

      if (req.method === "POST" && parts[2] === "rollback") {
        const b = await readBody<{ by?: string }>();
        if (!b.by) return json(res, 422, { error: "by is required" });
        const result = await rollback(sql, projectSlug, b.by);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      // --- access on the live version (slice 3) -----------------------------
      if (parts[2] !== "access") return json(res, 404, { error: "not found" });

      if (req.method === "GET" && parts[3] === "changes") {
        return json(res, 200, { changes: await listAccessChanges(sql, projectSlug) });
      }
      if (req.method === "GET") {
        return json(res, 200, { access: await listAccess(sql, projectSlug) });
      }
      if (req.method === "POST") {
        const parsed = accessChangeRequestSchema.safeParse(await readBody());
        if (!parsed.success) {
          return json(res, 422, { error: "invalid request", detail: parsed.error.issues });
        }
        const result = await setAccess(sql, projectSlug, parsed.data);
        if (!result.ok) return json(res, 409, { error: result.reason });
        return json(res, 200, result);
      }
      return json(res, 405, { error: "method not allowed" });
    } catch (err) {
      json(res, 500, { error: String((err as Error)?.message ?? err) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.ALLOW_UNAUTHENTICATED_ACCESS_API !== "yes-local-only") {
    throw new Error(
      "The access API has no developer sign-in yet. Set ALLOW_UNAUTHENTICATED_ACCESS_API=yes-local-only to run it locally.",
    );
  }
  const { port, from } = resolvePort({ fallbackEnvName: "REQUEST_HANDLER_PORT", default: 8421 });
  console.log(`[request-handler] port ${port} (from ${from})`);
  try {
    await startListening(createAccessApi(makeSql()), {
      port,
      envName: "REQUEST_HANDLER_PORT",
      label: "request-handler",
      onReady: (p) => console.log(`[request-handler] access API on http://localhost:${p}`),
    });
  } catch (err) {
    console.error(`\n${(err as Error).message}\n`);
    process.exit(1);
  }
}
