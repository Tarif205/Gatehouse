/**
 * Following a name from one file into another: imports, exports and what they stand for.
 *
 * By parsing only. Nothing is imported or run.
 */
import { posix } from "node:path";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";

export type Parsed = {
  path: string;
  sf: ts.SourceFile;
  /** Names given `path.match(/^...$/)` exactly once: true only for that whole address. */
  anchored: Set<string>;
};
const parsed = new WeakMap<EvidenceFile, Parsed>();
export function parse(file: EvidenceFile): Parsed {
  let p = parsed.get(file);
  if (!p) {
    const text = file.text ?? "";
    const sf = ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, true);
    p = { path: file.path, sf, anchored: anchoredIn(sf) };
    parsed.set(file, p);
  }
  return p;
}

function anchoredIn(sf: ts.SourceFile): Set<string> {
  const times = new Map<string, number>();
  const found = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const name = n.name.text;
      times.set(name, (times.get(name) ?? 0) + 1);
      const text = n.initializer?.getText(sf) ?? "";
      if (/^\w*(path|pathname|url)\.match\(\/\^.*\$\/\)$/i.test(text)) found.add(name);
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return new Set([...found].filter((name) => times.get(name) === 1));
}

export function unwrap(n: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n)
    ? unwrap(n.expression)
    : n;
}
export function boundNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((e) => (ts.isBindingElement(e) ? boundNames(e.name) : []));
}
/**
 * `function open(id: string): Order;` right above the function itself. It is one more way to call it, and
 * says nothing of what it does.
 */
export function isOverload(n: ts.Node): boolean {
  const isOne = ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n);
  if (!isOne || n.body) return false;
  const { parent } = n;
  const all: readonly ts.Node[] = ts.isClassLike(parent)
    ? parent.members
    : ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isModuleBlock(parent)
      ? parent.statements
      : [];
  const next = all[all.indexOf(n) + 1] as ts.NamedDeclaration | undefined;
  return next?.kind === n.kind && next.name?.getText() === n.name?.getText();
}
export function declared(st: ts.Node): string[] {
  if (isOverload(st)) return [];
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap((d) => boundNames(d.name));
  if (
    ts.isFunctionDeclaration(st) ||
    ts.isClassDeclaration(st) ||
    ts.isInterfaceDeclaration(st) ||
    ts.isTypeAliasDeclaration(st) ||
    ts.isEnumDeclaration(st)
  ) {
    return st.name ? [st.name.text] : [];
  }
  return [];
}

/**
 * `name` is what a statement that declares several things was asked for. `of` is set on a line that
 * only passes on what a package gives: `export { Router } from "express"`.
 */
export type Found = { file: Parsed; node: ts.Node; name?: string; of?: Imported };

/** The shortcuts for imports in one tsconfig.json: `"@/*": ["./src/*"]`. */
type Shortcuts = { base: string; hasBase: boolean; paths: [string, string[]][] };

export class Modules {
  private readonly byPath: Map<string, EvidenceFile>;
  private readonly shortcuts = new Map<string, Shortcuts | undefined>();
  constructor(files: readonly EvidenceFile[]) {
    this.byPath = new Map(files.map((f) => [f.path, f]));
  }

