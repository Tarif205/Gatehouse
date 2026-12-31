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
import { routeCall } from "./express.js";
import type { Decorator } from "./fastify.js";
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
import { givenByName, type Handed, isRun, type Links, loopOf, nameOf, partOf, type Step } from "./values.js";

/** Why a helper is not shown, when there is nothing wrong with it. */
export const DID_NOT_FIT = "it did not fit";
export type NotShown = { name: string; why: string; file: string; line: number };
export type Range = [from: number, to: number];
/** `isMinor`: for what data looks like. It comes after everything else, and goes without a word. */
type Use = { name: string; member?: string; at: ts.Node; isMinor?: boolean };
/** Who asked for a helper: that is where it is said that it is missing. */
type Asker = Use & { file: Parsed };
/** A class or an object of functions. Only the members something asks for are picked from it. */
type Container = { file: Parsed; members: readonly ts.Node[]; of: ts.Node; isMinor?: boolean };

export const lineOf = (sf: ts.SourceFile, at: number) => sf.getLineAndCharacterOfPosition(at).line + 1;
export const contains = (outer: ts.Node, inner: ts.Node) => outer.pos <= inner.pos && inner.end <= outer.end;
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
  decoratorsOn(n).some((d) => /^((View|Child)?Entity|Schema|Table|ObjectType)$/.test(d)) ||
  (ts.isClassLike(n) &&
    n.members.some((m) =>
      decoratorsOn(m).some((d) => /Column$|^(PrimaryKey|Prop|Property|Field)$|To(One|Many)$/.test(d)),
    ));
/** A class that has fields and does nothing, such as what a route takes. */
const isData = (n: ts.Node) =>
  ts.isClassLike(n) &&
  !decoratorsOn(n).includes("Injectable") &&
  n.members.some((m) => ts.isPropertyDeclaration(m)) &&
  n.members.every((m) => ts.isConstructorDeclaration(m) || (ts.isPropertyDeclaration(m) && !isFunction(m)));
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

export class Picker {
  readonly ranges = new Map<Parsed, Range[]>();
  readonly notShown: NotShown[] = [];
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

  private readonly modules: Modules;
  private readonly ownPackages = new Set<string>();
  private readonly taken = new Set<ts.Node>();
  private readonly containers: Container[] = [];
  /** The members something asks for, and how far from the route: of one class when it is known which. */
  private readonly asked = new Map<ts.Node | "any", Map<string, number>>();
  private readonly otherRoutes = new Set<ts.Node>();
  /** The names to look for, by how many calls from the route they are. */
  private readonly queue: { file: Parsed; use: Use }[][] = [];
  /** What belongs to code that was picked, and is not named in it. */
  private belongs: { step: Step; depth: number }[] = [];
  /** Further away than any helper, such as what callers hand in: it waits until those are done. */
  private readonly later: { name?: string; step: Step; value?: ts.Node }[] = [];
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

  /** Takes a range as it is. For the route itself and what runs before it. */
  take(file: Parsed, from: number, to: number) {
    const list = this.ranges.get(file) ?? [];
    this.ranges.set(file, list);
    list.push([from, to]);
    this.size += sizeOf(file, from, to);
  }
  takeNode(file: Parsed, n: ts.Node) {
    if (this.taken.has(n)) return;
    this.taken.add(n);
    this.take(file, startOf(file.sf, n), n.end);
    this.follow(file, n);
  }
  /** `isPart`: it only says where something is, as the type of `this.orders` does. That is no call. */
  follow(file: Parsed, n: ts.Node, { isMinor = false, isPart = false } = {}) {
    const { steps, missing, of, docs } = this.links(file, n);
    const { names, members } = usesIn(n, (x) => docs?.has(x) ?? false);
    const depth = this.depth + (isPart ? 0 : 1);
    this.deepest = Math.max(this.deepest, depth);
    for (const { name, at } of members) {
      for (const c of of?.get(at) ?? (["any"] as const)) this.asks(name, c, depth);
    }
    const uses = names.map((use) => ({ file, use: { ...use, isMinor } }));
    const isLast = ({ use }: { use: Use }) => isMinor || LOGS.test(use.name);
    this.last.push(...uses.filter(isLast));
    const next = uses.filter((u) => !isLast(u));
    const rest = this.queue[depth] ?? [];
    this.queue[depth] = isPart ? [...next, ...rest] : [...rest, ...next];
    this.belongs.push(...steps.map((step) => ({ step, depth })));
    this.isNew ||= steps.length > 0;
    for (const m of missing) this.miss(m.name, m.why, m.file, m.at);
  }
  asks(name: string, of: ts.Node | "any" = "any", depth = this.depth) {
    const names = this.asked.get(of) ?? new Map<string, number>();
    this.asked.set(of, names);
    if ((names.get(name) ?? Number.POSITIVE_INFINITY) <= depth) return;
    names.set(name, depth);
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
    return this.ranges.get(file)?.some(([a, b]) => a <= from && to <= b) ?? false;
  }
  private fits(file: Parsed, ...pieces: Range[]) {
    return pieces.reduce((size, [from, to]) => size + sizeOf(file, from, to), this.size) <= this.most;
  }
  get tooBig() {
    return this.size > this.most;
  }

