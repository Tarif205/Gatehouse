/**
 * Step 3: read the OpenAPI description and, for TypeScript, the routes in the code.
 *
 * "Never run the developer's code" is not a promise here, it is the method: the file is
 * handed to the TypeScript compiler's PARSER and becomes a syntax tree. Nothing is
 * imported, evaluated or required. Reading a program's text is not running it.
 *
 * Every route carries the file and the line it was found on, because a capability record
 * the developer cannot trace back to code is not reviewable.
 */

import { relative } from "node:path";
import ts from "typescript";

export type OpenApiOperation = {
  file: string;
  method: string;
  path: string;
  /** As it is written there, without the start that `servers` adds. */
  pathInFile?: string;
  operationId?: string;
  summary?: string;
};

export type CodeRoute = {
  method: string;
  /** Normalised: a captured id segment becomes {id}, so it can be compared with OpenAPI. */
  path: string;
  /** Exactly as written in the code, for the reviewer. */
  rawPath: string;
  file: string;
  line: number;
};

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** Parse the scanned text so summaries and evidence come from the same copy. */
export function readOpenApi(
  file: string,
  text: string,
): { operations: OpenApiOperation[]; problem?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      operations: [],
      problem: `OpenAPI description could not be read: ${(err as Error).message}`,
    };
  }
  const start = startOfAll(parsed);
  const paths = (parsed as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
  const operations: OpenApiOperation[] = [];
  for (const [p, ops] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (!HTTP_METHODS.has(method.toUpperCase())) continue;
      const o = op as { operationId?: string; summary?: string };
      operations.push({
        file,
        method: method.toUpperCase(),
        path: start + p,
        ...(start && { pathInFile: p }),
        operationId: o.operationId,
        summary: o.summary,
      });
    }
  }
  return { operations };
}

/** The `/api` of `servers: [{ url: "https://example.com/api" }]`: every address starts with it. */
function startOfAll(description: unknown): string {
  const d = description as { servers?: { url?: unknown }[]; basePath?: unknown } | null;
  const url = Array.isArray(d?.servers) ? d.servers[0]?.url : d?.basePath;
  if (typeof url !== "string" || url.includes("{")) return "";
  try {
    return new URL(url, "http://localhost").pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** A path-shaped string literal: starts with a slash, no spaces, no protocol. */
function looksLikePath(text: string): boolean {
  return /^\/[A-Za-z0-9/_\-{}:.]*$/.test(text) && !text.startsWith("//");
}

/**
 * Turn a route regex into a comparable path: /^\/tickets\/(\d+)$/ becomes /tickets/{id}.
 * Only the shape is read; the regex is never executed against anything.
 */
export function pathFromRegex(pattern: string): string | undefined {
  const body = pattern.replace(/^\^/, "").replace(/\$$/, "");
  if (!body.startsWith("\\/") && !body.startsWith("/")) return undefined;
  const out = body
    .replace(/\\\//g, "/")
    .replace(/\((\?:)?\\d\+\)/g, "{id}")
    .replace(/\((\?:)?\[\^\/?\]\+\)/g, "{segment}")
    .replace(/\([^)]*\)/g, "{param}");
  return looksLikePath(out) ? out : undefined;
}

/** Collect every string and regex literal in a condition, following one level of variable. */
function literalsIn(
  node: ts.Node,
  resolve: (name: string) => ts.Node | undefined,
): { strings: string[]; regexes: string[] } {
  const strings: string[] = [];
  const regexes: string[] = [];
  const seen = new Set<ts.Node>();
  const walk = (n: ts.Node, depth: number, isFollowed = false) => {
    if (seen.has(n) || depth > 6) return;
    seen.add(n);
    // const res = await fetch("/orders", { method: "POST" }); if (res.ok) ... asks what came back, and not
    // what was asked for. The same goes for what a name was made with: useSend("/orders", { method: "POST" }).
    const isHanded = isFollowed && ts.isObjectLiteralExpression(n) && ts.isCallExpression(n.parent);
    if (ts.isAwaitExpression(n) || isHanded) return;
    if (ts.isStringLiteralLike(n)) strings.push(n.text);
    else if (ts.isRegularExpressionLiteral(n)) regexes.push(n.text.replace(/^\/|\/[a-z]*$/g, ""));
    else if (ts.isIdentifier(n)) {
      // The planted gap is written as `const m = path.match(/.../); if (m && ...)`, so the
      // regex is not in the condition at all. Following the identifier to what it was
      // assigned is what finds it - and missing it would mean missing the gap.
      const from = resolve(n.text);
      if (from) walk(from, depth + 1, true);
      return;
    }
    n.forEachChild((c) => walk(c, depth + 1, isFollowed));
  };
  walk(node, 0);
  return { strings, regexes };
}

/** What each `const x = <expression>` in a file was given, so a condition on x can be followed back. */
function assignmentsIn(sf: ts.SourceFile): Map<string, ts.Node> {
  const assignments = new Map<string, ts.Node>();
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      assignments.set(n.name.text, n.initializer);
    }
    n.forEachChild(collect);
  };
  collect(sf);
  return assignments;
}

/** The addresses a condition asks about, if any. */
export function pathsIn(condition: ts.Node, sf: ts.SourceFile): string[] {
  const assignments = assignmentsIn(sf);
  const { strings, regexes } = literalsIn(condition, (name) => assignments.get(name));
  return [
    ...strings.filter(looksLikePath),
    ...regexes.map(pathFromRegex).filter((p): p is string => p !== undefined),
  ];
}

/** Finds routes in one TypeScript file, by parsing it. */
export function routesInSource(fileName: string, text: string, rootDir: string): CodeRoute[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const file = relative(rootDir, fileName).replace(/\\/g, "/");
  const assignments = assignmentsIn(sf);
  const resolve = (name: string) => assignments.get(name);

  const routes: CodeRoute[] = [];
  const add = (method: string, raw: string, path: string, node: ts.Node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (routes.some((r) => r.method === method && r.path === path)) return;
    routes.push({ method, path, rawPath: raw, file, line });
  };

  const visit = (n: ts.Node) => {
    if (ts.isIfStatement(n)) {
      const { strings, regexes } = literalsIn(n.expression, resolve);
      const methods = strings.filter((s) => HTTP_METHODS.has(s.toUpperCase()));
      const paths = strings.filter(looksLikePath);
      const regexPaths = regexes.map(pathFromRegex).filter((p): p is string => p !== undefined);
      for (const method of new Set(methods.map((m) => m.toUpperCase()))) {
        for (const p of paths) add(method, p, p, n);
        for (const [i, p] of regexPaths.entries()) add(method, `/${regexes[i]}/`, p, n);
      }
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return routes;
}
