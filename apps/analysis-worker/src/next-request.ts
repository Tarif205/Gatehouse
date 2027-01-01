/**
 * Which functions of a Next.js app get a request, and what of it their code looks at.
 *
 * The function that Next calls is often wrapped in another one, `withUser(async (req, res) => ...)`, or
 * it leaves the work to one that it hands the request to. Both are followed from what a file exports.
 *
 * By parsing only. Nothing is imported or run.
 */
import ts from "typescript";
import type { Found, Parsed } from "./modules.js";
import { Shapes } from "./shapes.js";
import {
  type AnyFunction,
  calledMember,
  givenByName,
  isFunction,
  nameOf,
  plain,
  returned,
  takenFrom,
} from "./values.js";

export const METHODS: readonly string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** Next answers these by itself, or for a browser. They are no operation. */
const OTHERS: readonly string[] = ["HEAD", "OPTIONS"];
export const isVerb = (name: string) => METHODS.includes(name) || OTHERS.includes(name);

/** `{ GET: list, POST: add }` */
export type VerbMap = ts.ObjectLiteralExpression;
/**
 * A function that gets the request. `verb`: only for that method, as in a `VerbMap`, which `of` is.
 * `isAround`: it is what another one is wrapped in, `callee` is its name there, and `away` how many calls
 * from the route that is. `within` are the calls that one is given to: `withUser(handler)`.
 */
export type Handler = { fn: AnyFunction; file: Parsed } & How;
type How = {
  verb?: string;
  of?: VerbMap;
  isAround?: true;
  callee?: ts.Node;
  away?: number;
  within?: readonly ts.CallExpression[];
};

const REQUEST = /^_?req(uest)?$/i;
/** Under these names an object has a function that gets the request: `createRoute({ fn: async ({ query }) => ... })`. */
const HOLDS_HANDLER = /^(handler?|fn|func|action|run|execute|resolve|callback)$/i;
const MOST_DEEP = 6;

export class NextRequest extends Shapes {
  /** Parameters that are given the request, or something that has it in it. */
  protected readonly requests = new Set<ts.Node>();
  /** For each call that hands the request on, the function that gets it. */
  protected readonly hands = new Map<ts.Node, Handler>();
  private readonly traced = new Set<ts.Node>();

  /** The functions that get the request, when `raw` is what Next calls: also those that wrap another. */
  protected handlersIn(raw: ts.Node, file: Parsed, as: How = {}, depth = 0): Handler[] {
    const v = ts.isExpression(raw) ? this.value(raw, file) : this.settle({ file, node: raw });
    if (!v || depth > MOST_DEEP) return [];
    const { node } = v;
    if (isFunction(node)) return [{ fn: node, file: v.file, ...as }];
    const next = (n: ts.Node, of = as) => this.handlersIn(n, v.file, of, depth + 1);
    return (
      this.once(node, () => {
        if (ts.isConditionalExpression(node)) return [...next(node.whenTrue), ...next(node.whenFalse)];
        if (ts.isBinaryExpression(node)) return [...next(node.left), ...next(node.right)];
        if (ts.isObjectLiteralExpression(node)) {
          return node.properties.flatMap((p) => {
            const name = p.name ? nameOf(p.name) : "";
            if (isVerb(name)) return next(p, { ...as, verb: name, of: node });
            return HOLDS_HANDLER.test(name) ? next(p) : [];
          });
        }
        if (!ts.isCallExpression(node)) return [];
        const on = ts.isPropertyAccessExpression(node.expression) && node.expression.expression;
        if (on && calledMember(node)?.text === "bind") return next(on); // handler.bind(this)
        const given: ts.Node[] = [];
        for (let c: ts.Expression = node; ts.isCallExpression(c); c = plain(c.expression))
          given.push(...c.arguments);
        // withUser(handler), where withUser gives a function that gets the request
        const around: How = { ...as, isAround: true, callee: calleeOf(node), away: (as.away ?? 0) + 1 };
        const wraps = this.givenBy(node.expression, v.file).flatMap((f) =>
          this.handlersIn(f.node, f.file, around, depth + 1),
        );
        const inside: How = { ...as, within: [...(as.within ?? []), node] };
        return [...wraps, ...given.flatMap((a) => (isPlainData(a) ? [] : next(a, inside)))];
      }) ?? []
    );
  }
  /** What a call gives back, also one on what another gives: `role("admin")(handler)`. */
  private givenBy(callee: ts.Expression, file: Parsed): Found[] {
    const c = plain(callee);
    const fns = ts.isCallExpression(c)
      ? this.givenBy(c.expression, file).map((g) => this.value(g.node as ts.Expression, g.file))
      : [this.value(c, file)];
    return fns.flatMap((f) =>
      f && isFunction(f.node) ? returned(f.node).map((node) => ({ file: f.file, node })) : [],
    );
  }

