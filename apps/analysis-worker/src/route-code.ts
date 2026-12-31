/**
 * Picks the code one operation uses, so that nothing else is sent to the AI.
 *
 * What is picked: the route itself, what runs before it in the same function (that is where a
 * sign-in check usually is), and every helper it calls, followed through imports into other
 * files. An ownership check in a helper is the difference between a safe tool and a leak, so a
 * helper that cannot be followed is never left out silently: it is named in `notShown`, the AI is
 * told, and so is the developer.
 *
 * The code is parsed, never run. When in doubt this picks too much rather than too little: it goes
 * by names, so two things with one name both come along.
 *
 * Known limits: a call through a value made while the program runs (`container.get("x").check()`)
 * cannot be followed or named, and code reached through a path alias is only named.
 */
import { createHash } from "node:crypto";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { expressApp, routeCall } from "./express.js";
import { type Decorator, type FastifyApp, type FastifyRoute, fastifyApp } from "./fastify.js";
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
import { pathsIn } from "./reader.js";
import { type AppRoute, givenByName, type Handed, loopOf, partOf, type Step } from "./values.js";
import type { Candidate } from "./work-list.js";

/**
 * The most code one question may carry, in characters. A free plan's minute holds one question of
 * about this size with its answer. Helpers furthest from the route are left out first, by name.
 */
export const MAX_CODE = 12_000;

export type NotShown = { name: string; why: string; file: string; line: number };
export type RouteCode =
  | {
      ok: true;
      /** The files as the AI is shown them: numbered lines, and a mark where something is left out. */
      files: { path: string; text: string }[];
      /** Which lines those are. The AI may cite no other. */
      shown: ReadonlyMap<string, ReadonlySet<number>>;
      notShown: NotShown[];
      /** The same code as syntax trees, for our own checks. Never sent. */
      picked: { sf: ts.SourceFile; ranges: readonly Range[] }[];
    }
  | { ok: false; reason: string };

export type Range = [from: number, to: number];
/** A class or an object of functions. Only the members something asks for are picked from it. */
type Container = { file: Parsed; members: readonly ts.Node[] };

const lineOf = (sf: ts.SourceFile, at: number) => sf.getLineAndCharacterOfPosition(at).line + 1;
const contains = (outer: ts.Node, inner: ts.Node) => outer.pos <= inner.pos && inner.end <= outer.end;
/** Where a piece of code starts, with the comments right above it: they are evidence too. */
function startOf(sf: ts.SourceFile, n: ts.Node): number {
  let start = n.getStart(sf);
  for (const c of (ts.getLeadingCommentRanges(sf.text, n.getFullStart()) ?? []).reverse()) {
    // After an empty line, a comment is about something else.
    if (/\n\s*\n/.test(sf.text.slice(c.end, start))) break;
    start = c.pos;
  }
  return start;
}

const isFunction = (n: ts.Node) =>
  ts.isMethodDeclaration(n) ||
  ts.isGetAccessor(n) ||
  ts.isSetAccessor(n) ||
  ((ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) &&
    n.initializer !== undefined &&
    (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)));

type Use = { name: string; member?: string; at: ts.Node };
/** Every name a piece of code refers to, and every `.member` it asks for. */
function usesIn(root: ts.Node): { names: Use[]; members: Set<string> } {
  const names: Use[] = [];
  const members = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n)) {
      members.add(n.name.text);
      if (ts.isIdentifier(n.expression)) {
        names.push({ name: n.expression.text, member: n.name.text, at: n });
      } else visit(n.expression);
      return;
    }
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      const isLabel =
        (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) &&
        p.name === n;
      if (!isLabel) names.push({ name: n.text, at: n });
      return;
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const from = n.propertyName ?? n.name;
      if (ts.isIdentifier(from)) members.add(from.text); // const { check } = guards
    }
    n.forEachChild(visit);
  };
  visit(root);
  return { names, members };
}

