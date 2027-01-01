/**
 * The website's API: the thin HTTP edge over the functions of this app.
 *
 * Two questions come before anything else: who is signed in, and is this their project. Nothing is
 * read or changed before both are answered, and what is recorded carries the name of the account,
 * never a name somebody typed.
 */
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { resolvePort, startListening } from "@packages/shared";
import { accessChangeRequestSchema, listAccess, listAccessChanges, setAccess } from "./access.js";
import {
  accessHistory,
  chooseAccess,
  chooseSchema,
  deleteGroup,
  deleteGroupSchema,
  groupSchema,
  readChoices,
  saveGroup,
} from "./access-choices.js";
import { listAnalyses } from "./analyses.js";
import { authRoutes } from "./auth-routes.js";
import { analysisSetup, retryAnalysis, startAnalysis, startAnalysisSchema } from "./analysis-jobs.js";
import { makeSql, type Sql } from "./db.js";
import {
  connectRepository,
  connectSchema,
  disconnectRepository,
  disconnectSchema,
  type FindGithub,
  githubFromEnv,
  githubState,
} from "./github-source.js";
import {
  changeCustomerLogin,
  customerLoginChangeSchema,
  endConnection,
  listConnections,
} from "./customer-login.js";
import { githubRoutes, readConnection } from "./github-connection.js";
import { notSecrets, notSecretsSchema } from "./not-secrets.js";
import {
  changeSettings,
  chooseIdentity,
  createProject,
  identitySchema,
  listProjects,
  newProjectSchema,
  readSettings,
  reasons,
  settingsSchema,
} from "./projects.js";
import { publishTicked, publishTickedSchema } from "./publish-ticked.js";
import {
  confirmTool,
  confirmToolSchema,
  prepareAccess,
  publish,
  reviewVersion,
  rollback,
} from "./publishing.js";
import { keepWording, keepWordingSchema } from "./keep-wording.js";
import { decide, decisionSchema, readReview } from "./reviewing.js";
import { owns, readCookie, readSession, SESSION_COOKIE } from "./sessions.js";
import { type SignIn, signInFromEnv } from "./sign-in.js";

const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

