/**
 * Takes the pieces of code one operation uses: the route, what it calls, what that calls, and so on,
 * until nothing is new or the most that may be sent is reached. `route-code.ts` says where it starts.
 *
 * Nearest first, so what is left out for its size is what is furthest from the route. Near means by how
 * many calls: `this.orders.close(id)` is one call away, however many files it takes to find it. Each
 * helper that is left out, or cannot be followed, is named. Only what says how data looks is not: no
 * check is in it.
 *
 * It goes by names, so two things with one name both come along, unless the reader of the framework
 * knows what a name belongs to (`Linked.of` in values.ts).
 */
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { type Way, waysTo } from "./conditions.js";
import { routeCall } from "./express.js";
import type { Decorator } from "./fastify.js";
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
import {
  changedBy,
  contains,
  givenByName,
  type Handed,
  isRun,
  type Links,
  loopOf,
  nameOf,
  partOf,
  type Step,
} from "./values.js";

/** Why a helper is not shown, when there is nothing wrong with it. */
export const DID_NOT_FIT = "it did not fit";
export type NotShown = { name: string; why: string; file: string; line: number };
export type Range = [from: number, to: number];
/**
 * `worth`: "less" than what the route calls, so it comes after everything else. What is only for "data" does
 * as well, and goes without a word when it does not fit.
 * `isHanded`: a check or a route is made of it, as in `app.use(auth)`, or it decides about one. So it matters
 * what it gets later.
 * `away`: it may be a check (see `near`), and this is how many calls from the route it really is.
 */
type Use = { name: string; member?: string; at: ts.Node; worth?: Worth; isHanded?: boolean; away?: number };
type Worth = "less" | "data";
type How = { worth?: Worth; isPart?: boolean; isHanded?: boolean; away?: number };
/** That a member is used, and how far from the route: see `depth` and `away`. */
type Asked = { depth: number; away?: number };
/** Who asked for a helper: that is where it is said that it is missing. */
type Asker = Use & { file: Parsed };
/** A class or an object of functions. Only the members something asks for are picked from it. */
type Container = { file: Parsed; members: readonly ts.Node[]; of: ts.Node };

export const lineOf = (sf: ts.SourceFile, at: number) => sf.getLineAndCharacterOfPosition(at).line + 1;
/** Where a piece of code starts, with the comments right above it: they are evidence too. */
export function startOf(sf: ts.SourceFile, n: ts.Node): number {
  let start = n.getStart(sf);
  for (const c of (ts.getLeadingCommentRanges(sf.text, n.getFullStart()) ?? []).reverse()) {
    // After an empty line, a comment is about something else.
    if (/\n\s*\n/.test(sf.text.slice(c.end, start))) break;
    start = c.pos;
  }
  return start;
}

/** What a piece takes up in the question: its text and indent, the number of each line, and a mark for the gap. */
function sizeOf({ sf }: Parsed, from: number, to: number): number {
  const [a, b] = [sf.getLineAndCharacterOfPosition(from), sf.getLineAndCharacterOfPosition(to)];
  const indent = sf.text.slice(from - a.character, from).search(/\S|$/);
  const number = `${b.line + 1} | \n`.length;
  return indent + to - from + (b.line - a.line + 1) * number + " ... |\n".length;
}

const isFunction = (n: ts.Node) =>
  ts.isMethodDeclaration(n) ||
  ts.isGetAccessor(n) ||
  ts.isSetAccessor(n) ||
  ((ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) &&
    n.initializer !== undefined &&
    (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)));
/** The parts of a class or an object of functions. Undefined when it is taken as a whole. */
function partsOf(n: ts.Node): ts.NodeArray<ts.Node> | undefined {
  const parts = ts.isClassLike(n) ? n.members : objectOf(n)?.properties;
  return parts?.some(isFunction) ? parts : undefined;
}
const called = ({ expression: e }: ts.Decorator) => (ts.isCallExpression(e) ? e.expression : e).getText();
const decoratorsOn = (n: ts.Node): string[] =>
  ((ts.canHaveDecorators(n) && ts.getDecorators(n)) || []).map(called);