class Picker {
  readonly ranges = new Map<Parsed, Range[]>();
  readonly notShown: NotShown[] = [];
  /** Checks and helpers kept on the app itself. One comes along when something asks for its name. */
  kept: readonly Decorator[] = [];
  /** Where a function that sets up a part of the app gets its parameters from. */
  handed: readonly Handed[] = [];
  /** What a piece of code uses of the app and nothing adds to it. */
  unknownIn: FastifyApp["unknownIn"] = () => [];
  private readonly modules: Modules;
  private readonly ownPackages = new Set<string>();
  private readonly taken = new Set<ts.Node>();
  private readonly containers: Container[] = [];
  private readonly members = new Set<string>();
  private queue: { file: Parsed; use: Use }[] = [];
  /** What callers hand in: further away than any helper, so it waits until those are done. */
  private readonly later: { name: string; step: Step; value: ts.Node }[] = [];
  private size = 0;

  constructor(
    files: EvidenceFile[],
    private readonly most: number,
  ) {
    this.modules = new Modules(files);
    for (const f of files) {
      const name = /(^|\/)package\.json$/.test(f.path) && f.text?.match(/"name"\s*:\s*"([^"]+)"/)?.[1];
      if (name) this.ownPackages.add(name);
    }
  }

  /** Takes a range as it is. For the route itself and what runs before it. */
  take(file: Parsed, from: number, to: number) {
    const list = this.ranges.get(file) ?? [];
    this.ranges.set(file, list);
    list.push([from, to]);
    this.size += to - from;
  }
  takeNode(file: Parsed, n: ts.Node) {
    if (this.taken.has(n)) return;
    this.taken.add(n);
    this.take(file, startOf(file.sf, n), n.end);
    this.follow(file, n);
  }
  follow(file: Parsed, n: ts.Node) {
    const uses = usesIn(n);
    for (const m of uses.members) this.members.add(m);
    for (const use of uses.names) this.queue.push({ file, use });
    for (const m of this.unknownIn(file, n)) this.miss(m.name, m.why, m.file, m.at);
  }
  /** The class or object around the route. `self` is the member the route is in. */
  within(file: Parsed, members: readonly ts.Node[], self: ts.Node) {
    this.containers.push({ file, members: members.filter((m) => m !== self) });
  }
  private isTaken(file: Parsed, at: number) {
    return this.ranges.get(file)?.some(([from, to]) => from <= at && at < to) ?? false;
  }
  get tooBig() {
    return this.size > this.most;
  }

  /** A check that runs before the route. It is named when it does not fit. */
  takeCheck(step: Step, name = nameFor(step)) {
    if (this.taken.has(step.call)) return;
    const at = step.call.getStart(step.file.sf);
    if (this.size + step.call.end - at > this.most) {
      return this.miss(name, "it did not fit", step.file, step.call);
    }
    this.takeStep(step);
  }
  /** One call on a router, without the rest of its chain, and what it runs. */
  takeStep({ file, call, args, leaveOut }: Step) {
    if (this.taken.has(call)) return;
    this.taken.add(call);
    const { sf } = file;
    if (ts.isObjectLiteralExpression(call)) {
      // { method: "GET", url: "/x", handler }, which something else turns into a route
      this.take(file, startOf(sf, call), call.end);
      this.follow(file, call);
      this.within(file, call.properties, call);
      return this.around(file, call);
    }
    let first: ts.Expression = call; // what the chain is called on: `router`, or `router.route("/x")`
    const head = ts.isCallExpression(call) ? routeCall(call) : undefined;
    while (first !== head && ts.isCallExpression(first) && ts.isPropertyAccessExpression(first.expression)) {
      first = first.expression.expression;
    }
    let top: ts.Node = call;
    while (ts.isPropertyAccessExpression(top.parent) || ts.isCallExpression(top.parent)) top = top.parent;
    const from = ts.isExpressionStatement(top.parent) ? startOf(sf, top.parent) : first.getStart(sf);
    this.take(file, from, first.end);
    const link = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression.end : from;
    if (leaveOut) {
      this.take(file, link, leaveOut.getStart(sf) + 1);
      this.take(file, leaveOut.end - 1, call.end);
    } else this.take(file, link, call.end);
    for (const a of args) this.follow(file, a);
    this.around(file, call);
  }
  /** this.list, or handlers.list in the object this is written in */
  private around(file: Parsed, call: ts.Node) {
    for (let n: ts.Node = call; !ts.isSourceFile(n); n = n.parent) {
      const { parent } = n;
      // new Routes(app, guard): what its constructor keeps is found by name too, as `this.guard`
      const kept = ts.isConstructorDeclaration(n) ? (n.body?.statements.filter(setsMember) ?? []) : [];
      if (ts.isClassLike(parent)) this.within(file, [...parent.members, ...kept], n);
      else if (ts.isObjectLiteralExpression(parent)) this.within(file, parent.properties, n);
    }
  }

  /** Nearest first, so what is left out for size is what is furthest from the route. */
  finish() {
    for (;;) {
      const now = this.queue;
      this.queue = [];
      for (const { file, use } of now) this.resolve(file, use);
      for (const c of this.containers) {
        for (const m of c.members) {
          const name = (m as ts.NamedDeclaration).name;
          const asked = !isFunction(m) || !name || !ts.isIdentifier(name) || this.members.has(name.text);
          if (asked && !this.taken.has(m)) this.helper(c.file, m, name?.getText(c.file.sf) ?? "a member", m);
        }
      }
      for (const d of this.kept) {
        if (this.members.has(d.name) && !this.taken.has(d.step.call)) this.takeCheck(d.step);
      }
      if (this.queue.length > 0) continue;
      const next = this.later.shift();
      if (!next) return;
      this.takeCheck(next.step, next.name);
      this.follow(next.step.file, next.value);
    }
  }

  miss(name: string, why: string, file: Parsed, at: ts.Node) {
    const line = lineOf(file.sf, at.getStart(file.sf));
    const isSaid = (n: NotShown) => n.why === why || (n.file === file.path && n.line === line);
    if (this.notShown.some((n) => n.name === name && isSaid(n))) return;
    this.notShown.push({ name, why, file: file.path, line });
  }

  /** Takes a helper if it still fits. Whoever asked for it is where a miss is reported. */
  private helper(file: Parsed, n: ts.Node, name: string, at: ts.Node, atFile = file) {
    if (this.taken.has(n)) return;
    const object = objectOf(n);
    const members = ts.isClassDeclaration(n) ? n.members : object?.properties;
    const pruned = members?.some(isFunction) ? members : undefined;
    const from = startOf(file.sf, n);
    // Of a class or an object of functions, only its head here. Its members come when asked for.
    const to = pruned ? pruned.pos : n.end;
    if (this.size + to - from > this.most) return this.miss(name, "it did not fit", atFile, at);
    this.taken.add(n);
    this.take(file, from, to);
    if (!pruned) return this.follow(file, n);
    this.containers.push({ file, members: pruned });
    if (ts.isClassDeclaration(n)) for (const h of n.heritageClauses ?? []) this.follow(file, h);
  }

  /** Finds what a name stands for: near the use, at the top of the file, or in another file. */
  private resolve(file: Parsed, use: Use) {
    for (let n: ts.Node | undefined = use.at.parent; n; n = n.parent) {
      this.fromOutside(file, use, n);
      if (!ts.isBlock(n) && !ts.isSourceFile(n) && !ts.isModuleBlock(n)) continue;
      for (const st of n.statements) {
        const imported = importedAs(st, use.name);
        if (imported) {
          if (!this.taken.has(st)) {
            this.taken.add(st);
            this.take(file, st.getStart(file.sf), st.end);
          }
          return this.fromModule(file, use, imported);
        }
        if (declared(st).includes(use.name)) {
          // The statement the use is inside of is on show already, or is the whole program.
          if (!contains(st, use.at)) this.helper(file, st, use.name, use.at);
          return;
        }
      }
    }
  }

  /** A name that a loop or a caller fills in: `for (const check of checks)`, `setup(app, check)`. */
  private fromOutside(file: Parsed, use: Use, n: ts.Node) {
    const loop = loopOf(n);
    if (loop && boundNames(loop.variable.name).includes(use.name) && !this.taken.has(loop.variable)) {
      this.taken.add(loop.variable);
      const at = ts.isForOfStatement(n) ? n : loop.over;
      const start = at.getStart(file.sf);
      if (!this.isTaken(file, start)) this.take(file, start, bodyOf(loop.body).getStart(file.sf));
      this.follow(file, loop.over);
    }
    const p = ts.isFunctionLike(n) && n.parameters.find((x) => boundNames(x.name).includes(use.name));
    if (!p || !ts.isParameter(p)) return;
    const given = givenByName(p, use.name) ?? p;
    for (const { step, value } of this.handed.flatMap((h) => h.get(given) ?? [])) {
      const part = partOf(value, use.member);
      if (this.taken.has(part)) continue;
      this.taken.add(part);
      this.later.push({ name: use.name, step, value: part });
    }
  }

  private fromModule(file: Parsed, use: Use, { from, name }: Imported) {
    const target = this.modules.locate(file.path, from);
    const isLocal = target !== undefined || /^[.]/.test(from);
    // `@/lib/auth`, `~/auth`, `#auth`: the app's own code behind a nickname no tsconfig explains.
    if (!isLocal && this.modules.isOwn(file.path, from)) {
      return this.miss(use.name, `"${from}" is a path alias that could not be followed`, file, use.at);
    }
    if (!isLocal) {
      // Somebody else's package: the import line says which. One of the app's own is a helper.
      const [scope = "", rest = ""] = from.split("/");
      if (this.ownPackages.has(scope.startsWith("@") ? `${scope}/${rest}` : scope)) {
        this.miss(use.name, `"${from}" is another package of this app, not followed yet`, file, use.at);
      }
      return;
    }
    if (!target) return this.miss(use.name, `"${from}" was not found`, file, use.at);
    if (target.path.endsWith(".json"))
      return this.miss(use.name, `${target.path} holds data, not code`, file, use.at);
    if (target.text === undefined) {
      return this.miss(use.name, `${target.path} could not be read safely`, file, use.at);
    }
    const module = parse(target);
    // A whole module, asked for one member: only that member. `name` undefined means the whole.
    const wanted = name === undefined || name === "default" ? use.member : name;
    let found: Found[] = [];
    if (name === undefined && wanted) found = this.modules.exported(module, wanted);
    if (found.length === 0) found = this.modules.exported(module, name ?? "default");
    if (found.length === 0 && wanted) found = this.modules.exported(module, wanted);
    if (found.length === 0) {
      // Its own line says which package it comes from, as an import does.
      const passedOn = this.modules.passedOn(module, name ?? "default");
      if (!passedOn) return this.miss(use.name, `it was not found in ${target.path}`, file, use.at);
      found = [passedOn];
    }
    for (const f of found) this.helper(f.file, f.node, use.name, use.at, file);
  }
}

