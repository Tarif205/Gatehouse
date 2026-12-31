/**
 * What a name or an expression in an app's code stands for, followed through variables, objects,
 * classes and imports. Shared by the readers of each web framework.
 *
 * By parsing only. Nothing is imported or run, and what cannot be followed is `undefined`.
 */
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import {
  boundNames,
  declared,
  type Found,
  type Imported,
  importedAs,
  Modules,
  type Parsed,
  parse,
  unwrap,
} from "./modules.js";
import type { CodeRoute } from "./reader.js";

export type RouteNote = { file: string; line: number; message: string };
/**
 * One piece of code that belongs to a route: a call, or an object that describes the route.
 * `args` is the part of it that is code to follow.
 */
export type Step = {
  file: Parsed;
  call: ts.CallExpression | ts.NewExpression | ts.ObjectLiteralExpression;
  args: ts.Expression[];
  /** A function written inside it that holds other routes: those are not this route's code. */
  leaveOut?: ts.Node;
};
/** `before` is what runs before it: that is where a sign-in check usually is. */
export type AppRoute = CodeRoute & { route: Step[]; before: Step[] };

export const VERBS = new Set(["get", "post", "put", "patch", "delete"]);
export const IS_CODE = /\.(ts|tsx|js|mjs|cjs)$/i;
/** Apps made in tests are not the app. */
const IS_TEST = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e)\/|\.(test|spec)\.\w+$/i;

export const plain = (n: ts.Expression): ts.Expression => {
  const u = unwrap(n);
  return ts.isAwaitExpression(u) || ts.isNonNullExpression(u) ? plain(u.expression) : u;
};
export type AnyFunction = ts.FunctionLikeDeclaration;
/** Something a function is given: a whole parameter, or `app` in `({ app }) => ...`. */
export const isGiven = (n: ts.Node): n is ts.ParameterDeclaration | ts.BindingElement =>
  ts.isParameter(n) || (ts.isBindingElement(n) && ts.isParameter(n.parent.parent));
export const isFunction = (n: ts.Node): n is AnyFunction => ts.isFunctionLike(n) && "body" in n;
export const functionAround = (n: ts.Node) => ts.findAncestor(n.parent, isFunction);
export const lineOf = (f: Parsed, n: ts.Node) =>
  f.sf.getLineAndCharacterOfPosition(n.getStart(f.sf)).line + 1;
/** The `get` of `router.get(...)`. */
export const calledMember = (c: Step["call"]) =>
  !ts.isObjectLiteralExpression(c) && ts.isPropertyAccessExpression(c.expression)
    ? c.expression.name
    : undefined;

export class Values {
  protected readonly modules: Modules;
  protected readonly files: Parsed[];
  protected readonly following = new Set<ts.Node>();
  /** What a loop's variable stands for, while one round of that loop is read. */
  protected readonly round = new Map<ts.Node, { file: Parsed; item: ts.Expression }>();
  protected readonly notes: RouteNote[] = [];

  constructor(files: readonly EvidenceFile[]) {
    this.modules = new Modules(files);
    this.files = files
      .filter((f) => f.text !== undefined && IS_CODE.test(f.path) && !IS_TEST.test(f.path))
      .map(parse);
  }

  protected note(file: Parsed, at: ts.Node, message: string) {
    const line = lineOf(file, at);
    if (this.notes.some((n) => n.file === file.path && n.line === line)) return;
    this.notes.push({ file: file.path, line, message });
  }
  protected once<T>(n: ts.Node, follow: () => T): T | undefined {
    if (this.following.has(n)) return undefined;
    this.following.add(n);
    try {
      return follow();
    } finally {
      this.following.delete(n);
    }
  }

  /** Once, or once for each item when the call is in a loop over a list that can be read. */
  protected eachRound(file: Parsed, call: ts.Node, read: () => void, isOneEach?: (body: ts.Node) => boolean) {
    const loop = loopAround(call);
    const list = loop && this.value(loop.over, file);
    const items = list && ts.isArrayLiteralExpression(list.node) ? [...list.node.elements] : [];
    if (!loop || !list || items.length === 0) return read();
    // What is made in the loop is another one each time. Read as one, their addresses would mix.
    if (isOneEach?.(loop.body)) return read();
    for (const item of items) {
      this.round.set(loop.variable, { file: list.file, item });
      read();
    }
    this.round.delete(loop.variable);
  }

  // --- what a name or an expression stands for ---------------------------------------------

  /** The nearest thing with this name: a parameter, a variable, a function, a class or an import. */
  protected lookup(name: string, from: ts.Node) {
    for (let n: ts.Node | undefined = from.parent; n; n = n.parent) {
      if (ts.isFunctionLike(n)) {
        const p = n.parameters.find((x) => boundNames(x.name).includes(name));
        if (p) return { node: (givenByName(p, name) ?? p) as ts.Node };
      }
      // for (const r of routers): what it holds is not known, but it is not nothing.
      if ((ts.isForOfStatement(n) || ts.isForStatement(n)) && n.initializer) {
        const list = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations : [];
        const d = list.find((x) => boundNames(x.name).includes(name));
        if (d) return { node: d as ts.Node };
      }
      if (!ts.isBlock(n) && !ts.isSourceFile(n) && !ts.isModuleBlock(n)) continue;
      for (const st of n.statements) {
        const imported = importedAs(st, name);
        if (imported) return { imported };
        if (!declared(st).includes(name)) continue;
        if (!ts.isVariableStatement(st)) return { node: st as ts.Node };
        const d = st.declarationList.declarations.find((x) => boundNames(x.name).includes(name));
        if (d) return { node: d as ts.Node };
      }
    }
    return undefined;
  }