/** A table of the database. What it is related to is the rest of the database, and not followed. */
const isTable = (n: ts.Node) =>
  ts.isClassLike(n) &&
  n.members.some((m) =>
    decoratorsOn(m).some((d) => /Column$|^(PrimaryKey|Prop|Property|Field)$|To(One|Many)$/.test(d)),
  );
/** A class with fields, such as what a route takes. Asked of one that has no functions. */
const isData = (n: ts.Node) =>
  ts.isClassLike(n) && !decoratorsOn(n).includes("Injectable") && n.members.some(ts.isPropertyDeclaration);
/** Only says what data looks like. */
const isShape = (n: ts.Node) =>
  ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n) || isTable(n);
/** What an app is made of and how it is made. That is the whole app, and no code of one route. */
const isApp = (n: ts.Node) =>
  (ts.isClassLike(n) && decoratorsOn(n).includes("Module")) ||
  (ts.isVariableStatement(n) && /=\s*(await\s+)?NestFactory\s*\.\s*create/.test(n.getText()));

/** What writes down what happened. It is never a check, and it often leads to a lot of code. */
const LOGS = /logg(er|ing)/i;

/** `@Auth()`: what it is made of counts as being on the route itself. */
function isMark(at: ts.Node): boolean {
  const p = at.parent;
  return ts.isDecorator(p) || (ts.isCallExpression(p) && p.expression === at && ts.isDecorator(p.parent));
}

/** Every name a piece of code refers to, and every `.member` it asks for. */
function usesIn(root: ts.Node, isSkipped: (n: ts.Node) => boolean = () => false) {
  const names: Use[] = [];
  const members: { name: string; at: ts.Node }[] = [];
  const visit = (n: ts.Node) => {
    if (isSkipped(n)) return;
    if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression)) {
      members.push({ name: n.argumentExpression.text, at: n }); // this["orders"]
    }
    if (ts.isPropertyAccessExpression(n)) {
      members.push({ name: n.name.text, at: n });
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
      if (ts.isIdentifier(from)) members.push({ name: from.text, at: n }); // const { check } = guards
    }
    n.forEachChild(visit);
  };
  visit(root);
  return { names, members };
}

/** What is left of a range when these are cut out of it. They are in order. */
function without([from, to]: Range, cuts: readonly Range[]): Range[] {
  const out: Range[] = [];
  let at = from;
  for (const [a, b] of cuts) {
    if (b <= at || a >= to) continue;
    if (a > at) out.push([at, a]);
    at = b;
  }
  return at < to ? [...out, [at, to]] : out;
}

export class Picker {
  /** What is sent. `whole` is the same with what was cut out of it, for whoever goes through the code. */
  readonly ranges = new Map<Parsed, Range[]>();
  readonly whole = new Map<Parsed, Range[]>();
  readonly notShown: NotShown[] = [];
  /** Code that is never done for this operation, as what a handler does for another method. */
  never: ReadonlySet<ts.Node> = new Set();
  /**
   * Names of functions that are handed the request, where they are called, and how many calls from the route
   * that is. Who is asking is only known from the request. So these count as half as far, and so does what is
   * called like a check. That decides about the order, and about nothing else.
   */
  near: ReadonlyMap<ts.Node, number> = new Map();
  isCheck: (name: string) => boolean = () => false;
  /** Checks and helpers kept on the app itself. One comes along when something asks for its name. */
  kept: readonly Decorator[] = [];
  /** Where a function that sets up a part of the app gets its parameters from. */
  handed: readonly Handed[] = [];
  /** What belongs to a piece of code without being named in it, and what it uses that is missing. */
  links: Links = () => ({ steps: [], missing: [] });
  /** `links` knows of nearly every member what it belongs to, so a field that nobody asks for is not used. */
  isExact = false;
  /** Packages of which everybody knows what they do, so the line that imports them is not shown. */
  isKnown: (name: string) => boolean = () => false;