/** What to call a check that has no name of its own. */
function nameFor({ call, args, file }: Step): string {
  const first = args[0] ?? ("arguments" in call ? call.arguments?.[0] : undefined);
  return first?.getText(file.sf).slice(0, 60) ?? "a check";
}
/** `this.guard = guard;` */
const setsMember = (st: ts.Statement) =>
  ts.isExpressionStatement(st) &&
  ts.isBinaryExpression(st.expression) &&
  /^this\.\w+$/.test(st.expression.left.getText());
const bodyOf = (n: ts.Node) => (ts.isFunctionLike(n) && "body" in n && n.body ? (n.body as ts.Node) : n);

/** `const guards = { check() {} }`, or the object itself. */
function objectOf(n: ts.Node): ts.ObjectLiteralExpression | undefined {
  if (ts.isVariableStatement(n)) {
    const [d, second] = n.declarationList.declarations;
    const init = !second && d?.initializer && unwrap(d.initializer);
    return init && ts.isObjectLiteralExpression(init) ? init : undefined;
  }
  return ts.isObjectLiteralExpression(n) ? n : undefined;
}

/** The outermost statement that begins on a line, which is where the reader said the route is. */
function statementAt(sf: ts.SourceFile, line: number): ts.Statement | undefined {
  let found: ts.Statement | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (wanted(n) && lineOf(sf, n.getStart(sf)) === line) found = n as ts.Statement;
    else n.forEachChild(visit);
  };
  // The reader points at an `if`. It may share its line with the statement it is inside of.
  let wanted: (n: ts.Node) => boolean = ts.isIfStatement;
  visit(sf);
  wanted = (n) => ts.isStatement(n) && !ts.isBlock(n);
  visit(sf);
  return found;
}