export function createAccessApi(sql: Sql, signIn: SignIn, github: FindGithub = githubFromEnv) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);

      if (url.pathname === "/health") return json(res, 200, { ok: true });

      // Any website open in the developer's browser can post plain text here. JSON it cannot, without
      // our permission, which we never give. Now that an app's address can be changed, that matters.
      if (req.method === "POST" && !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        return json(res, 415, { error: "send JSON" });
      }
      if (await authRoutes(req, res, url, sql, signIn)) return;

      const me = await readSession(sql, readCookie(req, SESSION_COOKIE));
      if (await githubRoutes(req, res, url, { sql, me, website: signIn.website, find: github })) return;
      if (!me) return json(res, 401, { error: "Sign in first." });
      if (parts[0] !== "projects") return json(res, 404, { error: "not found" });

      /** What was sent. Where a name belongs, it is the signed-in person's, whatever was sent there. */
      const readBody = async (who?: string): Promise<Record<string, unknown>> => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        return who ? { ...body, [who]: me.username } : body;
      };

      const projectSlug = parts[1];
      if (!projectSlug) {
        if (req.method === "GET") return json(res, 200, { projects: await listProjects(sql, me.id) });
        if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
        const parsed = newProjectSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await createProject(sql, me.id, parsed.data);
        return result.ok ? json(res, 201, result) : json(res, 409, { error: result.reason });
      }
      if (!(await owns(sql, me, projectSlug))) return json(res, 404, { error: "Project not found" });

      if (parts[2] === "settings" && req.method === "GET") {
        const settings = await readSettings(sql, projectSlug);
        return settings ? json(res, 200, settings) : json(res, 404, { error: "Project not found" });
      }
      if (parts[2] === "settings" && req.method === "POST") {
        const parsed = settingsSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await changeSettings(sql, projectSlug, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 404, { error: result.reason });
      }

      if (parts[2] === "identity" && req.method === "POST") {
        const parsed = identitySchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await chooseIdentity(sql, projectSlug, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 404, { error: result.reason });
      }

      // Where the app's customers sign in, and the assistants they have connected.
      if (parts[2] === "customer-login" && req.method === "POST") {
        const parsed = customerLoginChangeSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await changeCustomerLogin(sql, projectSlug, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }
      if (parts[2] === "connections" && req.method === "GET" && !parts[3]) {
        return json(res, 200, { connections: await listConnections(sql, projectSlug) });
      }
      if (parts[2] === "connections" && req.method === "POST" && parts[3] && parts[4] === "end") {
        const result = await endConnection(sql, projectSlug, parts[3], me.username);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      // The one repository a project's code is read from. Developers only, like everything here.
      if (parts[2] === "github" && req.method === "GET" && !parts[3]) {
        return json(res, 200, await githubState(github, await readConnection(sql, me.id)));
      }
      if (parts[2] === "github" && req.method === "POST" && parts[3] === "connect") {
        const parsed = connectSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await connectRepository(
          sql,
          projectSlug,
          parsed.data,
          github,
          await readConnection(sql, me.id),
        );
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }
      if (parts[2] === "github" && req.method === "POST" && parts[3] === "disconnect") {
        const parsed = disconnectSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await disconnectRepository(sql, projectSlug, parsed.data.by);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      // Only expose the fields the console displays. In particular, omit app keys,
      // request bodies, fingerprints, result payloads and raw check details.
      if (req.method === "GET" && parts[2] === "dashboard") {
        const [project] = await sql`select name, slug, identity_mechanism is not null as identity_chosen
          from project where slug = ${projectSlug}`;
        if (!project) return json(res, 404, { error: "Project not found" });
        const versions = await sql`select id, number, status, published_at, published_by,
          access_copied_from, access_prepared, (select max(j.number) from job j join proposal p on p.job_id = j.id
            join capability_record r on r.id = p.capability_record_id where r.version_id = version.id) as analysis
          from version where project_slug = ${projectSlug} order by number desc`;
        // Who drafted it stays with the tool after approval: a person decided, but a free model wrote it.
        const tools = await sql`select r.version_id, r.tool_name, r.description, r.effect, r.api_method,
          r.api_path, r.needs_confirmation, r.safe_to_repeat, r.access_review,
          p.id is not null as drafted_by_ai, j.model_grade
          from capability_record r left join proposal p on p.capability_record_id = r.id
            left join job j on j.id = p.job_id
          where r.project_slug = ${projectSlug} and r.status = 'approved' order by r.tool_name`;
        const calls = await sql`select tool_name, customer_id, outcome, created_at, app_called
          from action_record where project_slug = ${projectSlug} order by created_at desc limit 500`;
        return json(res, 200, { project, versions, tools, calls });
      }

      if (req.method === "GET" && parts[2] === "analyses" && !parts[3]) {
        const analyses = await listAnalyses(sql, projectSlug);
        if (!analyses) return json(res, 404, { error: "Project not found" });
        return json(res, 200, { analyses, ...(await analysisSetup(sql, projectSlug)) });
      }

      if (req.method === "GET" && parts[2] === "analyses" && parts[4] === "review") {
        const review = await readReview(sql, projectSlug, Number(parts[3]) || 0);
        return review ? json(res, 200, review) : json(res, 404, { error: "no such analysis for this app" });
      }

      const isRetry = parts[3] !== undefined && parts[4] === "retry";
      if (req.method === "POST" && parts[2] === "analyses" && (!parts[3] || isRetry)) {
        const parsed = startAnalysisSchema.safeParse(await readBody("requestedBy"));
        if (!parsed.success) return json(res, 422, { error: "Send nothing but what you agreed to." });
        const { requestedBy, ...agreed } = parsed.data;
        const result = isRetry
          ? await retryAnalysis(sql, projectSlug, Number(parts[3]) || 0, requestedBy, agreed)
          : await startAnalysis(sql, projectSlug, requestedBy, agreed);
        return result.ok ? json(res, 202, result) : json(res, 409, { error: result.reason });
      }

      if (req.method === "POST" && parts[2] === "analyses" && parts[4] === "not-secrets") {
        const parsed = notSecretsSchema.safeParse(await readBody("decidedBy"));
        if (!parsed.success) {
          return json(res, 422, { error: "Choose what is not a secret, and give a reason." });
        }
        const result = await notSecrets(sql, projectSlug, Number(parts[3]) || 0, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      if (req.method === "POST" && parts[2] === "analyses" && parts[4] === "publish") {
        const parsed = publishTickedSchema.safeParse(await readBody("publishedBy"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await publishTicked(sql, projectSlug, Number(parts[3]) || 0, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      if (req.method === "POST" && parts[2] === "proposals" && parts[3] && parts[4] === "keep-wording") {
        const parsed = keepWordingSchema.safeParse(await readBody("keptBy"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await keepWording(sql, projectSlug, parts[3], parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      if (req.method === "POST" && parts[2] === "proposals" && parts[3] && parts[4] === "decision") {
        const parsed = decisionSchema.safeParse(await readBody("decidedBy"));
        if (!parsed.success) {
          const why = parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`);
          return json(res, 422, { error: why.join("; ") });
        }
        const result = await decide(sql, projectSlug, parts[3], parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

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
          const result = await prepareAccess(sql, projectSlug, versionId, me.username);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "POST" && action === "confirm") {
          const parsed = confirmToolSchema.safeParse(await readBody("changedBy"));
          if (!parsed.success) {
            return json(res, 422, { error: "invalid request", detail: parsed.error.issues });
          }
          const result = await confirmTool(sql, projectSlug, versionId, parsed.data.toolName);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "POST" && action === "publish") {
          const result = await publish(sql, projectSlug, versionId, me.username);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        // Access on a DRAFT, so pre-filled copies can be changed before publishing.
        if (req.method === "POST" && action === "access") {
          const parsed = accessChangeRequestSchema.safeParse(await readBody("changedBy"));
          if (!parsed.success) {
            return json(res, 422, { error: "invalid request", detail: parsed.error.issues });
          }
          const result = await setAccess(sql, projectSlug, parsed.data, versionId);
          return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
        }
        if (req.method === "GET" && action === "choices") {
          return json(res, 200, await readChoices(sql, projectSlug, versionId));
        }
        if (req.method === "GET" && action === "access") {
          return json(res, 200, { access: await listAccess(sql, projectSlug, versionId) });
        }
        return json(res, 404, { error: "not found" });
      }

      if (req.method === "POST" && parts[2] === "rollback") {
        const result = await rollback(sql, projectSlug, me.username);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      // --- access on the live version (slice 3) -----------------------------
      if (parts[2] !== "access") return json(res, 404, { error: "not found" });

      // Who may use each tool: nobody yet, named customers, groups, or everyone signed in.
      if (req.method === "GET" && parts[3] === "choices") {
        return json(res, 200, await readChoices(sql, projectSlug));
      }
      if (req.method === "GET" && parts[3] === "history") {
        return json(res, 200, { history: await accessHistory(sql, projectSlug) });
      }
      if (req.method === "POST" && parts[3] === "choices") {
        const parsed = chooseSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await chooseAccess(sql, projectSlug, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }
      if (req.method === "POST" && parts[3] === "groups" && !parts[4]) {
        const parsed = groupSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await saveGroup(sql, projectSlug, parsed.data);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }
      if (req.method === "POST" && parts[3] === "groups" && parts[4] && parts[5] === "delete") {
        const parsed = deleteGroupSchema.safeParse(await readBody("by"));
        if (!parsed.success) return json(res, 422, { error: reasons(parsed.error) });
        const result = await deleteGroup(sql, projectSlug, parts[4], parsed.data.by);
        return result.ok ? json(res, 200, result) : json(res, 409, { error: result.reason });
      }

      if (req.method === "GET" && parts[3] === "changes") {
        return json(res, 200, { changes: await listAccessChanges(sql, projectSlug) });
      }
      if (req.method === "GET") {
        return json(res, 200, { access: await listAccess(sql, projectSlug) });
      }
      if (req.method === "POST") {
        const parsed = accessChangeRequestSchema.safeParse(await readBody("changedBy"));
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
  const signIn = signInFromEnv(); // refuses to start without one: there is no way in without signing in
  const { port, from } = resolvePort({ fallbackEnvName: "REQUEST_HANDLER_PORT", default: 8421 });
  console.log(`[request-handler] port ${port} (from ${from})`);
  try {
    await startListening(createAccessApi(makeSql(), signIn), {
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
