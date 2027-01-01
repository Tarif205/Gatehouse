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
  isOverload,
  Modules,
  type Parsed,
  parse,
  unwrap,
} from "./modules.js";
import type { CodeRoute } from "./reader.js";

export type RouteNote = { file: string; line: number; message: string };
/**
 * One piece of code that belongs to a route. Of a call on an app or a router, `args` are the parts that
 * are code to follow. Anything else is taken whole: an object that describes the route, a method, a
 * statement. Only of a class it is the head, because its members come when something asks for them.
 */
export type Step = {
  file: Parsed;
  call: ts.Node;
  args: ts.Node[];
  /** Written inside it and not this route's code: a function or methods that hold other routes. */
  leaveOut?: readonly ts.Node[];
  /** It is taken whole, and what is written around it does not belong to the route. */
  isAlone?: true;
  /** It hardly ever is a check, so it comes after everything the route calls. */
  isLast?: true;
  /** It may be a check, but what it uses for that comes after everything the route uses. */
  isApart?: true;
  /** What the framework calls on it by itself: `validate`. */
  asks?: readonly string[];
  /** What makes the app or router that it is about, the parameter that stands for one, or what it is in. */
  of?: ts.Node;
  /** What leads to `of`: `protect(app)` for the `app` in `protect`, or where a module is imported. */
  by?: readonly Step[];
};
/** Where something is written: in what, and what leads to that. */
export type Where = Required<Pick<Step, "of" | "by">>;
/** Something that may be a check, and whose code we do not have. The AI and the developer are told. */
export type Missing = { name: string; why: string; file: Parsed; at: ts.Node };
export const MAY_CHECK = "we could not follow it, and it may hold a check";
/** What a framework knows about a piece of code that is not written in it. */
export type Linked = {
  /** Other code that belongs to it, without being named in it. */
  steps: Step[];
  /** What it uses that we do not have. */
  missing: Missing[];
  /** For `this.orders.close(id)`, the classes that `close` can be of. None when it is a package's. */
  of?: ReadonlyMap<ts.Node, readonly ts.Node[]>;
  /** The parts of it that only write a page with documentation. What they name is not used. */
  docs?: ReadonlySet<ts.Node>;
};
export type Links = (file: Parsed, code: ts.Node) => Linked;
/** `before` is what runs before it: that is where a sign-in check usually is. */
export type AppRoute = CodeRoute & { route: Step[]; before: Step[] };
/** Words in the code of what runs before a route that is about who is asking. One without them comes last. */
export const ABOUT_PERSON =
  /auth|user|customer|member|account|session|cookie|token|jwt|forbid|\b40[13]\b|permission|role|tenant|api-?key|login|sign-?in|guard|verif|access/i;
/**
 * For a parameter of a function that sets up a part of the app, the calls that give it a value:
 * `checkOwner` in `module.exports = ({ checkOwner }) => { ... }` is only known where that is called.
 */
export type Handed = ReadonlyMap<ts.Node, readonly { step: Step; value: ts.Node }[]>;

export const VERBS = new Set(["get", "post", "put", "patch", "delete"]);
export const IS_CODE = /\.(ts|tsx|js|mjs|cjs)$/i;
/** Apps made in tests are not the app. */
export const IS_TEST = /(^|\/)(__(tests|mocks|e2e)__|tests?|specs?|e2e)\/|\.(test|spec)\.\w+$/i;

/** Whether a piece of code is in another one, or is that one. */
export const contains = (outer: ts.Node, inner: ts.Node | undefined) =>
  ts.findAncestor(inner, (n) => n === outer) !== undefined;
export const plain = (n: ts.Expression): ts.Expression => {
  const u = unwrap(n);
  return ts.isAwaitExpression(u) || ts.isNonNullExpression(u) ? plain(u.expression) : u;
};
/** What something is written in, past brackets and `as Check[]`: `const checks = ([...] as Check[])`. */
export function holderOf(n: ts.Node): ts.Node {
  let p = n.parent;
  while (ts.isExpression(p) && plain(p) === n) p = p.parent;
  return p;
}
export type AnyFunction = ts.FunctionLikeDeclaration;
/** Something a function is given: a whole parameter, or `app` in `({ app }) => ...`. */
export const isGiven = (n: ts.Node): n is ts.ParameterDeclaration | ts.BindingElement =>
  ts.isParameter(n) || (ts.isBindingElement(n) && ts.isParameter(n.parent.parent));