  /** Follows names and members until something is made, written or declared. */
  protected value(raw: ts.Expression, file: Parsed): Found | undefined {
    const n = plain(raw);
    return this.once(n, () => {
      if (ts.isIdentifier(n)) {
        const d = this.lookup(n.text, n);
        if (d?.imported) return this.imported(file, d.imported);
        return d?.node && this.settle({ file, node: d.node, name: n.text });
      }
      if (ts.isPropertyAccessExpression(n)) {
        if (n.expression.kind === ts.SyntaxKind.ThisKeyword) {
          const around = ts.findAncestor(n, ts.isClassLike);
          return around && this.member({ file, node: around }, n.name.text);
        }
        const whole = this.value(n.expression, file);
        const found = whole && this.member(whole, n.name.text);
        // require("./x").default, where `require("./x")` was already taken as what it exports.
        return found ?? (n.name.text === "default" ? whole : undefined);
      }
      if (ts.isCallExpression(n) && /^(require|import)$/.test(n.expression.getText(file.sf))) {
        const [spec] = n.arguments;
        return spec && ts.isStringLiteralLike(spec) ? this.imported(file, { from: spec.text }) : undefined;
      }
      return { file, node: n };
    });
  }
  protected settle(f: Found): Found | undefined {
    const { file, node, name } = f;
    const round = this.round.get(node) ?? this.round.get(node.parent?.parent);
    if (round && (ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isBindingElement(node))) {
      const whole = this.value(round.item, round.file);
      const part = ts.isBindingElement(node) ? node : givenByName(node, name ?? "");
      if (!part) return ts.isIdentifier(node.name) ? whole : undefined;
      return whole && this.member(whole, (part.propertyName ?? part.name).getText());
    }
    if (ts.isVariableStatement(node)) {
      const all = node.declarationList.declarations;
      const d = all.find((x) => name && boundNames(x.name).includes(name)) ?? all[0];
      return d && this.settle({ file, node: d, name });
    }
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        const from = node.initializer ?? assigned(node.getSourceFile(), node.name.text);
        return from && this.value(from, file);
      }
      const e = node.name.elements.find((x) => ts.isBindingElement(x) && x.name.getText() === name);
      if (!e || !ts.isBindingElement(e) || !node.initializer) return undefined;
      const whole = this.value(node.initializer, file);
      return whole && this.member(whole, (e.propertyName ?? e.name).getText());
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      const d = this.lookup(node.name.text, node);
      if (d?.imported) return this.imported(file, d.imported);
      return d?.node && this.settle({ file, node: d.node, name: node.name.text });
    }
    if (ts.isPropertyAssignment(node) || (ts.isPropertyDeclaration(node) && node.initializer)) {
      return this.value(node.initializer as ts.Expression, file);
    }
    return ts.isExpression(node) ? this.value(node, file) : f;
  }
  protected imported(file: Parsed, { from, name }: { from: string; name?: string }): Found | undefined {
    const target = this.modules.locate(file.path, from);
    if (target?.text === undefined || !IS_CODE.test(target.path)) return undefined;
    const module = parse(target);
    const [found] = this.modules.exported(module, name ?? "default");
    if (found) return this.settle(found);
    return name === undefined ? { file: module, node: module.sf } : undefined;
  }
  protected member({ file, node }: Found, name: string): Found | undefined {
    if (ts.isSourceFile(node)) {
      const [found] = this.modules.exported(file, name);
      return found && this.settle(found);
    }
    if (ts.isObjectLiteralExpression(node)) {
      const p = node.properties.find((x) => x.name?.getText(file.sf) === name);
      return p && this.settle({ file, node: p });
    }
    if (ts.isNewExpression(node)) {
      const made = this.value(node.expression, file);
      return made && this.member(made, name);
    }
    if (!ts.isClassLike(node)) return undefined;
    const m = node.members.find((x) => x.name?.getText(file.sf) === name);
    if (m && ts.isGetAccessor(m)) {
      const [first] = returned(m);
      return first && this.value(first, file);
    }
    if (m && !(ts.isPropertyDeclaration(m) && !m.initializer)) return this.settle({ file, node: m });
    const from = assigned(node, `this.${name}`);
    if (from) return this.value(from, file);
    // constructor(private app: Express)
    const p = node.members
      .find(ts.isConstructorDeclaration)
      ?.parameters.find((x) => x.name.getText() === name);
    return p && { file, node: p };
  }

  /** The package something comes from: `Router` of `express`. No name means the package as a whole. */
  protected origin(raw: ts.Expression, file: Parsed): Imported | undefined {
    const n = plain(raw);
    const memberOf = (whole: Imported | undefined, name: string): Imported | undefined =>
      whole && (whole.name === undefined || whole.name === "default")
        ? { from: whole.from, name }
        : undefined;
    return this.once(n, () => {
      if (ts.isIdentifier(n)) {
        const d = this.lookup(n.text, n);
        if (d?.imported) return d.imported;
        if (!d?.node || !ts.isVariableDeclaration(d.node) || !d.node.initializer) return undefined;
        const whole = this.origin(d.node.initializer, file);
        if (ts.isIdentifier(d.node.name)) return whole;
        const e = d.node.name.elements.find((x) => ts.isBindingElement(x) && x.name.getText() === n.text);
        const from = e && ts.isBindingElement(e) && (e.propertyName ?? e.name).getText();
        return from ? memberOf(whole, from) : undefined;
      }
      if (ts.isPropertyAccessExpression(n)) return memberOf(this.origin(n.expression, file), n.name.text);
      if (ts.isCallExpression(n) && n.expression.getText(file.sf) === "require") {
        const [spec] = n.arguments;
        return spec && ts.isStringLiteralLike(spec) ? { from: spec.text } : undefined;
      }
      return undefined;
    });
  }

  /** The app's own code, and not a package or something built in. */
  protected isOwn(raw: ts.Expression, file: Parsed): boolean {
    let n = plain(raw);
    while (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n)) {
      if (ts.isCallExpression(n) && n.expression.getText(file.sf) === "require") {
        const [spec] = n.arguments;
        return !spec || !ts.isStringLiteralLike(spec) || this.isOwnModule(file, spec.text);
      }
      n = plain(n.expression);
    }
    if (!ts.isIdentifier(n)) return true;
    const d = this.lookup(n.text, n);
    if (d?.imported) return this.isOwnModule(file, d.imported.from);
    if (!d?.node) return false;
    // const server = http.createServer(app)
    const from = ts.isVariableDeclaration(d.node) ? d.node.initializer : undefined;
    return from ? (this.once(n, () => this.isOwn(from, file)) ?? true) : true;
  }

  protected isOwnModule(file: Parsed, from: string): boolean {
    return (
      /^(\.|@\/|~|#)/.test(from) ||
      this.modules.shortcut(file.path, from).length > 0 ||
      this.modules.locate(file.path, from) !== undefined
    );
  }

  /** Text that is the same every time the program runs. */
  protected text(raw: ts.Expression, file: Parsed): string | undefined {
    const n = plain(raw);
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isTemplateExpression(n)) {
      let out = n.head.text;
      for (const s of n.templateSpans) {
        const part = this.text(s.expression, file);
        if (part === undefined) return undefined;
        out += part + s.literal.text;
      }
      return out;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [a, b] = [this.text(n.left, file), this.text(n.right, file)];
      return a === undefined || b === undefined ? undefined : a + b;
    }
    if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n)) return undefined;
    const v = this.value(n, file);
    if (!v || v.node === n || !ts.isExpression(v.node)) return undefined;
    const { node } = v;
    return this.once(node, () => this.text(node, v.file));
  }
}

