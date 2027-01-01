/**
 * What decides whether a piece of code is run at all. A check that is only switched on in production is
 * no check anywhere else, so whoever is shown the check is shown this with it:
 *
 *   if (LIVE) app.use(check);       also `else`, `LIVE && ...`, `LIVE ? ... : ...` and `switch`
 *   if (!LIVE) return;              in front of it, in the same function; also `break` and `continue`
 *   if (LIVE) protect(app);         when the check is inside of `protect`
 *   providers: LIVE ? checks : []   when the check is in the list `checks`
 *   try { ... } catch { ... }       around it: when something else goes wrong first, it is never added
 *
 * By parsing only. A function that is called without the app is looked for by its name, in its own file.
 *
 * Known limit: such a function when another file calls it.
 */
import ts from "typescript";
import { calledMember, contains, holderOf, isFunction, isRun, type Step } from "./values.js";

type Piece = [from: number, to: number];
export type Condition = {
  /** What is asked: `LIVE`. For a `return` that is always done, that `return`. */
  on: ts.Node;
  /** How it is written around the code: `if (LIVE) {`, `} else {`, or all of `if (!LIVE) return;`. */
  pieces: Piece[];
};
/**
 * A step that is not always done, or that leads to one. `heads` say in what it is written, when something
 * leads there: `function protect(app) {`, `checks = [`, or `imports: [` and `class AppModule {`.
 */
export type Way = { step: Step; conditions: Condition[]; heads: Piece[] };