  private readonly cuts = new Map<Parsed, Range[]>();
  private readonly modules: Modules;
  private readonly ownPackages = new Set<string>();
  private readonly taken = new Set<ts.Node>();
  private readonly containers: Container[] = [];
  /** The members something asks for, and how far from the route: of one class when it is known which. */
  private readonly asked = new Map<ts.Node | "any", Map<string, Asked>>();
  private readonly otherRoutes = new Set<ts.Node>();
  /** The names to look for, by how many calls from the route they are. */
  private readonly queue: { file: Parsed; use: Use }[][] = [];
  private readonly checks: { file: Parsed; use: Use }[][] = [];
  /** What belongs to code that was picked, and is not named in it. */
  private belongs: { step: Step; depth: number }[] = [];
  /** Further away than any helper, such as what callers hand in: it waits until those are done. */
  private readonly later: { name?: string; step: Step; value?: ts.Node; isHanded?: boolean }[] = [];
  /** After those, what only says how data looks, and what writes a log. */
  private readonly last: { file: Parsed; use: Use }[] = [];
  private readonly shapes: { file: Parsed; node: ts.Node; by: Asker }[] = [];
  /** Pieces that would take a lot of the room, and what a class does when it is made: after what is as near. */
  private readonly after: { file: Parsed; node: ts.Node; by: Asker; depth: number }[] = [];
  private readonly waiting = new Set<ts.Node>();
  /** How many calls from the route the code is that is taken now, and the furthest that is known of. */
  private depth = 0;
  private deepest = 0;
  /** Something was asked for, or was found that may have it, since the last look. */
  private isNew = true;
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

  // --- what is taken ------------------------------------------------------------------------

  /** Takes a range, but for what is never done in it. For the route itself and what runs before it. */
  take(file: Parsed, from: number, to: number) {
    const [list, whole] = [this.ranges.get(file) ?? [], this.whole.get(file) ?? []];
    this.ranges.set(file, list);
    this.whole.set(file, whole);
    whole.push([from, to]);
    list.push(...without([from, to], this.cutsIn(file)));
    this.size += this.sizeOf(file, from, to);
  }
  private sizeOf(file: Parsed, from: number, to: number): number {
    return without([from, to], this.cutsIn(file)).reduce((size, piece) => size + sizeOf(file, ...piece), 0);
  }
  private cutsIn(file: Parsed): Range[] {
    const cuts = this.cuts.get(file) ?? cutsIn(file.sf, this.never);
    this.cuts.set(file, cuts);
    return cuts;
  }
  takeNode(file: Parsed, n: ts.Node) {
    if (this.taken.has(n)) return;
    this.taken.add(n);
    this.take(file, startOf(file.sf, n), n.end);
    this.follow(file, n);
  }
  /** `isPart`: it only says where something is, as the type of `this.orders` does. That is no call. */
  follow(file: Parsed, n: ts.Node, { worth, isPart, isHanded, away: here = this.depth }: How = {}) {
    const { steps, missing, of, docs } = this.links(file, n);
    const { names, members } = usesIn(n, (x) => this.never.has(x) || (docs?.has(x) ?? false));
    const depth = here + (isPart ? 0 : 1);
    this.deepest = Math.max(this.deepest, depth);
    const awayOf = (at: ts.Node, name: string) => {
      const isCalled = ts.isCallExpression(at.parent) && at.parent.expression === at;
      const isCheck = isCalled && !worth && this.isCheck(name);
      const away = this.near.get(at) ?? (isCheck ? depth : undefined);
      this.deepest = Math.max(this.deepest, Math.ceil((away ?? 0) / 2));
      return away;
    };
    for (const { name, at } of members) {
      const away = awayOf(at, name);
      const asked = away === undefined || worth ? { depth, away } : { depth: Math.ceil(away / 2), away };
      for (const c of of?.get(at) ?? (["any"] as const)) this.asks(name, c, asked);
    }
    const handed = isHanded ? handedIn(n) : [];
    const uses = names.map((use) => {
      const more = { worth, isHanded: handed.includes(use.at), away: awayOf(use.at, use.member ?? use.name) };
      return { file, use: { ...use, ...more } };
    });
    const next = this.queue[depth] ?? [];
    this.queue[depth] = next;
    const first: typeof next = [];
    for (const u of uses) {
      const { away } = u.use;
      if ((worth && away === undefined) || LOGS.test(u.use.name)) this.last.push(u);
      else if (away === undefined || worth) (isPart ? first : next).push(u);
      else this.checks[away] = [...(this.checks[away] ?? []), u];
    }
    next.unshift(...first);
    this.belongs.push(...steps.map((step) => ({ step, depth })));
    this.isNew ||= steps.length > 0;
    for (const m of missing) this.miss(m.name, m.why, m.file, m.at);
  }
  asks(name: string, of: ts.Node | "any" = "any", how: Asked = { depth: this.depth }) {
    const names = this.asked.get(of) ?? new Map<string, Asked>();
    this.asked.set(of, names);
    if ((names.get(name)?.depth ?? Number.POSITIVE_INFINITY) <= how.depth) return;
    names.set(name, how);
    this.isNew = true;
  }
  private holds(c: Container) {
    this.containers.push(c);
    this.isNew = true;
  }
  /** The class or object around the route. `self` is the member the route is in. */
  within(file: Parsed, members: readonly ts.Node[], self: ts.Node) {
    this.holds({ file, members: members.filter((m) => m !== self), of: self.parent });
  }
  private isTaken(file: Parsed, from: number, to = from + 1) {
    return this.whole.get(file)?.some(([a, b]) => a <= from && to <= b) ?? false;
  }
  private fits(file: Parsed, ...pieces: Range[]) {
    return pieces.reduce((size, [from, to]) => size + this.sizeOf(file, from, to), this.size) <= this.most;
  }
  get tooBig() {
    return this.size > this.most;
  }