  /** Marks what is given the request in these functions, and in those they hand it to. */
  protected trace(handlers: readonly Handler[]) {
    for (const { fn, file } of handlers) {
      // (req, res) => ..., but also (session, req) => ... in what somebody else wraps around it
      const named = fn.parameters.find((p) => REQUEST.test(p.name.getText()));
      this.traceOne(fn, file, named ?? fn.parameters[0]);
    }
  }
  private traceOne(fn: AnyFunction, file: Parsed, param: ts.ParameterDeclaration | undefined) {
    if (param) this.mark(param);
    if (this.traced.has(fn) || !fn.body) return;
    this.traced.add(fn);
    const visit = (n: ts.Node) => {
      n.forEachChild(visit);
      if (!ts.isCallExpression(n)) return;
      const i = n.arguments.findIndex((a) =>
        ts.isObjectLiteralExpression(a) ? a.properties.some((p) => this.isGivenOn(p)) : this.isRequest(a),
      );
      const to = i < 0 ? undefined : this.value(n.expression, file);
      if (!to || !isFunction(to.node)) return;
      this.hands.set(n, { fn: to.node, file: to.file });
      this.traceOne(to.node, to.file, to.node.parameters[i]);
    };
    visit(fn.body);
  }
  /** `{ req, res }` in a call, where `req` is the request. */
  private isGivenOn(p: ts.ObjectLiteralElementLike): boolean {
    if (ts.isShorthandPropertyAssignment(p)) return this.isRequest(p.name);
    return ts.isPropertyAssignment(p) && this.isRequest(p.initializer);
  }
  private mark(p: ts.ParameterDeclaration) {
    this.requests.add(p);
    if (!ts.isObjectBindingPattern(p.name)) return;
    for (const e of p.name.elements) if (REQUEST.test(takenFrom(e))) this.requests.add(e);
  }

  /** The request itself, or a copy of it. */
  protected isRequest(raw: ts.Expression): boolean {
    const n = plain(raw);
    if (ts.isCallExpression(n)) {
      const on = ts.isPropertyAccessExpression(n.expression) && n.expression.expression;
      return on && calledMember(n)?.text === "clone" ? this.isRequest(on) : false;
    }
    if (ts.isPropertyAccessExpression(n)) return REQUEST.test(n.name.text) && this.isRequest(n.expression);
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    if (!d) return false;
    if (this.requests.has(d)) return true;
    // const request = req as SignedRequest
    const from = ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) ? d.initializer : undefined;
    return from ? (this.once(d, () => this.isRequest(from)) ?? false) : false;
  }
  /** What part of it: "query" for `req.query`, and for `query` after `const { query } = req` or in `({ query }, res) => ...`. */
  protected partOfRequest(raw: ts.Expression): string | undefined {
    const n = plain(raw);
    if (ts.isPropertyAccessExpression(n)) return this.isRequest(n.expression) ? n.name.text : undefined;
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    if (d && ts.isBindingElement(d)) return this.requests.has(d.parent.parent) ? takenFrom(d) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer) return undefined;
    const from = d.initializer;
    if (ts.isIdentifier(d.name)) return this.once(d, () => this.partOfRequest(from));
    const e = givenByName(d, (n as ts.Identifier).text);
    return e && this.isRequest(from) ? takenFrom(e) : undefined;
  }
}

/** The name that is called: also the `role` of `role("admin")(handler)`. */
export function calleeOf(call: ts.CallExpression): ts.Node {
  const e = plain(call.expression);
  return ts.isCallExpression(e) ? calleeOf(e) : e;
}
/** Certainly no handler, so nobody has to look in it. */
const isPlainData = (n: ts.Node) =>
  ts.isStringLiteralLike(n) || ts.isNumericLiteral(n) || ts.isArrayLiteralExpression(n);