export const constructorOf = (c: ts.ClassLikeDeclaration) =>
  c.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !isOverload(m));
/** What a property is called, with or without quotes. */
export const nameOf = (n: ts.PropertyName) => n.getText().replace(/^["']|["']$/g, "");
/** `{ query: q }` takes it from `query`. */
export const takenFrom = (e: ts.BindingElement) =>
  (e.propertyName ?? e.name).getText().replace(/^["']|["']$/g, "");
/** The `check` of `{ check, db }`, or the whole when it has no such part. */
export const partOf = (whole: ts.Node, name: string | undefined): ts.Node =>
  (ts.isObjectLiteralExpression(whole) &&
    whole.properties.find((p) => p.name !== undefined && nameOf(p.name) === name)) ||
  whole;
export const isFunction = (n: ts.Node): n is AnyFunction => ts.isFunctionLike(n) && "body" in n;
export const functionAround = (n: ts.Node) => ts.findAncestor(n.parent, isFunction);
export const lineOf = (f: Parsed, n: ts.Node) =>
  f.sf.getLineAndCharacterOfPosition(n.getStart(f.sf)).line + 1;
export const isRun = (n: ts.Node): n is ts.CallExpression | ts.NewExpression =>
  ts.isCallExpression(n) || ts.isNewExpression(n);
/** The `get` of `router.get(...)`. */
export const calledMember = (c: ts.Node) =>
  ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression) ? c.expression.name : undefined;

/** What gets something new here: `auth` in `auth = check`, and `checks` in `checks.push(check)`. */
export function changedBy(n: ts.Node): ts.Expression | undefined {
  if (ts.isBinaryExpression(n)) {
    const { kind } = n.operatorToken; // also += and ??=
    const isChange = kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
    return isChange ? n.left : undefined;
  }
  const e = ts.isCallExpression(n) ? n.expression : undefined;
  const isMore = e && ts.isPropertyAccessExpression(e) && /^(push|unshift)$/.test(e.name.text);
  return isMore ? e.expression : undefined;
}

export class Values {
  protected readonly modules: Modules;
  protected readonly files: Parsed[];
  protected readonly following = new Set<ts.Node>();
  /** What a loop's variable stands for, while one round of that loop is read. */
  protected readonly round = new Map<ts.Node, { file: Parsed; item: ts.Expression }>();
  protected readonly notes: RouteNote[] = [];
  protected readonly handed = new Map<ts.Node, { step: Step; value: ts.Node }[]>();
  private readonly leads = new Map<ts.Node, Step[]>();
  /** What a list or a name gets after it was made: `modules.push(...)` and `path = ...`. By what it was. */
  protected readonly added = new Map<ts.Node, { raw: ts.Expression; file: Parsed; isWhole: boolean }[]>();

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

  /** For each piece of code, before anything is read: a list may be made in one file and filled in another. */
  protected findAdded(n: ts.Node, file: Parsed) {
    const to = changedBy(n);
    const of = to && this.value(to, file)?.node;
    if (!of) return;
    const isWhole = ts.isBinaryExpression(n);
    const all = isWhole ? [n.right] : [...(n as ts.CallExpression).arguments];
    const more = all.filter((raw) => plain(raw) !== of).map((raw) => ({ raw, file, isWhole }));
    if (more.length > 0) this.added.set(of, [...(this.added.get(of) ?? []), ...more]);
  }

  /** Once, or once for each item when the call is in a loop over a list that can be read. */
  protected eachRound(file: Parsed, call: ts.Node, read: () => void, isOneEach?: (body: ts.Node) => boolean) {
    const loop = loopAround(call);
    const list = loop && this.value(loop.over, file);
    if (!loop || !list || !ts.isArrayLiteralExpression(list.node)) return read();
    const more = this.added.get(list.node) ?? [];
    const items = [...list.node.elements.map((raw) => ({ raw, file: list.file })), ...more];
    // A list that is replaced by another one is not known.
    if (items.length === 0 || more.some((m) => m.isWhole)) return read();
    // What is made in the loop is another one each time. Read as one, their addresses would mix.
    if (isOneEach?.(loop.body)) return read();
    for (const { raw, file: from } of items) {
      this.round.set(loop.variable, { file: from, item: raw });
      read();
    }
    this.round.delete(loop.variable);
  }

  /** The calls that give a parameter its app, or the places where a module is imported. */
  protected leadsTo(to: ts.Node): Step[] {
    const known = this.leads.get(to) ?? [];
    this.leads.set(to, known); // the same list each time, so one that is found later is in it too
    return known;
  }
  protected lead(to: ts.Node, step: Step) {
    const known = this.leadsTo(to);
    if (!known.some((s) => s.call === step.call)) known.push(step);
  }
  /** A call on an app or a router, or one that is given it. `of` is what makes that, or the parameter. */
  protected stepOn(of: ts.Node, step: Step): Step {
    return { ...step, of, by: this.leadsTo(of) };
  }

  /** Remembers what a call gives to the function it runs. `but` is the parameter for the app itself. */
  protected hand(fn: AnyFunction, step: Step, but?: ts.Node) {
    const given = isRun(step.call) ? (step.call.arguments ?? []) : [];
    fn.parameters.forEach((p, i) => {
      const whole = given[i];
      if (!whole) return;
      for (const n of [p, ...(ts.isObjectBindingPattern(p.name) ? p.name.elements : [])]) {
        const known = this.handed.get(n) ?? [];
        if (n === but || known.some((h) => h.step.call === step.call)) continue;
        const key = ts.isBindingElement(n) ? (n.propertyName ?? n.name).getText() : undefined;
        this.handed.set(n, [...known, { step, value: partOf(whole, key) }]);
      }
    });
  }

  /**
   * `setup(app)`, `setup({ app, check })` and `new Routes(app)`. For each part of what is given that
   * `find` knows: what it is called inside, or nothing when that cannot be followed.
   */
  protected handedOver<T>(
    file: Parsed,
    call: ts.CallExpression | ts.NewExpression,
    find: (raw: ts.Expression) => T | undefined,
  ): { it: T; as?: ts.ParameterDeclaration | ts.BindingElement }[] {
    const known = [...(call.arguments ?? [])].flatMap((arg, i) => {
      const parts = ts.isObjectLiteralExpression(arg)
        ? arg.properties.map((p) => {
            const raw = ts.isPropertyAssignment(p) ? p.initializer : p.name;
            return { raw, key: p.name && nameOf(p.name) };
          })
        : [{ raw: arg, key: undefined }];
      return parts.flatMap(({ raw, key }) => {
        if (!raw || !ts.isExpression(raw) || ts.isStringLiteralLike(raw) || isFunction(raw)) return [];
        const it = find(raw);
        return it ? [{ it, i, key }] : [];
      });
    });
    if (known.length === 0) return [];
    const fn = this.value(call.expression, file);
    const run = fn && ts.isClassLike(fn.node) ? constructorOf(fn.node) : fn?.node;
    if (!run || !isFunction(run)) return known.map(({ it }) => ({ it }));
    return known.map(({ it, i, key }) => {
      const whole = run.parameters[i];
      const as = whole && key !== undefined ? givenAs(whole, key) : whole;
      this.hand(run, { file, call, args: [] }, as);
      return { it, as };
    });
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
      const given = whole && this.member(whole, (part.propertyName ?? part.name).getText());
      return given ?? (part.initializer && this.value(part.initializer, file)); // ({ path = "" })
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
      // The last one wins, as it does when the code runs.
      for (const p of [...node.properties].reverse()) {
        if (p.name && nameOf(p.name) === name) return this.settle({ file, node: p });
        const rest = ts.isSpreadAssignment(p) ? this.value(p.expression, file) : undefined;
        const found = rest && this.once(p, () => this.member(rest, name)); // it can be made of itself
        if (found) return found;
      }
      return undefined;
    }
    if (ts.isNewExpression(node)) {
      const made = this.value(node.expression, file);
      return made && this.member(made, name);
    }
    if (ts.isEnumDeclaration(node)) {
      const from = node.members.find((x) => nameOf(x.name) === name)?.initializer;
      return from && { file, node: from };
    }
    if (!ts.isClassLike(node)) return undefined;
    const m = node.members.find((x) => x.name?.getText(file.sf) === name && !isOverload(x));
    if (m && ts.isGetAccessor(m)) {
      const [first] = returned(m);
      return first && this.value(first, file);
    }
    if (m && !(ts.isPropertyDeclaration(m) && !m.initializer)) return this.settle({ file, node: m });
    const from = assigned(node, `this.${name}`);
    if (from) return this.value(from, file);
    // constructor(private app: Express)
    const p = constructorOf(node)?.parameters.find((x) => x.name.getText() === name);
    return p && { file, node: p };
  }

  /** `Router` of `express`, when the app's own file `./web.js` has `export { Router } from "express"`. */
  private through(file: Parsed, from: Imported): Imported {
    const target = this.modules.locate(file.path, from.from);
    if (target?.text === undefined || !IS_CODE.test(target.path)) return from;
    return this.modules.passedOn(parse(target), from.name ?? "default")?.of ?? from;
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
        if (d?.imported) return this.through(file, d.imported);
        if (!d?.node || !ts.isVariableDeclaration(d.node) || !d.node.initializer) return undefined;
        const whole = this.origin(d.node.initializer, file);
        if (ts.isIdentifier(d.node.name)) return whole;
        const e = d.node.name.elements.find((x) => ts.isBindingElement(x) && x.name.getText() === n.text);
        const from = e && ts.isBindingElement(e) && (e.propertyName ?? e.name).getText();
        return from ? memberOf(whole, from) : undefined;
      }
      if (ts.isPropertyAccessExpression(n)) return memberOf(this.origin(n.expression, file), n.name.text);
      if (ts.isCallExpression(n) && /^(require|import)$/.test(n.expression.getText(file.sf))) {
        const [spec] = n.arguments;
        return spec && ts.isStringLiteralLike(spec) ? this.through(file, { from: spec.text }) : undefined;
      }
      return undefined;
    });
  }

  /** The app's own code, and not a package or something built in. */
  protected isOwn(raw: ts.Expression, file: Parsed): boolean {
    let n = plain(raw);
    const given: ts.Expression[] = [];
    while (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n)) {
      if (ts.isCallExpression(n)) given.push(...n.arguments);
      if (ts.isCallExpression(n) && /^(require|import)$/.test(n.expression.getText(file.sf))) {
        const [spec] = n.arguments;
        return !spec || !ts.isStringLiteralLike(spec) || this.isOwnModule(file, { from: spec.text });
      }
      n = plain(n.expression);
    }
    if (!ts.isIdentifier(n)) return true;
    const d = this.lookup(n.text, n);
    if (d?.imported) return this.isOwnModule(file, d.imported);
    // Object.values(guards): what is built in passes on what it is given.
    if (!d?.node) return given.some((a) => !ts.isLiteralExpression(a) && this.isOwn(a, file));
    // const server = http.createServer(app)
    const from = ts.isVariableDeclaration(d.node) ? d.node.initializer : undefined;
    return from ? (this.once(n, () => this.isOwn(from, file)) ?? true) : true;
  }

  private isOwnModule(file: Parsed, from: Imported): boolean {
    return this.modules.isOwn(file.path, this.through(file, from).from);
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
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      // ROUTE.substring(1), to take a slash off
      const [from, more] = n.arguments;
      if (!/^(substring|slice)$/.test(n.expression.name.text) || more || !from) return undefined;
      if (!ts.isNumericLiteral(from)) return undefined;
      return this.text(n.expression.expression, file)?.slice(Number(from.text));
    }
    if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n)) return undefined;
    const v = this.value(n, file);
    // let path = "/a"; if (LIVE) path = "/b"; is not the same every time.
    if (!v || v.node === n || !ts.isExpression(v.node) || this.added.has(v.node)) return undefined;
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
export function givenAs(p: ts.ParameterDeclaration | ts.VariableDeclaration, key: string) {
  if (!ts.isObjectBindingPattern(p.name)) return undefined;
  return p.name.elements.find((e) => (e.propertyName ?? e.name).getText() === key);
}

type Loop = {
  over: ts.Expression;
  variable: ts.VariableDeclaration | ts.ParameterDeclaration;
  body: ts.Node;
};
/** `for (const x of list)`, or the function in `list.forEach((x) => ...)`. */
export function loopOf(n: ts.Node): Loop | undefined {
  if (ts.isForOfStatement(n)) {
    const list = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations : [];
    return list[0] && { over: n.expression, variable: list[0], body: n.statement };
  }
  if (!isFunction(n) || !ts.isCallExpression(n.parent)) return undefined;
  const e = n.parent.expression;
  if (n.parent.arguments[0] !== n || !ts.isPropertyAccessExpression(e)) return undefined;
  const [variable] = n.parameters;
  return variable && /^(forEach|map)$/.test(e.name.text)
    ? { over: e.expression, variable, body: n }
    : undefined;
}
/** The nearest loop around a call, inside the same function. */
function loopAround(call: ts.Node): Loop | undefined {
  const n = ts.findAncestor(call.parent, (a) => ts.isForOfStatement(a) || ts.isFunctionLike(a));
  return n && loopOf(n);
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