/** The part of `{ app, config: c }` that makes this name. */
export function givenByName(p: ts.ParameterDeclaration | ts.VariableDeclaration, name: string) {
  if (!ts.isObjectBindingPattern(p.name)) return undefined;
  return p.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === name);
}
/** The part of `{ app: server }` that takes the caller's `app`. */
export function givenAs(p: ts.ParameterDeclaration, key: string) {
  if (!ts.isObjectBindingPattern(p.name)) return undefined;
  return p.name.elements.find((e) => (e.propertyName ?? e.name).getText() === key);
}

type Loop = { over: ts.Expression; variable: ts.Node; body: ts.Node };
/** The nearest loop around a call: what it goes over, its variable, and what it does. */
function loopAround(call: ts.Node): Loop | undefined {
  for (let n = call.parent; n; n = n.parent) {
    if (ts.isForOfStatement(n)) {
      const list = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations : [];
      return list[0] && { over: n.expression, variable: list[0], body: n.statement };
    }
    if (!ts.isFunctionLike(n)) continue;
    const { parent } = n;
    if (!ts.isCallExpression(parent) || parent.arguments[0] !== (n as ts.Node)) return undefined;
    const e = parent.expression;
    if (!ts.isPropertyAccessExpression(e) || !/^(forEach|map)$/.test(e.name.text)) return undefined;
    return n.parameters[0] && { over: e.expression, variable: n.parameters[0], body: n };
  }
  return undefined;
}

/** What `name = ...` gives it, for a name that is declared first and filled in later. */
export function assigned(scope: ts.Node, name: string): ts.Expression | undefined {
  let out: ts.Expression | undefined;
  const visit = (n: ts.Node) => {
    if (
      !out &&
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      n.left.getText() === name
    ) {
      out = n.right;
    }
    n.forEachChild(visit);
  };
  visit(scope);
  return out;
}

export function returned(fn: AnyFunction): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    if (!ts.isFunctionLike(n)) n.forEachChild(visit);
  };
  fn.body.forEachChild(visit);
  return out;
}