  /** The file an import means. Undefined for a package, and for what is not there. */
  locate(from: string, spec: string): EvidenceFile | undefined {
    if (spec.startsWith(".")) return this.at(posix.join(posix.dirname(from), spec));
    for (const path of this.shortcut(from, spec)) {
      const found = this.at(path);
      if (found) return found;
    }
    const s = this.shortcutsFor(posix.dirname(from));
    return s?.hasBase ? this.at(posix.join(s.base, spec)) : undefined;
  }
  /** Where a shortcut points to. Empty when this import is not one. */
  shortcut(from: string, spec: string): string[] {
    const s = this.shortcutsFor(posix.dirname(from));
    let best: { length: number; to: string[] } | undefined;
    for (const [pattern, to] of s?.paths ?? []) {
      const [start = "", end] = pattern.split("*");
      if (end === undefined) {
        if (pattern === spec) return to.map((t) => posix.join(s?.base ?? "", t));
        continue;
      }
      if (!spec.startsWith(start) || !spec.endsWith(end)) continue;
      // The longest start wins. "*" alone has none: it is every import, so it says nothing about this one.
      if (spec.length < start.length + end.length || start.length <= (best?.length ?? 0)) continue;
      const middle = spec.slice(start.length, spec.length - end.length);
      best = {
        length: start.length,
        to: to.map((t) =>
          posix.join(
            s?.base ?? "",
            t.replace("*", () => middle),
          ),
        ),
      };
    }
    return best?.to ?? [];
  }
  /** The app's own code, also behind a nickname that no tsconfig explains: `@/auth`, `~/auth`, `src/auth`. */
  isOwn(from: string, spec: string): boolean {
    return (
      /^(\.|@\/|~|#|src\/)/.test(spec) ||
      this.shortcut(from, spec).length > 0 ||
      this.locate(from, spec) !== undefined
    );
  }
  /** From the nearest tsconfig.json or jsconfig.json, or one that it `extends`. */
  private shortcutsFor(dir: string): Shortcuts | undefined {
    if (this.shortcuts.has(dir)) return this.shortcuts.get(dir);
    let out: Shortcuts | undefined;
    const file = ["tsconfig.json", "jsconfig.json"]
      .map((n) => this.byPath.get(posix.join(dir, n)))
      .find((f) => f?.text !== undefined);
    if (file) out = this.shortcutsIn(file);
    else if (dir !== "." && dir !== "/") {
      out = this.shortcutsFor(posix.dirname(dir));
    }
    this.shortcuts.set(dir, out);
    return out;
  }
  private shortcutsIn(file: EvidenceFile, seen = new Set<EvidenceFile>()): Shortcuts {
    seen.add(file);
    const dir = posix.dirname(file.path);
    const read = ts.parseConfigFileTextToJson(file.path, file.text ?? "").config ?? {};
    const options = read.compilerOptions ?? {};
    // The last one wins, and one of a package has nothing to say about where this app's files are.
    const others = (Array.isArray(read.extends) ? read.extends : [read.extends])
      .filter((e: unknown): e is string => typeof e === "string" && e.startsWith("."))
      .map((e: string) => posix.join(dir, e))
      .map((p: string) => this.byPath.get(p) ?? this.byPath.get(`${p}.json`))
      .filter((f?: EvidenceFile): f is EvidenceFile => f !== undefined && !seen.has(f))
      .map((f: EvidenceFile) => this.shortcutsIn(f, seen));
    const from = others.findLast((o: Shortcuts) => o.hasBase);
    const hasBase = typeof options.baseUrl === "string";
    const paths = Object.entries(options.paths ?? {}).map(([k, v]): [string, string[]] => [
      k,
      Array.isArray(v) ? v.filter((t) => typeof t === "string") : [],
    ]);
    const base = hasBase ? posix.join(dir, options.baseUrl) : from?.base;
    if (options.paths) return { base: base ?? dir, hasBase: base !== undefined, paths };
    // Paths are read from where they are written, or from the `baseUrl` that is used there.
    const other = others.findLast((o: Shortcuts) => o.paths.length > 0);
    return { base: base ?? other?.base ?? dir, hasBase: base !== undefined, paths: other?.paths ?? [] };
  }

  private at(path: string): EvidenceFile | undefined {
    const base = posix.normalize(path);
    const bare = base.replace(/\.(js|mjs|cjs)$/, "");
    const ends = [".ts", ".tsx", ".js", ".mjs", ".cjs"];
    return [base, ...ends.map((e) => bare + e), ...ends.map((e) => `${base}/index${e}`)]
      .map((p) => this.byPath.get(p))
      .find((f) => f !== undefined);
  }

  /** What a file exports under a name, in either module style, through any re-exports. */
  exported(file: Parsed, name: string): Found[] {
    return this.find(file, name).filter((f) => !f.of);
  }
  /** The line that names a package, when all an export does is pass it on. */
  passedOn(file: Parsed, name: string): Found | undefined {
    return this.find(file, name).find((f) => f.of);
  }
  private find(file: Parsed, name: string, seen = new Set<string>()): Found[] {
    const id = `${file.path} ${name}`;
    if (seen.has(id)) return [];
    seen.add(id);
    const statements = file.sf.statements;
    const local = (wanted: string): Found[] => {
      for (const st of statements) {
        const imported = importedAs(st, wanted);
        if (imported) return this.elsewhere(file, st, imported, seen);
        if (declared(st).includes(wanted)) return [{ file, node: st, name: wanted }];
      }
      return [];
    };
    const value = (e: ts.Expression): Found[] => {
      const v = unwrap(e);
      return ts.isIdentifier(v) ? local(v.text) : [{ file, node: v }];
    };
    for (const st of statements) {
      const isDefault = (ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined)?.some(
        (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
      );
      if (name === "default" && isDefault) return [{ file, node: st }];
      if (name === "default" && ts.isExportAssignment(st)) return value(st.expression);
      if (ts.isExportDeclaration(st)) {
        const from =
          st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : "";
        if (st.exportClause && ts.isNamedExports(st.exportClause)) {
          const e = st.exportClause.elements.find((x) => x.name.text === name);
          if (!e) continue;
          const inner = (e.propertyName ?? e.name).text;
          return from ? this.elsewhere(file, st, { from, name: inner }, seen) : local(inner);
        }
        if (!st.exportClause && from) {
          // `export * from "a-package"` may have it or not, so that says nothing.
          const found = this.elsewhere(file, st, { from, name }, seen).filter((x) => !x.of);
          if (found.length > 0) return found;
        }
      }
      if (!ts.isExpressionStatement(st) || !ts.isBinaryExpression(st.expression)) continue;
      const left = st.expression.left.getText(file.sf);
      const right = unwrap(st.expression.right);
      if (left === `exports.${name}` || left === `module.exports.${name}`) return value(right);
      if (left !== "module.exports") continue;
      if (name === "default") return value(right);
      if (!ts.isObjectLiteralExpression(right)) continue;
      const p = right.properties.find((x) => x.name?.getText(file.sf) === name);
      if (p && ts.isShorthandPropertyAssignment(p)) return local(name);
      if (p && ts.isPropertyAssignment(p)) return value(p.initializer);
      if (p) return [{ file, node: p }];
    }
    return name === "default" ? [] : local(name);
  }
  private elsewhere(file: Parsed, st: ts.Node, of: Imported, seen: Set<string>): Found[] {
    const target = this.locate(file.path, of.from);
    if (target?.text !== undefined) return this.find(parse(target), of.name ?? "default", seen);
    return this.isOwn(file.path, of.from) ? [] : [{ file, node: st, of }];
  }
}

/** `name` is the export's own name, "default", or undefined for the module as a whole. */
export type Imported = { from: string; name?: string };
export function importedAs(st: ts.Node, wanted: string): Imported | undefined {
  if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
    const from = st.moduleSpecifier.text;
    const clause = st.importClause;
    if (clause?.name?.text === wanted) return { from, name: "default" };
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) return named.name.text === wanted ? { from } : undefined;
    const e = named?.elements.find((x) => x.name.text === wanted);
    return e && { from, name: (e.propertyName ?? e.name).text };
  }
  // import express = require("express")
  if (ts.isImportEqualsDeclaration(st) && st.name.text === wanted) {
    const m = st.moduleReference;
    const from = ts.isExternalModuleReference(m) && ts.isStringLiteral(m.expression) && m.expression.text;
    return from ? { from } : undefined;
  }
  if (!ts.isVariableStatement(st)) return undefined;
  for (const d of st.declarationList.declarations) {
    let init = d.initializer && unwrap(d.initializer);
    if (init && ts.isAwaitExpression(init)) init = unwrap(init.expression);
    let member: string | undefined;
    if (init && ts.isPropertyAccessExpression(init)) {
      member = init.name.text; // require("./guards").check
      init = init.expression;
    }
    if (!init || !ts.isCallExpression(init) || !/^(require|import)$/.test(init.expression.getText()))
      continue;
    const [spec] = init.arguments;
    if (!spec || !ts.isStringLiteralLike(spec)) continue;
    if (ts.isIdentifier(d.name)) {
      if (d.name.text === wanted) return { from: spec.text, name: member };
    } else if (ts.isObjectBindingPattern(d.name)) {
      const e = d.name.elements.find((x) => ts.isIdentifier(x.name) && x.name.text === wanted);
      if (e) return { from: spec.text, name: (e.propertyName ?? e.name).getText() };
    }
  }
  return undefined;
}
