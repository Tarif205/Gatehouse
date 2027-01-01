/**
 * For which methods a handler of Next.js does something, and what of its code is never done for one.
 *
 * In the older kind of route one function gets every method, and asks `req.method` what to do. Each
 * method is an operation of its own. The AI must not see the code of the others with it: a check that
 * only `POST` has would look like one that `GET` has too.
 *
 * A condition that is about something else as well may be met or not, so only what is certainly not done is
 * left out. And when the code does not say which method it is for, the careful answer is given: `GET` would
 * tell the developer that a tool only reads, so that is only said of code in which nothing looks like a change.
 */
import ts from "typescript";
import type { Parsed } from "./modules.js";
import { calleeOf, type Handler, isVerb, METHODS, NextRequest, type VerbMap } from "./next-request.js";
import { calledMember, contains, functionAround, isFunction, isGiven, nameOf, plain } from "./values.js";

/** Stands for a method that the code never names. */
const ANOTHER = "another";

/** A method that is named, and where. */
export type Word = { word: string; file: Parsed; at: ts.Node };
type Asked = { words: Word[]; of?: VerbMap };
/**
 * What some functions say about methods: each that is named, and what is chosen from by it. `gates` are
 * those around a handler that only let some methods in.
 */
export type Said = { words: Map<string, Word[]>; maps: Set<VerbMap>; gates: Handler[] };
/**
 * `done` are the single statements and the choices that are done for a method, and `never` what is not.
 * `here` are those among them that are written where the request is answered, and not in a helper.
 * `near` are the names of the functions that are handed the request on the way, and how far that is.
 */
type Course = {
  done: Set<ts.Node>;
  never: Set<ts.Node>;
  here: Set<ts.Node>;
  near: Map<ts.Node, number>;
};
/**
 * How to go through the code. `left`: the loops and switches it is in, and whether a `break` leaves them.
 * `away`: how many calls from the route it is.
 */
type Way = {
  file: Parsed;
  method: string;
  out: Course;
  left: { isLeft: boolean }[];
  seen: Set<ts.Node>;
  isHere: boolean;
  away: number;
};
/** `by` are the places that say so, and `isGuess`: nothing in the code does. */
export type Answer = { method: string; by?: readonly Word[]; isGuess?: true };
/**
 * `unread`: we could not see what it answers. `unsaid`: the code does not say it, and a wrong guess would
 * do harm. `others`: it answers more than these, and the code does not say what.
 */
type Answers = { answers: Answer[]; unclear?: "unread" | "unsaid" | "others" };

export class NextMethods extends NextRequest {
  // --- what is asked about the method ---------------------------------------------------------

