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

import { readFile } from "node:fs/promises";
import { relative } from "node:path";
import ts from "typescript";

export type OpenApiOperation = {
  method: string;
  path: string;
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

/** Reads an OpenAPI description. Absent or unreadable is a fact, not a failure. */
export async function readOpenApi(
  path: string,
): Promise<{ operations: OpenApiOperation[]; problem?: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    return {
      operations: [],
      problem:
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? "no OpenAPI description found"
          : `OpenAPI description could not be read: ${(err as Error).message}`,
    };
  }
  const paths = (parsed as { paths?: Record<string, Record<string, unknown>> }).paths ?? {};
  const operations: OpenApiOperation[] = [];
  for (const [p, ops] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (!HTTP_METHODS.has(method.toUpperCase())) continue;
      const o = op as { operationId?: string; summary?: string };
      operations.push({
        method: method.toUpperCase(),
        path: p,
        operationId: o.operationId,
        summary: o.summary,
      });
    }
  }
  return { operations };
}

/** A path-shaped string literal: starts with a slash, no spaces, no protocol. */
function looksLikePath(text: string): boolean {
  return /^\/[A-Za-z0-9/_\-{}:.]*$/.test(text) && !text.startsWith("//");
}

/**
 * Turn a route regex into a comparable path: /^\/tickets\/(\d+)$/ becomes /tickets/{id}.
 * Only the shape is read; the regex is never executed against anything.
 */
function pathFromRegex(pattern: string): string | undefined {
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
  const walk = (n: ts.Node, depth: number) => {
    if (seen.has(n) || depth > 6) return;
    seen.add(n);
    if (ts.isStringLiteralLike(n)) strings.push(n.text);
    else if (ts.isRegularExpressionLiteral(n)) regexes.push(n.text.replace(/^\/|\/[a-z]*$/g, ""));
    else if (ts.isIdentifier(n)) {
      // The planted gap is written as `const m = path.match(/.../); if (m && ...)`, so the
      // regex is not in the condition at all. Following the identifier to what it was
      // assigned is what finds it - and missing it would mean missing the gap.
      const from = resolve(n.text);
      if (from) walk(from, depth + 1);
      return;
    }
    n.forEachChild((c) => walk(c, depth + 1));
  };
  walk(node, 0);
  return { strings, regexes };
}

/** Finds routes in one TypeScript file, by parsing it. */
export function routesInSource(fileName: string, text: string, rootDir: string): CodeRoute[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const file = relative(rootDir, fileName).replace(/\\/g, "/");
  const assignments = new Map<string, ts.Node>();

  // One pass for `const x = <expression>`, so a condition mentioning x can be followed back.
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      assignments.set(n.name.text, n.initializer);
    }
    n.forEachChild(collect);
  };
  collect(sf);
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