/** Where the code of a branch, a list or a function begins, after its bracket. */
const into = (n: ts.Node) => {
  const at = n.getStart();
  return /[{[(]/.test(n.getSourceFile().text.charAt(at)) ? at + 1 : at;
};

/** The condition that `n` is directly under, if there is one. */
function conditionAt(n: ts.Node): Condition[] {
  const p = n.parent;
  const start = p.getStart();
  if (ts.isCaseOrDefaultClause(p)) {
    const { parent: cases } = p;
    const head: Piece = [cases.parent.getStart(), cases.getStart() + 1];
    return [{ on: cases.parent.expression, pieces: [head, [start, p.statements.pos]] }];
  }
  if (ts.isTryStatement(p) && n === p.tryBlock && p.catchClause) {
    const { catchClause } = p;
    const pieces: Piece[] = [
      [start, into(n)],
      [n.end - 1, catchClause.end],
    ];
    return [{ on: catchClause, pieces }];
  }
  if (ts.isCatchClause(p)) return [{ on: p.getFirstToken() ?? p, pieces: [[start, into(n)]] }];
  if (calledMember(p)?.text === "registerWhen") {
    // ConditionalModule.registerWhen(AuthModule, "AUTH"), as Nest has it
    const [, on] = (p as ts.CallExpression).arguments;
    const pieces: Piece[] = [
      [start, n.getStart()],
      [n.end, p.end],
    ];
    return on ? [{ on, pieces }] : [];
  }
  if (ts.isBinaryExpression(p)) {
    const isEither = /^(&&|\|\||\?\?)$/.test(p.operatorToken.getText());
    return isEither && n === p.right ? [{ on: p.left, pieces: [[start, n.getStart()]] }] : [];
  }
  const [on, then] = ts.isIfStatement(p)
    ? [p.expression, p.thenStatement]
    : ts.isConditionalExpression(p)
      ? [p.condition, p.whenTrue]
      : [];
  if (!on || !then || n === on) return [];
  const pieces: Piece[] = [[start, into(then)]];
  if (n !== then) pieces.push([then.end - (ts.isBlock(then) ? 1 : 0), into(n)]);
  return [{ on, pieces }];
}

/** What a `break` or a `continue` is about: the loop or the `switch` around it, or what has its label. */
const leftBy = (n: ts.BreakOrContinueStatement) =>
  ts.findAncestor(n, (a) =>
    n.label
      ? ts.isLabeledStatement(a) && a.label.text === n.label.text
      : ts.isIterationStatement(a, false) || (ts.isBreakStatement(n) && ts.isSwitchStatement(a)),
  );
/** Each way out of a statement that also skips what comes behind it. */
function leavesIn(st: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    const isOut = ts.isBreakOrContinueStatement(n) && !contains(st, leftBy(n));
    if (isOut || ts.isReturnStatement(n)) out.push(n);
    n.forEachChild(visit);
  };
  visit(st);
  return out;
}
/**
 * `if (!LIVE) return;` in front of `n`: what comes after it is only done when that is not so, and never
 * after a `return` on its own. Only what is behind `made` counts, when that is in here: without it there is
 * no app at all.
 */
function leftBefore(n: ts.Node, made?: ts.Node): Condition[] {
  const p = n.parent;
  if (!("statements" in p)) return [];
  const all = p.statements as ts.NodeArray<ts.Statement>;
  const from = all.findIndex((st) => made && contains(st, made)) + 1;
  return all
    .slice(from, all.indexOf(n as ts.Statement))
    .flatMap(leavesIn)
    .map((leave) => {
      const all: Condition[] = [];
      for (let x = leave; x !== p; x = x.parent) all.push(...conditionAt(x));
      const pieces: Piece[] = [...all.flatMap((c) => c.pieces), [leave.getStart(), leave.end]];
      return { on: all[0]?.on ?? leave, pieces };
    });
}

/** The variable or the member that a list or a function is kept in, also one that gets it later. */
const keeps = (p: ts.Node) =>
  ts.isVariableDeclaration(p) ||
  ts.isPropertyAssignment(p) ||
  ts.isPropertyDeclaration(p) ||
  (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken)
    ? p
    : undefined;
/** How a function is called in its own file: `protect`, or `.protect` for a member. */
function calledAs(n: ts.Node): string | undefined {
  if (ts.isConstructorDeclaration(n)) return n.parent.name?.text;
  if (!isFunction(n)) return undefined;
  const kept = keeps(holderOf(n));
  if (kept && ts.isBinaryExpression(kept)) {
    const { left } = kept; // guards.protect = () => ...
    return ts.isPropertyAccessExpression(left) ? `.${left.name.text}` : left.getText();
  }
  const name = (kept ?? n).name?.getText();
  const isMember = kept ? !ts.isVariableDeclaration(kept) : ts.isMethodDeclaration(n);
  return name && isMember ? `.${name}` : name;
}
const calls = new WeakMap<ts.SourceFile, Map<string, ts.Node[]>>();
/** Every call in a file that is written like this. */
function callsOf(sf: ts.SourceFile, name: string): ts.Node[] {
  let all = calls.get(sf);
  if (!all) {
    const found = new Map<string, ts.Node[]>();
    const visit = (n: ts.Node) => {
      n.forEachChild(visit);
      if (!isRun(n)) return;
      const member = calledMember(n);
      const key = member ? `.${member.text}` : n.expression.getText();
      found.set(key, [...(found.get(key) ?? []), n]);
    };
    visit(sf);
    calls.set(sf, found);
    all = found;
  }
  return all.get(name) ?? [];
}

/** `function protect(app) {`, `protect = (app) => {`, `class AuthModule {`, `checks = [` or `imports: [`. */
function headOf(n: ts.Node): Piece[] {
  if (ts.isSourceFile(n)) return [];
  if (ts.isClassLike(n)) {
    const from = n.modifiers?.at(-1)?.end ?? n.getStart();
    return [[from + n.getSourceFile().text.slice(from).search(/\S/), n.members.pos]];
  }
  const kept = keeps(holderOf(n));
  const code = isFunction(n) ? n.body : kept && n;
  return code ? [[(kept ?? n).getStart(), into(code)]] : [];
}

/** What decides about a step where it is written, and the calls that lead there. */
function around({ file, call, of, by = [] }: Step) {
  const conditions: Condition[] = [];
  const heads: Piece[] = [];
  let callers = by;
  let n = call;
  // What the step is about, or is in, is only made in here: a condition further out is about all of that.
  for (; !ts.isSourceFile(n) && !(of && contains(n, of)); n = n.parent) {
    const name = n === call ? undefined : calledAs(n);
    if (name) {
      // One that calls itself is not led to by that.
      const own = callsOf(file.sf, name).filter((c) => !contains(n, c));
      if (own.length > 0) callers = own.map((c): Step => ({ file, call: c, args: [], of, by }));
      break;
    }
    conditions.push(...leftBefore(n, of), ...conditionAt(n));
    heads.push(...headOf(n));
  }
  return { conditions, heads: [...heads, ...headOf(n)], callers };
}

/**
 * When a step is not always done: the step itself, and then what leads to it, each with what decides
 * about it. Nothing when it is always done. Each is looked at once, however many ways there are to it.
 */
export const waysTo = (step: Step): Way[] => look(step, new Map()).ways;

type Often = "always" | "at times";
/** `seen`: what is known by now. Undefined for what is being looked at, as a call that leads to itself. */
function look(step: Step, seen: Map<ts.Node, Often | undefined>): { often?: Often; ways: Way[] } {
  if (seen.has(step.call)) return { often: seen.get(step.call), ways: [] };
  seen.set(step.call, undefined);
  const { conditions, heads, callers } = around(step);
  const above = callers.map((c) => ({ step: c, ...look(c, seen) }));
  const isLed = above.some((a) => a.often === "at times");
  const isAlways = above.length === 0 || above.some((a) => a.often === "always");
  // Neither, when only what it leads to itself leads here: then something else has to say it.
  const often = isLed || conditions.length > 0 ? "at times" : isAlways ? "always" : undefined;
  seen.set(step.call, often);
  if (often !== "at times") return { often, ways: [] };
  // Under a condition here and always there: both are said, for they may be about two apps.
  const always = isLed ? above.find((a) => a.often === "always") : undefined;
  const also = always ? [{ step: always.step, conditions: [], heads: [] }] : [];
  const led = above.flatMap((a) => a.ways);
  return { often, ways: [{ step, conditions, heads: isLed ? heads : [] }, ...also, ...led] };
}