  protected isMethod(raw: ts.Expression): boolean {
    const n = plain(raw);
    if (ts.isCallExpression(n)) {
      const on = ts.isPropertyAccessExpression(n.expression) ? n.expression : undefined;
      return (
        on !== undefined &&
        /^(to(Upper|Lower)Case|toString|trim)$/.test(on.name.text) &&
        this.isMethod(on.expression)
      );
    }
    if (ts.isBinaryExpression(n) && /^(\|\||\?\?)$/.test(n.operatorToken.getText()))
      return this.isMethod(n.left);
    if (this.partOfRequest(n) === "method") return true;
    // const verb = req.method.toUpperCase()
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    const from = d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) ? d.initializer : undefined;
    return from ? (this.once(from, () => this.isMethod(from)) ?? false) : false;
  }
  /** The methods that a condition names: `POST` for `req.method === "POST"`. Undefined when it is about something else. */
  private asked(raw: ts.Expression, file: Parsed): Asked | undefined {
    const n = plain(raw);
    const all = (list: readonly ts.Expression[], from: Parsed): Asked | undefined => {
      const words = list.map((e) => this.text(e, from)?.toUpperCase());
      if (words.includes(undefined)) return undefined;
      return { words: (words as string[]).map((word) => ({ word, file, at: n })) };
    };
    const keysOf = (of: ts.Expression): Asked | undefined => {
      const v = this.value(of, file);
      const parts = v && this.parts(v);
      if (!v || !parts) return undefined;
      const words = parts.map((p) => ({ word: p.name.toUpperCase(), file, at: n }));
      return { words, of: v.node as VerbMap };
    };
    if (ts.isBinaryExpression(n)) {
      if (/^[!=]==?$/.test(n.operatorToken.getText())) {
        const other = this.isMethod(n.left) ? n.right : this.isMethod(n.right) ? n.left : undefined;
        return other && all([other], file);
      }
      // req.method in handlers
      const isIn = n.operatorToken.kind === ts.SyntaxKind.InKeyword && this.isMethod(n.left);
      return isIn ? keysOf(n.right) : undefined;
    }
    // handlers[req.method]
    if (ts.isElementAccessExpression(n))
      return this.isMethod(n.argumentExpression) ? keysOf(n.expression) : undefined;
    // ["GET", "POST"].includes(req.method), and the same of a Set
    const on =
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) ? n.expression : undefined;
    const [first] = on ? (n as ts.CallExpression).arguments : [];
    if (!on || !first || !/^(includes|has)$/.test(on.name.text) || !this.isMethod(first)) return undefined;
    const v = this.value(on.expression, file);
    const [made] = v && ts.isNewExpression(v.node) ? (v.node.arguments ?? []) : [];
    const list = made && v ? this.value(made, v.file) : v;
    return list && ts.isArrayLiteralExpression(list.node) ? all(list.node.elements, list.file) : undefined;
  }

  /** Whether a condition is met for a method. Undefined when that is not only up to the method. */
  protected holds(raw: ts.Expression, file: Parsed, method: string): boolean | undefined {
    const n = plain(raw);
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) {
      const is = this.holds(n.operand, file, method);
      return is === undefined ? undefined : !is;
    }
    const sign = ts.isBinaryExpression(n) ? n.operatorToken.getText() : "";
    if (ts.isBinaryExpression(n) && /^(&&|\|\|)$/.test(sign)) {
      const both = [this.holds(n.left, file, method), this.holds(n.right, file, method)];
      const decides = sign === "||"; // one of them like this is enough
      return both.includes(decides) ? decides : both.includes(undefined) ? undefined : !decides;
    }
    const asked = this.asked(n, file);
    if (asked) return asked.words.some((w) => w.word === method) !== sign.startsWith("!");
    if (this.isMethod(n)) return true;
    // const isPost = req.method === "POST"
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    const isFixed =
      d && ts.isVariableDeclaration(d) && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0;
    const from = isFixed && ts.isIdentifier(d.name) ? d.initializer : undefined;
    return from && this.once(from, () => this.holds(from, file, method));
  }

  /** Each method that is named where the request is answered, nearest first, and what is chosen from by it. */
  protected saidIn(handlers: readonly Handler[]): Said {
    const out: Said = { words: new Map(), maps: new Set(), gates: [] };
    const all: Handler[] = [...handlers];
    for (const h of all) {
      const words: Word[] = [];
      const { fn, file, verb, of } = h;
      if (of) out.maps.add(of);
      if (verb)
        words.push({
          word: verb,
          file,
          at: of?.properties.find((p) => p.name && nameOf(p.name) === verb) ?? fn,
        });
      const visit = (n: ts.Node) => {
        if (ts.isSwitchStatement(n) && this.isMethod(n.expression)) {
          for (const c of n.caseBlock.clauses) {
            const word = ts.isCaseClause(c) ? this.text(c.expression, file)?.toUpperCase() : undefined;
            if (word !== undefined) words.push({ word, file, at: c });
          }
        }
        const asked = ts.isExpression(n) ? this.asked(n, file) : undefined;
        words.push(...(asked?.words ?? []));
        if (asked?.of) out.maps.add(asked.of);
        // Only what answers in its place. A helper that looks at the method says nothing about the route.
        const to = this.hands.get(n);
        if (to && isAnswer(n) && !all.some((x) => x.fn === to.fn))
          all.push({ ...to, ...(h.isAround && { isAround: true }) });
        n.forEachChild(visit);
      };
      if (fn.body) visit(fn.body);
      if (h.isAround) {
        const isGate = words.some((w) => this.letsIn(h, w.word)) && !this.letsIn(h, ANOTHER);
        if (!isGate) continue;
        out.gates.push(h);
      }
      for (const w of words) out.words.set(w.word, [...(out.words.get(w.word) ?? []), w]);
    }
    return out;
  }
  /** Whether what is around a handler calls it for a method. */
  private letsIn(h: Handler, method: string): boolean {
    const isHandler = (n: ts.Node): boolean | undefined => {
      let c = ts.isCallExpression(n) ? plain(n.expression) : undefined;
      while (c && ts.isPropertyAccessExpression(c)) c = plain(c.expression);
      const d = c && ts.isIdentifier(c) ? this.lookup(c.text, c)?.node : undefined;
      return (d && isGiven(d) && !contains(h.fn, d)) || ts.forEachChild(n, isHandler);
    };
    return [...this.course([h], { words: new Map(), maps: new Set(), gates: [] }, method).done].some(
      isHandler,
    );
  }

  // --- what is done ---------------------------------------------------------------------------

  /** What these functions do for a method, and what of them it never comes to. */
  protected course(handlers: readonly Handler[], { maps, gates }: Said, method: string): Course {
    const out: Course = { done: new Set(), never: new Set(), here: new Set(), near: new Map() };
    for (const map of maps) {
      for (const p of map.properties) {
        const name = p.name ? nameOf(p.name).toUpperCase() : "";
        if (isVerb(name)) (name === method ? out.done : out.never).add(p);
      }
    }
    const isIn = gates.every((g) => this.letsIn(g, method));
    const way = { method, out, seen: new Set<ts.Node>() };
    for (const h of handlers) {
      if (h.verb && h.verb !== method) continue;
      if (h.callee) out.near.set(h.callee, h.away ?? 1);
      if (h.isAround || isIn)
        this.enter(h, { ...way, isHere: !h.isAround, away: h.isAround ? (h.away ?? 1) : 0 });
    }
    return out;
  }
  private enter({ fn, file }: Handler, way: Omit<Way, "file" | "left">) {
    if (!fn.body || way.seen.has(fn)) return;
    way.seen.add(fn);
    const inside: Way = { ...way, file, left: [] };
    if (!ts.isBlock(fn.body)) this.doneHere(fn.body, inside);
    this.pass(fn.body, inside);
  }
  private doneHere(n: ts.Node, { out, isHere }: Way) {
    out.done.add(n);
    if (isHere) out.here.add(n);
  }
  /**
   * Goes through the code in the way it is done for a method. True when nothing behind it is done any
   * more, which is only said when it is certain.
   */
  private pass(n: ts.Node, way: Way): boolean {
    const { file, method, out } = way;
    if (out.never.has(n)) return false;
    const inside = () => n.forEachChild((c) => void this.pass(c, way));
    /** One of two ways, or both when it is not known which. */
    const either = (is: boolean | undefined, yes: ts.Node, no?: ts.Node): boolean => {
      const take = (to: ts.Node | undefined, isOut: boolean): boolean => {
        if (!to) return false;
        if (isOut) out.never.add(to);
        else if (!ts.isStatement(to)) this.doneHere(to, way);
        return !isOut && this.pass(to, way);
      };
      const [a, b] = [take(yes, is === false), take(no, is === true)];
      return is === undefined ? a && b : is ? a : b;
    };
    if (ts.isBlock(n)) return this.list(n.statements, way);
    if (ts.isIfStatement(n)) {
      this.pass(n.expression, way);
      return either(this.holds(n.expression, file, method), n.thenStatement, n.elseStatement);
    }
    if (ts.isConditionalExpression(n)) {
      this.pass(n.condition, way);
      either(this.holds(n.condition, file, method), n.whenTrue, n.whenFalse);
      return false;
    }
    if (ts.isBinaryExpression(n) && /^(&&|\|\|)$/.test(n.operatorToken.getText())) {
      this.pass(n.left, way);
      const is = this.holds(n.left, file, method);
      either(n.operatorToken.getText() === "||" && is !== undefined ? !is : is, n.right);
      return false;
    }
    if (ts.isSwitchStatement(n)) return this.choice(n, way);
    if (ts.isIterationStatement(n, false)) {
      way.left.push({ isLeft: false });
      inside();
      way.left.pop();
      return false;
    }
    if (ts.isTryStatement(n)) {
      const tried = this.pass(n.tryBlock, way);
      const caught = !n.catchClause || this.pass(n.catchClause.block, way);
      if (n.finallyBlock) this.pass(n.finallyBlock, way);
      return tried && caught;
    }
    if (ts.isBreakStatement(n)) {
      // With a name it may leave more than this one. What is behind those is always taken as done.
      const last = way.left.at(-1);
      if (last) last.isLeft = true;
      return true;
    }
    const isEnd = ts.isReturnStatement(n) || ts.isThrowStatement(n);
    if (isEnd || ts.isExpressionStatement(n) || ts.isVariableStatement(n)) this.doneHere(n, way);
    inside();
    const to = this.hands.get(n);
    if (to) {
      const away = way.away + 1;
      out.near.set(calleeOf(n as ts.CallExpression), away);
      this.enter(to, { ...way, isHere: way.isHere && isAnswer(n), away });
    }
    return isEnd || ts.isContinueStatement(n);
  }
  private list(all: readonly ts.Statement[], way: Way): boolean {
    let isOver = false;
    for (const st of all) {
      // A function that is written behind a `return` can still be called.
      if (isOver && !ts.isFunctionDeclaration(st)) way.out.never.add(st);
      else if (this.pass(st, way)) isOver = true;
    }
    return isOver;
  }
  private choice(n: ts.SwitchStatement, way: Way): boolean {
    const { file, method, out } = way;
    const { clauses } = n.caseBlock;
    const words = clauses.map((c) =>
      ts.isCaseClause(c) ? this.text(c.expression, file)?.toUpperCase() : "",
    );
    const isAbout = this.isMethod(n.expression) && !words.includes(undefined);
    const other = clauses.findIndex(ts.isDefaultClause);
    const from = isAbout && words.includes(method) ? words.indexOf(method) : other;
    const here = { isLeft: false };
    way.left.push(here);
    let isOver = false;
    clauses.forEach((c, i) => {
      if (isAbout && (from < 0 || i < from || isOver)) out.never.add(c);
      else isOver = this.list(c.statements, way);
    });
    way.left.pop();
    return isOver && !here.isLeft && from >= 0;
  }

  // --- which methods are answered -------------------------------------------------------------

  /**
   * The methods that one function for all of them does something for. `listed` are those that something
   * else is told: `allow(["GET"], handler)`.
   */
  protected answersOf(handlers: readonly Handler[], said: Said, listed: readonly Word[]): Answers {
    const other = this.course(handlers, said, ANOTHER);
    const done = new Map(METHODS.map((m) => [m, this.course(handlers, said, m).done]));
    const of = (m: string) => done.get(m) as ReadonlySet<ts.Node>;
    const own = METHODS.filter((m) => said.words.has(m) && [...of(m)].some((n) => !other.done.has(n)));
    const named = own.filter((m) => [...of(m)].some((n) => !other.done.has(n) && !isRefusal(n)));
    const asAnswers = (all: string[]): Answer[] =>
      all.map((method) => ({ method, by: said.words.get(method) }));
    const answers = asAnswers(named);
    if (named.length === 0 && listed.length > 0) {
      return { answers: listed.map((w) => ({ method: w.word, by: [w] })) };
    }
    // Is there an answer for a method that is not named? GET is one of those, unless it has its own.
    const others = named.includes("GET") ? named.map(of) : [];
    const isOther = (n: ts.Node) => !isRefusal(n) && !others.some((o) => o.has(n)) && this.isReply(n);
    // One that refuses whatever it is asked is still for the method that it names.
    if (own.length > 0 && ![...other.here].some(isOther))
      return { answers: named.length > 0 ? answers : asAnswers(own) };
    if (handlers.every((h) => h.isAround) || this.usesMethod(other)) {
      return { answers, unclear: named.length > 0 ? "others" : "unread" };
    }
    const method = this.likely(other, named.includes("GET"));
    if (!method || own.includes(method)) return { answers, unclear: named.length > 0 ? "others" : "unsaid" };
    // One that the code names without showing what it does for it is not dropped in silence.
    const isLost = METHODS.some((m) => m !== method && said.words.has(m) && !own.includes(m));
    return { answers: [...answers, { method, isGuess: true }], ...(isLost && { unclear: "others" }) };
  }
  /** A statement that sends an answer. One that leaves it to another function of ours does not count by itself. */
  private isReply(n: ts.Node): boolean {
    if (ts.findAncestor(n, ts.isCatchClause)) return false;
    const isLeft = (x: ts.Node): boolean | undefined => this.hands.has(x) || ts.forEachChild(x, isLeft);
    if (isLeft(n)) return false;
    return (
      ts.isReturnStatement(n) ||
      /^(await\s+)?res(ponse)?\b[^;]*\.(json|send|end|redirect|write|sendStatus)\(/.test(n.getText())
    );
  }
  /** Something is made of the method that we cannot follow: `handlers[`${req.method} ${path}`]`. */
  private usesMethod({ here, never }: Course): boolean {
    return [...here].some((n) => {
      if (isRefusal(n)) return false;
      const visit = (x: ts.Node): boolean | undefined => {
        if (never.has(x) || (ts.isVariableDeclaration(x) && x.initializer && this.isMethod(x.initializer)))
          return false;
        if (ts.isExpression(x) && this.asked(x, this.fileOf(x))) return false;
        return (ts.isExpression(x) && this.isMethod(x)) || ts.forEachChild(x, visit);
      };
      return visit(n) ?? false;
    });
  }
  protected fileOf(n: ts.Node): Parsed {
    const sf = n.getSourceFile();
    return this.files.find((f) => f.sf === sf) ?? { path: sf.fileName, sf, anchored: new Set() };
  }
  /** The method that code is likely for, when it does not say so. Undefined when a wrong one would do harm. */
  private likely({ done, never }: Course, isNotGet: boolean): "GET" | "POST" | undefined {
    const some = (test: (n: ts.Node) => boolean) => {
      const visit = (n: ts.Node): boolean | undefined =>
        never.has(n) ? false : test(n) || ts.forEachChild(n, visit);
      return [...done].some((n) => visit(n) ?? false);
    };
    const part = (n: ts.Node) => (ts.isExpression(n) ? this.partOfRequest(n) : undefined);
    const isBody = (n: ts.Node) =>
      /^(body|json|text|formData)$/.test(part(n) ?? "") ||
      // readBody(req)
      (ts.isCallExpression(n) &&
        /body|buffer/i.test(n.expression.getText()) &&
        n.arguments.some((a) => this.isRequest(a)));
    if (some(isBody)) return "POST";
    const seen = new Set<ts.Node>();
    if (!isNotGet && !some((n) => this.mayChange(n, this.fileOf(n), seen))) return "GET";
    // With POST, Gatehouse would not put an input in the address, where this code looks for it.
    return some((n) => /^(query|nextUrl|url)$/.test(part(n) ?? "")) ? undefined : "POST";
  }

  /** Whether something may be changed here. What we cannot look into goes by its name, and one we do not know may do that. */
  private mayChange(n: ts.Node, file: Parsed, seen: Set<ts.Node>): boolean {
    if (ts.isTaggedTemplateExpression(n)) return !/^`\s*(select|with)\b/i.test(n.template.getText());
    if (!ts.isCallExpression(n)) return false;
    const e = plain(n.expression);
    const d = ts.isIdentifier(e) ? this.lookup(e.text, e)?.node : undefined;
    // withUser = (fn) => (req, res) => fn(req, res): what is wrapped in it is looked at by itself.
    if (d && isGiven(d) && !contains(functionAround(n) ?? n, d)) return false;
    const to = this.value(n.expression, file);
    if (to && isFunction(to.node) && to.node.body) {
      if (seen.has(to.node)) return false;
      seen.add(to.node);
      const visit = (x: ts.Node): boolean | undefined =>
        this.mayChange(x, to.file, seen) || ts.forEachChild(x, visit);
      return visit(to.node.body) ?? false;
    }
    const name = (calledMember(n) ?? n.expression).getText();
    if (name === "send") return !/^\w*res(ponse)?\b/i.test(n.expression.getText()); // or is it a mail?
    const isSent = /\bmethod\s*:\s*["'`](post|put|patch|delete)/i.test(n.getText());
    return (isSent && /^(fetch|request)/i.test(name)) || !(READS.test(name) || HARMLESS.test(name));
  }

  /** Methods that are handed to what is around a handler, or to what it calls first: `cors(req, res, ["GET"])`. */
  protected listedIn(root: ts.Node, file: Parsed, handlers: readonly Handler[]): Word[] {
    const out: Word[] = [];
    const add = (words: readonly string[], at: ts.Node, from: Parsed) => {
      for (const word of words) if (!out.some((w) => w.word === word)) out.push({ word, file: from, at });
    };
    const start = ts.isExpression(root) ? this.value(root, file) : undefined;
    const visit = (n: ts.Node) => {
      if (isFunction(n)) return;
      if (ts.isCallExpression(n) && start)
        for (const a of n.arguments) add(this.verbsIn(a, start.file), n, start.file);
      n.forEachChild(visit);
    };
    if (start) visit(start.node);
    if (out.length > 0) return out;
    for (const { fn, file: from, isAround } of handlers) {
      if (isAround) continue;
      const name = fn.name?.getText() ?? "";
      if (METHODS.includes(name)) add([name], fn, from); // export default function POST(req, res)
      const look = (n: ts.Node) => {
        if (ts.isCallExpression(n) && n.arguments.some((a) => this.isRequest(a))) {
          // A word by itself may be for anything, such as `log(req, "GET")`.
          for (const a of n.arguments) if (!ts.isStringLiteralLike(a)) add(this.verbsIn(a, from), n, from);
        }
        n.forEachChild(look);
      };
      if (fn.body) look(fn.body);
    }
    // A list of several is often only what a browser may ask for.
    return out.length === 1 ? out : [];
  }
  /** `"GET"`, `["GET", "POST"]` and `{ methods: ["GET"] }` */
  private verbsIn(raw: ts.Expression, file: Parsed): string[] {
    const v = this.value(raw, file);
    if (!v || !ts.isExpression(v.node)) return [];
    if (ts.isObjectLiteralExpression(v.node)) {
      const own = v.node.properties.find((p) => p.name && /^(allowed)?methods?$/i.test(nameOf(p.name)));
      return own && ts.isPropertyAssignment(own) ? this.verbsIn(own.initializer, v.file) : [];
    }
    const list = ts.isArrayLiteralExpression(v.node) ? v.node.elements : [v.node];
    const words = list.map((e) => this.text(e, v.file)?.toUpperCase() ?? "");
    return words.every(isVerb) ? words.filter((w) => METHODS.includes(w)) : [];
  }
}