  /** A check that runs before the route. It is named when it does not fit. */
  takeCheck(step: Step, name = nameFor(step)) {
    const { file, call } = step;
    if (this.taken.has(call)) return;
    if (this.fits(file, ...piecesOf(step))) this.takeStep(step);
    else this.miss(name, DID_NOT_FIT, file, call);
  }
  /** One that runs before the route, and hardly ever is a check: after everything the route calls. */
  takeLater(step: Step) {
    this.later.push({ step });
  }
  takeStep(step: Step) {
    const { call, asks } = step;
    for (const name of asks ?? []) this.asks(name, call);
    if (this.taken.has(call)) return;
    this.takeCode(step);
    // When it is not always done: what decides about that, here and where something leads here.
    const ways = waysTo(step);
    for (const way of ways) this.takeWay(way);
    // In what function or list that is written comes last: it only helps to read it.
    for (const { step: at, heads } of ways) {
      for (const head of heads) {
        if (!this.isTaken(at.file, ...head) && this.fits(at.file, head)) this.take(at.file, ...head);
      }
    }
  }
  /** What leads to a check. What it stands for is not followed, because that is how we came here. */
  private takeLead(step: Step) {
    const { file, call, args } = step;
    if (this.taken.has(call)) return;
    this.taken.add(call);
    if (!this.fits(file, ...piecesOf(step))) {
      return this.miss(call.getText(file.sf).slice(0, 60), DID_NOT_FIT, file, call);
    }
    for (const piece of piecesOf(step)) this.take(file, ...piece);
    for (const a of args) this.follow(file, a, { worth: "less" });
  }
  /** What leads there and what decides about it. */
  private takeWay({ step, conditions }: Way) {
    const { file } = step;
    this.takeLead(step);
    for (const { on, pieces } of conditions) {
      const rest = pieces.filter(([from, to]) => !this.isTaken(file, from, to));
      if (!this.fits(file, ...rest)) this.miss(on.getText(file.sf).slice(0, 60), DID_NOT_FIT, file, on);
      else for (const piece of rest) this.take(file, ...piece);
      this.follow(file, on, { worth: "less", isHanded: true });
    }
  }
  private takeCode(step: Step) {
    const { file, call, args, leaveOut, isAlone, isApart } = step;
    const parts = ts.isClassLike(call) ? partsOf(call) : undefined;
    if (!isRun(call)) for (const n of leaveOut ?? []) this.otherRoutes.add(n);
    if (parts) return this.takeHead(file, call, parts);
    this.taken.add(call);
    for (const piece of piecesOf(step)) this.take(file, ...piece);
    if (!isAlone && isRun(call)) for (const a of args) this.follow(file, a, { isHanded: true });
    else this.follow(file, call, isApart && { worth: "less" });
    if (isAlone) return;
    // { method: "GET", url: "/x", handler }, which something else turns into a route
    if (ts.isObjectLiteralExpression(call)) this.within(file, call.properties, call);
    this.around(file, call);
  }
  /** Of a class or an object of functions only this. Its parts come when something asks for them. */
  private takeHead(file: Parsed, n: ts.Node, parts: ts.NodeArray<ts.Node>, worth?: Worth) {
    this.taken.add(n);
    this.take(file, startOf(file.sf, n), parts.pos);
    this.holds({ file, members: parts, of: n });
    if (!ts.isClassLike(n) || isTable(n)) return;
    const said = [...(ts.getDecorators(n) ?? []), ...(n.heritageClauses ?? [])];
    for (const x of said) this.follow(file, x, { worth, isPart: true });
  }
  /** Its body, and of what it is given only what is used there. The rest something else may ask for. */
  private takeConstructor(file: Parsed, c: Made, by: Asker) {
    this.taken.add(c);
    if (this.fits(file, ...aroundGiven(file, c))) {
      for (const [from, to] of aroundGiven(file, c)) this.take(file, from, to);
      this.follow(file, c.body);
      const used = new Set(usesIn(c.body).names.map((u) => u.name));
      for (const p of c.parameters) {
        const isUsed = boundNames(p.name).some((n) => used.has(n));
        if (isUsed) this.helper(file, p, { ...by, name: p.name.getText(file.sf), at: p });
      }
    } else this.miss(by.name, DID_NOT_FIT, by.file, by.at);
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

  // --- what it leads to ---------------------------------------------------------------------

  finish() {
    for (;;) {
      this.settle();
      const now = this.nextCheck() ?? this.queue[this.depth]?.shift();
      const next = now ? -1 : this.after.findIndex(({ depth }) => depth <= this.depth);
      if (now) this.resolve(now.file, now.use);
      else if (next >= 0) for (const a of this.after.splice(next, 1)) this.helper(a.file, a.node, a.by, true);
      else if (this.depth < this.deepest) {
        this.depth++;
        this.isNew = true;
      } else if (!this.further()) return;
    }
  }
  private nextCheck() {
    for (const line of this.checks.slice(0, 2 * this.depth + 1)) {
      const next = line?.shift();
      if (next) return next;
    }
    return undefined;
  }
  /** Takes what is asked for by now, and what comes with that without being another call away. */
  private settle() {
    while (this.isNew) {
      this.isNew = false;
      for (const c of this.containers) this.takeAsked(c);
      const isNow = ({ depth }: { depth: number }) => depth <= this.depth;
      const belongs = this.belongs.filter(isNow);
      this.belongs = this.belongs.filter((b) => !isNow(b));
      for (const { step } of belongs) this.takeCheck(step);
      for (const d of this.kept) {
        if (this.isWanted(d.name, "any") && !this.taken.has(d.step.call)) this.takeCheck(d.step);
      }
    }
  }
  /** One thing that is worth less than any call. False when there is nothing left. */
  private further(): boolean {
    const next = this.later.shift();
    if (next) {
      this.takeCheck(next.step, next.name);
      if (next.value) this.follow(next.step.file, next.value, { isHanded: next.isHanded });
      return true;
    }
    const last = this.last.shift();
    if (last) this.resolve(last.file, last.use);
    const shape = last ? undefined : this.shapes.shift();
    if (shape) this.takeShape(shape);
    return last !== undefined || shape !== undefined;
  }

  miss(written: string, why: string, file: Parsed, at: ts.Node) {
    const name = written.replace(/\s+/g, " "); // it is shown in a list, on one line
    const line = lineOf(file.sf, at.getStart(file.sf));
    const isSaid = (n: NotShown) => n.why === why || (n.file === file.path && n.line === line);
    if (this.notShown.some((n) => n.name === name && isSaid(n))) return;
    this.notShown.push({ name, why, file: file.path, line });
  }

  private takeAsked({ file, members, of }: Container) {
    for (const m of members) {
      if (this.taken.has(m) || this.waiting.has(m) || isOverload(m) || !this.isAsked(m, of)) continue;
      const name = (m as ts.NamedDeclaration).name?.getText(file.sf) ?? unnamed(m);
      const { away } = this.asked.get(of)?.get(name) ?? this.asked.get("any")?.get(name) ?? {};
      const by = { name, at: m, file, away };
      if (isMade(m)) {
        // It runs when the app starts, and not for a request. What it is given is known at once.
        this.holds({ file, members: m.parameters.filter((p) => p.modifiers?.length), of });
        if (m.body.statements.length > 0) this.putAfter(file, m, by, this.depth + 1);
        else this.waiting.add(m);
      } else if (isTable(of) && !isFunction(m)) this.wait(file, m, by);
      else this.helper(file, m, by);
    }
  }
  private isWanted(name: string, of: ts.Node | "any"): boolean {
    return (this.asked.get(of)?.get(name)?.depth ?? Number.POSITIVE_INFINITY) <= this.depth;
  }
  private isAsked(m: ts.Node, of: ts.Node): boolean {
    const name = (m as ts.NamedDeclaration).name;
    if (!name || !ts.isIdentifier(name)) return true;
    if (this.isWanted(name.text, of)) return true;
    // Another route has nothing to do with this one, unless this one calls it: `this.close(id)`.
    if (this.otherRoutes.has(m)) return false;
    // A field can also be for the class that this one extends, and we may not have the code of that.
    const isAlways = !isFunction(m) && !ts.isParameter(m) && (!this.isExact || extendsOne(of));
    return isAlways || this.isWanted(name.text, "any");
  }
  private putAfter(file: Parsed, node: ts.Node, by: Asker, depth = this.depth) {
    this.waiting.add(node);
    this.after.push({ file, node, by, depth });
    this.deepest = Math.max(this.deepest, depth);
  }
  private wait(file: Parsed, node: ts.Node, by: Asker) {
    if (!this.waiting.has(node)) this.shapes.push({ file, node, by });
    this.waiting.add(node);
  }
  private takeShape({ file, node }: { file: Parsed; node: ts.Node }) {
    const from = startOf(file.sf, node);
    if (this.taken.has(node) || !this.fits(file, [from, node.end])) return;
    this.taken.add(node);
    this.take(file, from, node.end);
    if (!isTable(node) && !isTable(node.parent)) this.follow(file, node, { worth: "data" });
  }

  /** Takes a helper if it still fits. Whoever asked for it is where a miss is reported. */
  private helper(file: Parsed, n: ts.Node, by: Asker, isItsTurn = false) {
    if (this.taken.has(n) || isApp(n)) return;
    if (isMade(n)) return this.takeConstructor(file, n, by);
    if (this.takeChoice(file, n, by)) return;
    const parts = partsOf(n);
    // What a route takes is worth more than what it gives back, or what is in the database.
    const isTaken = this.depth === 1 && ts.findAncestor(by.at, ts.isParameter) !== undefined;
    if (!parts && (isShape(n) || (isData(n) && !isTaken))) return this.wait(file, n, by);
    const from = startOf(file.sf, n);
    const comma = ts.isParameter(n) && file.sf.text[n.end] === "," ? 1 : 0;
    const to = (parts?.pos ?? n.end) + comma;
    // A name from inside code that is taken already, as a variable of a function is.
    if (this.isTaken(file, from, to)) return void this.taken.add(n);
    // What the route itself hands the request to, or is wrapped in, decides who gets in: that may take more.
    const room = this.most / (by.away === 1 ? 2 : 3);
    if (!isItsTurn && this.sizeOf(file, from, to) > room) return this.putAfter(file, n, by);
    if (!this.fits(file, [from, to])) {
      if (by.worth !== "data") this.miss(by.name, DID_NOT_FIT, by.file, by.at);
      return;
    }
    if (parts) return this.takeHead(file, n, parts, by.worth);
    this.taken.add(n);
    this.take(file, from, to);
    const { parent } = n;
    if (isMade(parent) && parent.body.statements.length === 0 && !this.taken.has(parent)) {
      this.taken.add(parent);
      const pieces = aroundGiven(file, parent);
      if (this.fits(file, ...pieces)) for (const piece of pieces) this.take(file, ...piece);
    }
    // `private orders: OrdersService` says what `this.orders` is.
    const isPart = ts.isParameter(n) || (ts.isPropertyDeclaration(n) && !isFunction(n)) || isMark(by.at);
    this.follow(file, n, { worth: isData(n) ? "data" : by.worth, isPart, away: by.away });
  }
  /** `Status.Open` and `rights.seeOrders`: of a long list of values only the one that is used. */
  private takeChoice(file: Parsed, list: ts.Node, by: Asker): boolean {
    const all = ts.isEnumDeclaration(list)
      ? list.members
      : partsOf(list)
        ? undefined
        : objectOf(list)?.properties;
    const one = [...(all ?? [])].find((m) => m.name !== undefined && nameOf(m.name) === by.member);
    if (!all || !one) return false;
    if (this.taken.has(one)) return true;
    this.taken.add(one);
    const pieces: Range[] = [
      [list.getStart(file.sf), all.pos],
      [one.getStart(file.sf), one.end + (file.sf.text[one.end] === "," ? 1 : 0)],
    ];
    if (this.fits(file, ...pieces)) {
      for (const [from, to] of pieces) this.take(file, from, to);
      this.follow(file, one, { worth: by.worth });
    } else if (by.worth !== "data" && !isShape(list)) {
      this.miss(`${by.name}.${by.member}`, DID_NOT_FIT, by.file, by.at);
    }
    return true;
  }

  /** `let auth = open; if (LIVE) auth = check;` and `checks.push(check)`, each with what decides about it. */
  private takeChanges(file: Parsed, made: ts.Node, { name, member }: Use) {
    for (const call of changesOf(member ? [name, `${name}.${member}`] : [name], made.parent)) {
      if (this.isTaken(file, call.getStart(file.sf), call.end)) continue;
      this.belongs.push({ step: { file, call, args: [], isAlone: true, of: made }, depth: this.depth });
      this.isNew = true;
    }
  }

  /** Finds what a name stands for: near the use, at the top of the file, or in another file. */
  private resolve(file: Parsed, use: Use) {
    for (let n: ts.Node | undefined = use.at.parent; n; n = n.parent) {
      this.fromOutside(file, use, n);
      if (!ts.isBlock(n) && !ts.isSourceFile(n) && !ts.isModuleBlock(n)) continue;
      for (const st of n.statements) {
        const imported = importedAs(st, use.name);
        if (use.isHanded && (imported || declared(st).includes(use.name))) this.takeChanges(file, st, use);
        if (imported) {
          if (!this.taken.has(st) && !this.isKnown(imported.from) && !this.saysNothing(file, use, imported)) {
            this.taken.add(st);
            const line: Range = [st.getStart(file.sf), st.end];
            if (this.fits(file, line)) this.take(file, ...line);
          }
          return this.fromModule(file, use, imported);
        }
        if (declared(st).includes(use.name)) {
          // The statement the use is inside of is on show already, or is the whole program.
          if (!contains(st, use.at)) this.helper(file, st, { ...use, file });
          return;
        }
      }
    }
  }

  /** `import { check } from "./guard"`, when `check` is shown with the name of its own file above it. */
  private saysNothing(file: Parsed, use: Use, { from, name }: Imported): boolean {
    return name === use.name && this.modules.locate(file.path, from)?.text !== undefined;
  }

  /** A name that a loop or a caller fills in: `for (const check of checks)`, `setup(app, check)`. */
  private fromOutside(file: Parsed, use: Use, n: ts.Node) {
    const loop = loopOf(n);
    if (loop && boundNames(loop.variable.name).includes(use.name) && !this.taken.has(loop.variable)) {
      this.taken.add(loop.variable);
      const at = ts.isForOfStatement(n) ? n : loop.over;
      const head: Range = [at.getStart(file.sf), bodyOf(loop.body).getStart(file.sf)];
      if (!this.isTaken(file, head[0])) {
        if (this.fits(file, head)) this.take(file, ...head);
        else this.miss(use.name, DID_NOT_FIT, file, use.at);
      }
      this.follow(file, loop.over, { isHanded: use.isHanded });
    }
    const p = ts.isFunctionLike(n) && n.parameters.find((x) => boundNames(x.name).includes(use.name));
    if (!p || !ts.isParameter(p)) return;
    const given = givenByName(p, use.name) ?? p;
    for (const { step, value } of this.handed.flatMap((h) => h.get(given) ?? [])) {
      const part = partOf(value, use.member);
      if (this.taken.has(part)) continue;
      this.taken.add(part);
      this.later.push({ name: use.name, step, value: part, isHanded: use.isHanded });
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
    for (const f of found) {
      if (use.isHanded) this.takeChanges(f.file, f.node, { ...use, name: f.name ?? use.name });
      this.helper(f.file, f.node, { ...use, file });
    }
  }
}

/** What is left out of a file because it is never done. */
export function cutsIn(sf: ts.SourceFile, never: ReadonlySet<ts.Node>): Range[] {
  // Half of an expression stays, because without it nobody can read the other half.
  const here = [...never].filter((n) => n.getSourceFile() === sf && !ts.isExpression(n));
  return here.map((n) => cutOf(sf, n)).sort(([a], [b]) => a - b);
}
/** What goes when a piece of code is never done: what is in the brackets of a branch, or all of it. */
function cutOf(sf: ts.SourceFile, n: ts.Node): Range {
  if (ts.isBlock(n)) return [n.getStart(sf) + 1, n.end - 1];
  const { parent } = n;
  if (ts.isIfStatement(parent)) {
    // Without brackets, an `if` or an `else` that is left alone would be about the next line.
    if (n === parent.elseStatement) return [parent.thenStatement.end, n.end];
    if (!parent.elseStatement) return cutOf(sf, parent);
  }
  return [startOf(sf, n), n.end + (ts.isObjectLiteralExpression(n.parent) && sf.text[n.end] === "," ? 1 : 0)];
}

/** The names that are used as they are: `auth`, `[auth]`, `{ preHandler: auth }`, `!isOpen`. Not inside of a call. */
function handedIn(n: ts.Node): ts.Node[] {
  if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) return [n];
  if (isRun(n) || ts.isFunctionLike(n)) return [];
  const out: ts.Node[] = [];
  n.forEachChild((c) => {
    out.push(...handedIn(c));
  });
  return out;
}
/** Each place in there where one of these names gets something new. */
function changesOf(names: string[], scope: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    const to = changedBy(n)?.getText();
    if (to !== undefined && names.includes(to)) out.push(n);
    n.forEachChild(visit);
  };
  visit(scope);
  return out;
}