export const stops = (n: ts.Statement): boolean =>
  ts.isReturnStatement(n) ||
  ts.isThrowStatement(n) ||
  (ts.isBlock(n) && n.statements.length > 0 && stops(n.statements.at(-1) as ts.Statement));

/** Could one address answer to both? `/tickets/{id}` and `/tickets/close` could. */
function mayOverlap(a: string, b: string): boolean {
  const [x, y] = [a.split("/"), b.split("/")];
  return x.length === y.length && x.every((s, i) => s === y[i] || /^\{/.test(s) || /^\{/.test(y[i] ?? ""));
}

/**
 * Whether a condition can only be true for another operation. Only a plain `===` joined with `&&`
 * counts. `path !== "/health" && !customer` names another address and is a sign-in check for this
 * one, so anything less than certain is kept.
 */
function isOnlyForAnother(condition: ts.Expression, file: Parsed, candidate: Candidate): boolean {
  const c = unwrap(condition);
  if (ts.isBinaryExpression(c)) {
    if (c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isOnlyForAnother(c.left, file, candidate) || isOnlyForAnother(c.right, file, candidate);
    }
    if (c.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false;
    const [value, asked] = ts.isStringLiteral(c.left) ? [c.left, c.right] : [c.right, c.left];
    if (!ts.isStringLiteral(value)) return false;
    const name = asked.getText(file.sf);
    if (/method$/i.test(name)) return value.text.toUpperCase() !== candidate.method.toUpperCase();
    return /(path|pathname|url)$/i.test(name) && !mayOverlap(value.text, candidate.path);
  }
  if (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression)) {
    const [arg] = c.arguments;
    if (c.expression.name.text !== "startsWith" || !arg || !ts.isStringLiteral(arg)) return false;
    if (!/(path|pathname|url)$/i.test(c.expression.expression.getText(file.sf))) return false;
    const known = candidate.path.split("{")[0] ?? "";
    return !known.startsWith(arg.text) && !(known !== candidate.path && arg.text.startsWith(known));
  }
  // `const m = path.match(/^...$/)`, then `if (m && ...)`.
  if (ts.isIdentifier(c)) {
    const paths = pathsIn(c, file.sf);
    return file.anchored.has(c.text) && paths.length === 1 && !mayOverlap(paths[0] as string, candidate.path);
  }
  return false;
}

/** A branch for some other address: not run for this one, so not this one's code. */
function isForAnother(st: ts.Statement, file: Parsed, candidate: Candidate): boolean {
  if (!ts.isIfStatement(st) || !isOnlyForAnother(st.expression, file, candidate)) return false;
  return !st.elseStatement || isForAnother(st.elseStatement, file, candidate);
}

function pickRoute(picker: Picker, file: Parsed, route: ts.Statement, candidate: Candidate) {
  const { sf } = file;
  const takeBranch = (n: ts.IfStatement) => {
    // Without its `else`: that is what happens for everybody else.
    picker.take(file, startOf(sf, n), n.thenStatement.end);
    picker.follow(file, n.expression);
    picker.follow(file, n.thenStatement);
  };
  if (ts.isIfStatement(route)) takeBranch(route);
  else picker.takeNode(file, route);

  let falls = ts.isIfStatement(route) && !stops(route.thenStatement);
  let inside: ts.Node = route;
  let sameCall = true; // until the function the route is in has been left
  for (let n: ts.Node | undefined = route.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (sameCall && ts.isBlock(n)) {
      const at = n.statements.indexOf(inside as ts.Statement);
      n.statements.forEach((st, i) => {
        // A function or type written here runs only if something asks for it by name.
        const isDeclaration = declared(st).length > 0 && !ts.isVariableStatement(st);
        if (i === at || (i > at && !falls) || isDeclaration || isForAnother(st, file, candidate)) return;
        picker.takeNode(file, st);
      });
    }
    if (sameCall && ts.isIfStatement(n)) {
      if (n.elseStatement && contains(n.elseStatement, inside)) {
        if (!isOnlyForAnother(n.expression, file, candidate)) takeBranch(n);
      } else {
        picker.take(file, n.getStart(sf), n.thenStatement.getStart(sf) + 1);
        picker.follow(file, n.expression);
      }
    }
    // `this.check()` in a class, or `guards.check()` in the object the route is written in.
    if (ts.isClassLike(n) || ts.isObjectLiteralExpression(n)) {
      picker.within(file, ts.isClassLike(n) ? n.members : n.properties, inside);
      if (ts.isClassLike(n)) for (const h of n.heritageClauses ?? []) picker.follow(file, h);
    }
    if (ts.isFunctionLike(n) && "body" in n && n.body) {
      if (sameCall) picker.take(file, n.getStart(sf), (n.body as ts.Node).getStart(sf) + 1);
      sameCall = false;
      falls = false;
    }
    inside = n;
  }
}

/** The route, and every check on the way to it from the app. */
function pickFromApp(picker: Picker, route: AppRoute | FastifyRoute) {
  for (const step of route.route) picker.takeStep(step);
  for (const step of route.before) picker.takeCheck(step);
}

/** One operation of an OpenAPI description, with the shared pieces it points at. */
function pickOperation(picker: Picker, file: EvidenceFile, candidate: Candidate): boolean {
  const sf = ts.parseJsonText(file.path, file.text ?? "");
  const p: Parsed = { path: file.path, sf: sf as unknown as ts.SourceFile, anchored: new Set() };
  const member = (n: ts.Node | undefined, name: string) => {
    if (!n || !ts.isObjectLiteralExpression(n)) return undefined;
    return n.properties.find(
      (x): x is ts.PropertyAssignment =>
        ts.isPropertyAssignment(x) &&
        ts.isStringLiteral(x.name) &&
        x.name.text.toLowerCase() === name.toLowerCase(),
    );
  };
  const root = sf.statements[0]?.expression;
  const path = member(member(root, "paths")?.initializer, candidate.openApiPath ?? candidate.path);
  const operation = member(path?.initializer, candidate.method);
  if (!path || !operation) return false;
  const seen = new Set<ts.Node>();
  const add = (n: ts.Node | undefined) => {
    if (!n || seen.has(n)) return;
    seen.add(n);
    picker.take(p, n.getStart(p.sf), n.end);
    const refs = (x: ts.Node) => {
      if (
        ts.isPropertyAssignment(x) &&
        /^"\$ref"$/.test(x.name.getText(p.sf)) &&
        ts.isStringLiteral(x.initializer)
      ) {
        const steps = x.initializer.text.replace(/^#\//, "").split("/");
        let at: ts.Node | undefined = root;
        let last: ts.PropertyAssignment | undefined;
        for (const s of steps) {
          last = member(at, s);
          at = last?.initializer;
        }
        add(last);
      }
      x.forEachChild(refs);
    };
    refs(n);
  };
  picker.take(p, path.getStart(p.sf), path.initializer.getStart(p.sf) + 1);
  add(member(path.initializer, "parameters"));
  add(operation);
  return true;
}

/** The picked code with its real line numbers, and a mark for every gap. */
function render(text: string, ranges: Range[]): { text: string; lines: Set<number>; kept: string[] } {
  const keep = new Uint8Array(text.length);
  for (const [from, to] of ranges) keep.fill(1, from, to);
  const out: string[] = [];
  const lines = new Set<number>();
  const all: string[] = [];
  let at = 0;
  let gap = false;
  text.split("\n").forEach((line, i) => {
    const end = at + line.length;
    // By character, not by line: a line may hold two things, and minified code is all one line.
    const kept = maskLine(line, keep.subarray(at, end));
    const blankInside = line.trim() === "" && keep[at] === 1;
    if (kept.trim() !== "" || blankInside) {
      if (gap) out.push(" ... | (code this operation does not use is left out)");
      gap = false;
      out.push(`${String(i + 1).padStart(4)} | ${kept}`);
      lines.add(i + 1);
      if (kept.trim() !== "") all.push(kept);
    } else if (line.trim() !== "") gap = true;
    at = end + 1;
  });
  if (gap && out.length > 0) out.push(" ... | (code this operation does not use is left out)");
  return { text: out.join("\n"), lines, kept: all };
}
function maskLine(line: string, keep: Uint8Array): string {
  let out = "";
  for (let i = 0; i < line.length; i++) out += keep[i] ? line[i] : " ";
  return out.trimEnd();
}

/** The route in the code, when it is one of an app whose framework we know. */
export function appRoute(candidate: Candidate, files: EvidenceFile[]): AppRoute | FastifyRoute | undefined {
  const { evidence, method } = candidate;
  if (!evidence) return undefined;
  const here = [...expressApp(files).routes, ...fastifyApp(files).routes].filter(
    (r) => r.file === evidence.file && r.line === evidence.line && r.method === method,
  );
  // One line may be two routes: a router or a plugin that is used in two places.
  const bare = (path: string) => path.replace(/\{[^}]*\}/g, "{}");
  return here.find((r) => bare(r.path) === bare(candidate.path)) ?? here[0];
}

/** Everything one operation uses, up to `most` characters of it. */
function pick(
  candidate: Candidate,
  files: EvidenceFile[],
  most: number,
): { ok: true; picker: Picker } | { ok: false; reason: string } {
  const source = candidate.evidence?.file ?? candidate.openApiFile;
  const file = files.find((f) => f.path === source);
  if (!file || file.text === undefined)
    return { ok: false, reason: "the code of this operation was not found" };

  const picker = new Picker(files, most);
  const route = appRoute(candidate, files);
  const missing = route && "missing" in route ? route.missing : undefined;
  const fastify = fastifyApp(files);
  picker.kept = fastify.decorators;
  picker.handed = [expressApp(files).handed, fastify.handed];
  if (missing) picker.unknownIn = fastify.unknownIn;
  if (route) pickFromApp(picker, route);
  else if (candidate.evidence) {
    const p = parse(file);
    const statement = statementAt(p.sf, candidate.evidence.line);
    if (!statement)
      return { ok: false, reason: "the code of this operation could not be picked out of its file" };
    pickRoute(picker, p, statement, candidate);
  } else if (!pickOperation(picker, file, candidate)) {
    return { ok: false, reason: "this operation was not found in the API description" };
  }
  if (picker.tooBig)
    return { ok: false, reason: "the code of this operation is too long to send in one question" };
  picker.finish();
  // Last, because what was found on the way says more about why.
  for (const m of missing ?? []) picker.miss(m.name, m.why, m.file, m.at);
  return { ok: true, picker };
}

/**
 * A hash of the operation's code, to tell later whether it changed. Null when a part of it could not
 * be followed: a change in there would go unseen. It is made without the limit on what is sent, so a
 * helper that did not fit counts too. Line numbers do not, because code above it moves them.
 */
export function codeHash(candidate: Candidate, files: EvidenceFile[]): string | null {
  const picked = pick(candidate, files, Number.POSITIVE_INFINITY);
  if (!picked.ok || picked.picker.notShown.length > 0) return null;
  const code = [...picked.picker.ranges]
    .map(([p, ranges]) => [p.path, render(p.sf.text, ranges).kept] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(code)).digest("hex");
}

export function routeCode(candidate: Candidate, files: EvidenceFile[]): RouteCode {
  const got = pick(candidate, files, MAX_CODE);
  if (!got.ok) return got;
  const { picker } = got;
  const shown = new Map<string, Set<number>>();
  const out = [...picker.ranges].map(([p, ranges]) => {
    const r = render(p.sf.text, ranges);
    shown.set(p.path, r.lines);
    return { path: p.path, text: r.text };
  });
  const picked = [...picker.ranges].map(([p, ranges]) => ({ sf: p.sf, ranges }));
  return { ok: true, files: out, shown, notShown: picker.notShown, picked };
}