/** `return save(req, res)`, or `await save(req, res);` with nothing behind it that would still be done. */
function isAnswer(n: ts.Node): boolean {
  let at = n;
  for (; ts.isExpression(at.parent) && !ts.isFunctionLike(at.parent); at = at.parent) {
    const p = at.parent;
    const isPassed =
      ts.isAwaitExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      (ts.isConditionalExpression(p) && p.condition !== at) ||
      (ts.isBinaryExpression(p) && p.right === at);
    if (!isPassed) return false;
  }
  const st = at.parent;
  if (!ts.isExpressionStatement(st)) return ts.isReturnStatement(st) || ts.isArrowFunction(st);
  const { parent } = st;
  const all = "statements" in parent ? (parent.statements as ts.NodeArray<ts.Statement>) : [st];
  const next = all[all.indexOf(st) + 1];
  return !next || ts.isBreakStatement(next) || (ts.isReturnStatement(next) && !next.expression);
}

const SAYS_NO =
  /\b(4\d\d|50[0-4])\b|not.?(allowed|supported|found|implemented)|unsupported|\binvalid\b|\bonly \w+ (methods?|requests?)\b/i;
/** A single statement or choice that only says no: 405, "not allowed", or an error. */
function isRefusal(n: ts.Node): boolean {
  if (ts.isThrowStatement(n) || (ts.isReturnStatement(n) && !n.expression)) return true;
  const text = n.getText();
  return SAYS_NO.test(text) || /^\w+\.(setHeader|end)\(|\b(console|log(ger)?)\.\w+\(/.test(text);
}

/** What only reads or works something out, by the name of what is called. */
const READS =
  /^(get|find|fetch|list|read|load|select|search|count|query|is|has|can|check|verify|validate|parse|safeParse|stringify|serialize|format|to|from|calculate|compute|auth|authenticate|authorize|require|ensure|assert|with)(?![a-z])/;
const HARMLESS =
  /^(json|status|end|setHeader|redirect|rewrite|next|map|filter|flatMap|reduce|some|every|forEach|find|includes|indexOf|startsWith|endsWith|match|matchAll|test|split|join|slice|substring|trim|replace|replaceAll|concat|sort|reverse|keys|values|entries|max|min|round|floor|ceil|then|catch|finally|log|info|warn|error|debug|all|allSettled|where|orderBy|limit|offset|leftJoin|innerJoin|eq|and|or|desc|asc|cors|cookies|headers|String|Number|Boolean|Array|Object|parseInt|parseFloat|object|string|number|optional|clone)$/;