/** What is shown of a step: of a call on a router without the rest of its chain, of a class only its head. */
function piecesOf({ file: { sf }, call, leaveOut, isAlone }: Step): Range[] {
  if (isAlone || !isRun(call)) {
    return [[startOf(sf, call), (ts.isClassLike(call) && partsOf(call)?.pos) || call.end]];
  }
  let first: ts.Expression = call; // what the chain is called on: `router`, or `router.route("/x")`
  const head = ts.isCallExpression(call) ? routeCall(call) : undefined;
  while (first !== head && ts.isCallExpression(first) && ts.isPropertyAccessExpression(first.expression)) {
    first = first.expression.expression;
  }
  let top: ts.Node = call;
  while (ts.isPropertyAccessExpression(top.parent) || ts.isCallExpression(top.parent)) top = top.parent;
  const from = ts.isExpressionStatement(top.parent) ? startOf(sf, top.parent) : first.getStart(sf);
  const on = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression : undefined;
  const pieces: Range[] = on ? [[from, first.end]] : [];
  let at = on?.end ?? from;
  for (const n of leaveOut ?? []) {
    pieces.push([at, n.getStart(sf) + 1]);
    at = n.end - 1;
  }
  return [...pieces, [at, call.end]];
}
/** What to call a check that has no name of its own. */
function nameFor({ call, args, file, isAlone }: Step): string {
  const first = isAlone ? undefined : (args[0] ?? (isRun(call) ? call.arguments?.[0] : undefined));
  const own = (call as ts.NamedDeclaration).name ?? (isAlone ? call : undefined);
  return (first ?? own)?.getText(file.sf).slice(0, 60) ?? "a check";
}
/** A constructor that is given something. */
type Made = ts.ConstructorDeclaration & { body: ts.Block };
const isMade = (n: ts.Node): n is Made =>
  ts.isConstructorDeclaration(n) && n.body !== undefined && n.parameters.length > 0;
/** `constructor(` and `) { ... }` */
const aroundGiven = ({ sf }: Parsed, c: Made): Range[] => [
  [startOf(sf, c), c.parameters.pos],
  [c.parameters.end, c.end],
];
const unnamed = (m: ts.Node) =>
  ts.isConstructorDeclaration(m) ? `constructor of ${m.parent.name?.text ?? "a class"}` : "a member";
const extendsOne = (n: ts.Node) =>
  ts.isClassLike(n) && !!n.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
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
