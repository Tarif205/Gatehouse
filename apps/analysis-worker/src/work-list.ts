/**
 * Step 4: one list of candidate operations, from the OpenAPI description AND the code.
 *
 * The union matters more than it looks. HelpDesk's own description documents two of its
 * four operations: `POST /tickets/close` and `GET /tickets/{id}` exist only in the code -
 * and the second is the planted ownership gap. A worker that trusted the description would
 * miss a third of the app and all of the risk. Most real specifications lag their code the
 * same way, so this is the normal case, not a contrived one.
 *
 * Operations found only in the code are marked `notInOpenApi`, so the developer can see
 * that our description of their app is wider than their own.
 */

import type { CodeRoute, OpenApiOperation } from "./reader.js";

export type Candidate = {
  method: string;
  path: string;
  /** In the OpenAPI description, in the code, or both. */
  foundIn: "openapi" | "code" | "both";
  /** True when the description does not mention it: shown to the developer as a flag. */
  notInOpenApi: boolean;
  operationId?: string;
  openApiFile?: string;
  /** Its address as written in that file, when that is not the whole address. */
  openApiPath?: string;
  summary?: string;
  /** Where in the code it was found, when it was. */
  evidence?: { file: string; line: number; rawPath: string };
};

const key = (method: string, path: string) => `${method.toUpperCase()} ${path}`;
/** `/tickets/{id}` and `/tickets/{ticketId}` are one address. */
const same = (method: string, path: string) => key(method, path.replace(/\{[^}]*\}/g, "{}"));

export function buildWorkList(
  openapi: OpenApiOperation[],
  routes: CodeRoute[],
): { candidates: Candidate[]; counts: { openapiOnly: number; codeOnly: number; both: number } } {
  const byKey = new Map<string, Candidate>();

  for (const op of openapi) {
    byKey.set(same(op.method, op.path), {
      method: op.method.toUpperCase(),
      path: op.path,
      foundIn: "openapi",
      notInOpenApi: false,
      operationId: op.operationId,
      openApiFile: op.file,
      ...(op.pathInFile && { openApiPath: op.pathInFile }),
      summary: op.summary,
    });
  }

  for (const r of routes) {
    const k = same(r.method, r.path);
    // The code knows its own addresses. A start that only `servers` adds is put there by something else.
    const existing =
      byKey.get(k) ??
      [...byKey.values()].find((c) => c.openApiPath && !c.evidence && same(c.method, c.openApiPath) === k);
    const evidence = { file: r.file, line: r.line, rawPath: r.rawPath };
    if (existing) {
      if (byKey.get(k) !== existing) {
        byKey.delete(same(existing.method, existing.path));
        existing.path = r.path;
        existing.openApiPath = undefined;
        byKey.set(k, existing);
      }
      existing.foundIn = "both";
      existing.evidence = evidence;
    } else {
      byKey.set(k, {
        method: r.method,
        path: r.path,
        foundIn: "code",
        notInOpenApi: true,
        evidence,
      });
    }
  }

  const candidates = [...byKey.values()].sort((a, b) =>
    key(a.method, a.path).localeCompare(key(b.method, b.path)),
  );
  return {
    candidates,
    counts: {
      openapiOnly: candidates.filter((c) => c.foundIn === "openapi").length,
      codeOnly: candidates.filter((c) => c.foundIn === "code").length,
      both: candidates.filter((c) => c.foundIn === "both").length,
    },
  };
}