  /** A check that runs before the route. It is named when it does not fit. */
  takeCheck(step: Step, name = nameFor(step)) {
    const { file, call } = step;
    if (this.taken.has(call)) return;
    const end = (ts.isClassLike(call) && partsOf(call)?.pos) || call.end;
    if (this.fits(file, [startOf(file.sf, call), end])) this.takeStep(step);
    else this.miss(name, DID_NOT_FIT, file, call);
  }
  /** One that runs before the route, and hardly ever is a check: after everything the route calls. */
  takeLater(step: Step) {
    this.later.push({ step });
  }
  /** One call on a router, without the rest of its chain, and what it runs. Anything else as a whole. */
  takeStep({ file, call, args, leaveOut, isAlone, asks }: Step) {
    for (const name of asks ?? []) this.asks(name, call);
    if (this.taken.has(call)) return;
    const { sf } = file;
    const parts = ts.isClassLike(call) ? partsOf(call) : undefined;
    if (!isRun(call)) for (const n of leaveOut ?? []) this.otherRoutes.add(n);
    if (parts) return this.takeHead(file, call, parts);
    this.taken.add(call);
    if (isAlone || !isRun(call)) {
      // { method: "GET", url: "/x", handler }, which something else turns into a route
      this.take(file, startOf(sf, call), call.end);
      this.follow(file, call);
      if (isAlone) return;
      if (ts.isObjectLiteralExpression(call)) this.within(file, call.properties, call);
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
    let at = ts.isPropertyAccessExpression(call.expression) ? call.expression.expression.end : from;
    for (const n of leaveOut ?? []) {
      this.take(file, at, n.getStart(sf) + 1);
      at = n.end - 1;
    }
    this.take(file, at, call.end);
    for (const a of args) this.follow(file, a);
    this.around(file, call);
  }
  /** Of a class or an object of functions only this. Its parts come when something asks for them. */
  private takeHead(file: Parsed, n: ts.Node, parts: ts.NodeArray<ts.Node>, isMinor = false) {
    this.taken.add(n);
    this.take(file, startOf(file.sf, n), parts.pos);
    this.holds({ file, members: parts, of: n, isMinor });
    if (!ts.isClassLike(n) || isTable(n)) return;
    for (const d of ts.getDecorators(n) ?? []) this.follow(file, d, { isMinor, isPart: true });
    for (const h of n.heritageClauses ?? []) this.follow(file, h, { isMinor, isPart: true });
  }
  /** Its body, and of what it is given only what is used there. The rest something else may ask for. */
  private takeConstructor(file: Parsed, c: Made, by: Asker) {
    this.taken.add(c);
    if (this.fits(file, ...aroundGiven(file, c))) {
      for (const [from, to] of aroundGiven(file, c)) this.take(file, from, to);
      this.follow(file, c.body, { isMinor: by.isMinor });
      const used = new Set(usesIn(c.body).names.map((u) => u.name));
      for (const p of c.parameters) {
        const isUsed = !p.modifiers?.length || boundNames(p.name).some((n) => used.has(n));
        if (isUsed) this.helper(file, p, { ...by, name: p.name.getText(file.sf), at: p });
      }
    } else if (!by.isMinor) this.miss(by.name, DID_NOT_FIT, by.file, by.at);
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
      const now = this.queue[this.depth]?.shift();
      const next = now ? -1 : this.after.findIndex(({ depth }) => depth <= this.depth);
      if (now) this.resolve(now.file, now.use);
      else if (next >= 0) for (const a of this.after.splice(next, 1)) this.helper(a.file, a.node, a.by, true);
      else if (this.depth < this.deepest) {
        this.depth++;
        this.isNew = true;
      } else if (!this.further()) return;
    }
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
      if (next.value) this.follow(next.step.file, next.value);
      return true;
    }
    const last = this.last.shift();
    if (last) this.resolve(last.file, last.use);
    const shape = last ? undefined : this.shapes.shift();
    if (shape) this.takeShape(shape);
    return last !== undefined || shape !== undefined;
  }

  miss(name: string, why: string, file: Parsed, at: ts.Node) {
    const line = lineOf(file.sf, at.getStart(file.sf));
    const isSaid = (n: NotShown) => n.why === why || (n.file === file.path && n.line === line);
    if (this.notShown.some((n) => n.name === name && isSaid(n))) return;
    this.notShown.push({ name, why, file: file.path, line });
  }

  private takeAsked({ file, members, of, isMinor }: Container) {
    for (const m of members) {
      if (this.taken.has(m) || this.waiting.has(m) || !this.isAsked(m, of)) continue;
      const name = (m as ts.NamedDeclaration).name?.getText(file.sf) ?? unnamed(m);
      const by = { name, at: m, file, isMinor };
      if (isMade(m)) {
        // It runs when the app starts, and not for a request. What it is given is known at once.
        this.holds({ file, members: m.parameters.filter((p) => p.modifiers?.length), of, isMinor });
        if (m.body.statements.length > 0) this.putAfter(file, m, by, this.depth + 1);
        else this.waiting.add(m);
      } else if (isTable(of) && !isFunction(m)) this.wait(file, m, by);
      else this.helper(file, m, by);
    }
  }
  private isWanted(name: string, of: ts.Node | "any"): boolean {
    return (this.asked.get(of)?.get(name) ?? Number.POSITIVE_INFINITY) <= this.depth;
  }
  private isAsked(m: ts.Node, of: ts.Node): boolean {
    const name = (m as ts.NamedDeclaration).name;
    if (!name || !ts.isIdentifier(name)) return true;
    if (this.isWanted(name.text, of)) return true;
    // Another route has nothing to do with this one, unless this one calls it: `this.close(id)`.
    if (this.otherRoutes.has(m)) return false;
    // A field can also be for the class that this one extends, and we may not have the code of that.
    const isAlways =
      !isFunction(m) && !ts.isParameter(m) && !(this.isExact && ts.isClassLike(of) && !extendsOne(of));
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
    if (!isTable(node) && !isTable(node.parent)) this.follow(file, node, { isMinor: true });
  }

  /** Takes a helper if it still fits. Whoever asked for it is where a miss is reported. */
  private helper(file: Parsed, n: ts.Node, by: Asker, isItsTurn = false) {
    if (this.taken.has(n) || isApp(n) || (this.waiting.has(n) && !isItsTurn)) return;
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
    if (!isItsTurn && sizeOf(file, from, to) > this.most / 3) return this.putAfter(file, n, by);
    if (!this.fits(file, [from, to])) {
      if (!by.isMinor) this.miss(by.name, DID_NOT_FIT, by.file, by.at);
      return;
    }
    if (parts) return this.takeHead(file, n, parts, by.isMinor);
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
    this.follow(file, n, { isMinor: by.isMinor || isData(n), isPart });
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
      this.follow(file, one);
    } else if (!by.isMinor) this.miss(`${by.name}.${by.member}`, DID_NOT_FIT, by.file, by.at);
    return true;
  }

  /** Finds what a name stands for: near the use, at the top of the file, or in another file. */
  private resolve(file: Parsed, use: Use) {
    for (let n: ts.Node | undefined = use.at.parent; n; n = n.parent) {
      this.fromOutside(file, use, n);
      if (!ts.isBlock(n) && !ts.isSourceFile(n) && !ts.isModuleBlock(n)) continue;
      for (const st of n.statements) {
        const imported = importedAs(st, use.name);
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
    for (const f of found) this.helper(f.file, f.node, { ...use, file });
  }
}

/** What to call a check that has no name of its own. */
function nameFor({ call, args, file, isAlone }: Step): string {
  const first = args[0] ?? (isRun(call) && !isAlone ? call.arguments?.[0] : undefined);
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
const extendsOne = (c: ts.ClassLikeDeclaration) =>
  c.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword) ?? false;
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
