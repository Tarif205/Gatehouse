/**
 * Goes through an operation's own code and finds which inputs it takes from the request, and whether it can
 * do without them. See `inputs-read.ts` for what the answers mean.
 *
 * What is the request here goes by its name, `req` or `request`. `next-inputs.ts` knows it exactly.
 *
 * By parsing only. Nothing is imported or run.
 */
import { identityInputs } from "@packages/shared";
import ts from "typescript";
import type { Parsed } from "./modules.js";
import type { Given } from "./nest-inputs.js";
import { type RouteCode, stops } from "./route-code.js";
import type { Named } from "./shapes.js";
import { contains, plain } from "./values.js";

export type InputRead = Named;
export type Place = { file: string; line: number };
export type InputsRead = {
  inputs: InputRead[];
  /** The body is handed on whole somewhere, so there may be inputs we could not name. */
  unclear?: Place;
  /** What the developer is told at this tool, whatever its inputs are. */
  told?: Told[];
};
type Told = Place & { message: string };
/** Who the customer is comes from the pass. It is never an input. */
export const isIdentity = (name: string) => identityInputs({ properties: { [name]: {} } }).length > 0;
export type Code = Extract<RouteCode, { ok: true }>;
/** Where in the request an input is. */
export type From = "body" | "query";

/** Read more than once, the strongest counts. A record looked up by an input that may be missing is a choice. */
const STRENGTH = ["expected", "lookup", "optional", "needed"] as const;
export type Use = (typeof STRENGTH)[number];
const stronger = (a: Use, b: Use): Use => (STRENGTH.indexOf(a) > STRENGTH.indexOf(b) ? a : b);
/** Left out of an address, a filter changes nothing. Only what the code refuses without is needed. */
export const asQuery = (use: Use): Use => (use === "expected" ? "optional" : use);
export const calledName = (c: ts.CallExpression) =>
  ts.isPropertyAccessExpression(c.expression)
    ? c.expression.name.text
    : ts.isIdentifier(c.expression)
      ? c.expression.text
      : "";

type Declared = ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration;

export class InputsReader {
  /** Every node that lies wholly inside the picked code, and the functions among them by their names. */
  private readonly nodes: { n: ts.Node; file: Parsed }[] = [];
  private readonly functions = new Map<string, { fn: ts.SignatureDeclaration; of: ts.Node }[]>();
  /** Parameters that are given the body, or the query. */
  private readonly bodies = new Set<ts.Node>();
  private readonly queries = new Set<ts.Node>();
  private readonly found = new Map<string, { use: Use; from: From; at: Place }>();
  /** Names being followed right now: `const a = b, b = a` is nonsense, and must not hang us. */
  private readonly following = new Set<ts.Node>();
  private unclear: ts.Node | undefined;
  /**
   * `given`: what the framework gives to which parameter, as in `@Body() order` and `@Query("page") page`.
   * `method` is the one of the operation.
   */
  constructor(
    protected readonly code: Code,
    private readonly given: readonly Given[],
    protected readonly method: string,
  ) {
    for (const { param, from, name } of given) {
      if (name === undefined) (from === "body" ? this.bodies : this.queries).add(param);
    }
    this.gather();
  }
  private gather() {
    for (const { file, ranges } of this.code.picked) {
      const walk = (n: ts.Node) => {
        if (this.code.never.has(n)) return;
        const [from, to] = [n.getStart(file.sf), n.end];
        if (!ranges.some(([a, b]) => from < b && to > a)) return;
        if (ranges.some(([a, b]) => a <= from && to <= b)) this.nodes.push({ n, file });
        n.forEachChild(walk);
      };
      walk(file.sf);
    }
    for (const { n } of this.nodes) {
      const fn =
        ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)
          ? n
          : (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) &&
              n.initializer &&
              ts.isFunctionLike(n.initializer)
            ? n.initializer
            : undefined;
      const name = (n as ts.NamedDeclaration).name?.getText();
      if (!fn || name === undefined) continue;
      this.functions.set(name, [...(this.functions.get(name) ?? []), { fn, of: n.parent }]);
    }
  }

  read(): InputsRead {
    // A helper that is given the body may give it to another, so go round until nothing is new.
    for (let before = -1; before !== this.howMuch(); ) {
      before = this.howMuch();
      this.each((n, file) => ts.isCallExpression(n) && this.passOn(n, file));
    }
    for (const { param, from, name } of this.given) {
      if (name === undefined) continue;
      const use = ts.isIdentifier(param.name) ? this.needOfName(param.name) : "expected";
      const mayBeMissing = from === "query" || param.questionToken || param.initializer;
      this.add(name, from, param, mayBeMissing ? asQuery(use) : use);
    }
    this.each((n, file) => this.look(n, file));
    this.finish();
    const inputs = [...this.found].map(([name, { use, at }]) => ({
      name,
      need: use === "lookup" ? ("needed" as const) : use,
      ...at,
    }));
    const at = this.notSeen();
    const told = this.told();
    return { inputs, ...(at && { unclear: where(at) }), ...(told.length > 0 && { told }) };
  }
  /** How much is known of what functions are given. */
  protected howMuch(): number {
    return this.bodies.size + this.queries.size;
  }
  /** What can only be said when all of the code was looked at. */
  protected finish() {}
  /** Where data is handed on whole, to where we cannot see which names are used. */
  protected notSeen(): ts.Node | undefined {
    return this.unclear;
  }
  /** An input that the code looks for where we do not send it never arrives. */
  protected told(): Told[] {
    const sent = sendsInAddress(this.method) ? "query" : "body";
    const all = [...this.found].filter(([name, i]) => i.use !== "optional" && !isIdentity(name));
    const [name, lost] = all.find(([, i]) => i.from !== sent) ?? [];
    if (!lost) return [];
    const message =
      sent === "body"
        ? `Your code takes "${name}" from the address. With ${this.method}, Gatehouse sends every input in the body, so this tool cannot work yet.`
        : `Your code takes "${name}" from the request's body. With ${this.method}, Gatehouse sends every input in the address, so this tool cannot work yet.`;
    return [{ ...lost.at, message }];
  }

  protected each(visit: (n: ts.Node, file: Parsed) => unknown) {
    for (const { n, file } of this.nodes) visit(n, file);
  }

  protected once<T>(n: ts.Node, otherwise: T, follow: () => T): T {
    if (this.following.has(n)) return otherwise;
    this.following.add(n);
    try {
      return follow();
    } finally {
      this.following.delete(n);
    }
  }

  protected declarationOf(id: ts.Identifier): Declared | undefined {
    for (let n: ts.Node | undefined = id.parent; n; n = n.parent) {
      const here: Declared[] = [];
      if (ts.isFunctionLike(n)) here.push(...n.parameters);
      if (ts.isBlock(n) || ts.isSourceFile(n)) {
        for (const st of n.statements) {
          if (ts.isVariableStatement(st)) here.push(...st.declarationList.declarations);
        }
      }
      for (const d of here) {
        if (ts.isIdentifier(d.name) && d.name.text === id.text) return d;
        if (!ts.isObjectBindingPattern(d.name)) continue;
        const e = d.name.elements.find((x) => ts.isIdentifier(x.name) && x.name.text === id.text);
        if (e) return e;
      }
    }
    return undefined;
  }

  // --- what is the body, and what the query ------------------------------------------------------

  protected isRequest(raw: ts.Expression): boolean {
    const n = plain(raw);
    return ts.isIdentifier(n)
      ? /^(req|request)$/i.test(n.text)
      : ts.isPropertyAccessExpression(n) && /^(req|request)$/.test(n.name.text);
  }

  /** Text collected from the request: `for await (const c of req) text += c`, or `req.on("data", ...)`. */
  protected isRawText(n: ts.Node): boolean {
    if (ts.isIdentifier(n)) {
      const d = this.declarationOf(n);
      if (!d) return false;
      const from = d.initializer;
      if (from && this.once(d, false, () => this.isBody(from))) return true;
      let collected = false;
      const visit = (x: ts.Node) => {
        const source =
          ts.isForOfStatement(x) && this.isRequest(x.expression)
            ? x.statement
            : ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && calledName(x) === "on"
              ? this.isRequest(x.expression.expression) && x.arguments[1]
              : undefined;
        if (source && mentions(source, n.text)) collected = true;
        x.forEachChild(visit);
      };
      const scope = d.parent.parent?.parent; // declaration, list, statement, block
      if (ts.isVariableDeclaration(d) && scope) visit(scope);
      return collected;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      if (calledName(n) === "text" && this.isRequest(n.expression.expression)) return true;
    }
    return ts.forEachChild(n, (c) => this.isRawText(c) || undefined) ?? false;
  }

  /** Is this the request's body, as an object? */
  protected isBody(raw: ts.Expression): boolean {
    const n = plain(raw);
    if (ts.isIdentifier(n)) {
      const d = this.declarationOf(n);
      if (!d) return false;
      if (this.bodies.has(d)) return true;
      if (ts.isBindingElement(d)) {
        // const { body } = req
        const from = d.parent.parent;
        const name = (d.propertyName ?? d.name).getText();
        return (
          name === "body" &&
          ts.isVariableDeclaration(from) &&
          !!from.initializer &&
          this.isRequest(from.initializer)
        );
      }
      const from = ts.isVariableDeclaration(d) && d.initializer;
      return from ? this.once(d, false, () => this.isBody(from)) : false;
    }
    if (ts.isBinaryExpression(n) && isFallback(n)) return this.isBody(n.left);
    if (ts.isPropertyAccessExpression(n)) return n.name.text === "body" && this.isRequest(n.expression);
    if (!ts.isCallExpression(n)) return false;
    const name = calledName(n);
    const [first] = n.arguments;
    if (
      name === "json" &&
      ts.isPropertyAccessExpression(n.expression) &&
      this.isRequest(n.expression.expression)
    ) {
      return true;
    }
    if (!first) return false;
    if (/^parse(Async)?$/.test(name)) return this.isBody(first) || this.isRawText(first);
    return /body|json/i.test(name) && this.isRequest(first); // await readBody(req)
  }

  /** `req.query`, or a name for it. */
  protected isQuery(raw: ts.Expression): boolean {
    const n = plain(raw);
    if (ts.isPropertyAccessExpression(n)) return n.name.text === "query" && this.isRequest(n.expression);
    if (ts.isBinaryExpression(n) && isFallback(n)) return this.isQuery(n.left);
    const d = ts.isIdentifier(n) ? this.declarationOf(n) : undefined;
    if (!d || this.queries.has(d)) return d !== undefined;
    const from = ts.isVariableDeclaration(d) && d.initializer;
    return from ? this.once(d, false, () => this.isQuery(from)) : false;
  }

  /** Which part of the request a variable or a parameter is given. */
  protected givenTo(d: ts.VariableDeclaration | ts.ParameterDeclaration): From | undefined {
    if (this.bodies.has(d) || (d.initializer && this.isBody(d.initializer))) return "body";
    return this.queries.has(d) || (d.initializer && this.isQuery(d.initializer)) ? "query" : undefined;
  }

  /** `close(body, customer)`: that parameter of `close` is the body too. */
  protected passOn(call: ts.CallExpression, file: Parsed) {
    call.arguments.forEach((arg, i) => {
      const to = this.isBody(arg) ? this.bodies : this.isQuery(arg) ? this.queries : undefined;
      if (!to) return;
      for (const { parameters } of this.runBy(call, file)) if (parameters[i]) to.add(parameters[i]);
    });
  }
  /** The functions a call may run. By name, as the picker goes, when it is not known what the name is of. */
  protected runBy(call: ts.CallExpression, file: Parsed): ts.SignatureDeclaration[] {
    const e = call.expression;
    const known = this.code.links(file, e).of?.get(e);
    // The `create` of `this.orders.create(body)` is not the `create` this is written in.
    const isOther = ts.isPropertyAccessExpression(e);
    return (this.functions.get(calledName(call)) ?? [])
      .filter(({ fn, of }) => (known ? known.includes(of) : !(isOther && contains(fn, call))))
      .map(({ fn }) => fn);
  }

  // --- what is taken from them -------------------------------------------------------------------

  /** The data is handed on whole here, to where we cannot see which names are used. */
  protected hide(at: ts.Node, _from: From = "body") {
    this.unclear ??= at;
  }

  protected look(n: ts.Node, file: Parsed) {
    // parsed.ticketId, parsed["ticketId"]
    if (ts.isPropertyAccessExpression(n) && this.isBody(n.expression)) {
      if (!isCall(n)) this.add(n.name.text, "body", n, this.needOf(n));
    } else if (ts.isElementAccessExpression(n) && this.isBody(n.expression)) {
      const key = n.argumentExpression;
      if (ts.isStringLiteralLike(key)) this.add(key.text, "body", n, this.needOf(n));
      else this.hide(n);
    } else if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isObjectBindingPattern(n.name)) {
      const from = this.givenTo(n);
      if (from) this.takeApart(n.name, from);
    } else if (ts.isCallExpression(n)) {
      this.lookInCall(n, file);
    } else if (ts.isNewExpression(n) && n.arguments?.some((a) => this.isBody(a))) {
      this.hide(n);
    } else if (ts.isSpreadAssignment(n) || ts.isPropertyAssignment(n)) {
      // { ...body } and { data: body }
      if (this.isBody(ts.isSpreadAssignment(n) ? n.expression : n.initializer)) this.hide(n);
    } else if (ts.isShorthandPropertyAssignment(n) && this.isBody(n.name)) this.hide(n);
    // req.query.status
    if (ts.isPropertyAccessExpression(n) && !isCall(n) && this.isQuery(n.expression)) {
      this.addQuery(n.name.text, n);
    }
  }

  protected lookInCall(n: ts.CallExpression, file: Parsed) {
    // url.searchParams.get("status")
    const [first] = n.arguments;
    const on = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined;
    if (on && calledName(n) === "get" && first && ts.isStringLiteralLike(first)) {
      if (/searchParams$/.test(on.getText())) this.addQuery(first.text, n);
    }
    // Handed on whole, to something that is neither a parser nor a function we can see into.
    if (/^parse(Async)?$/.test(calledName(n))) return;
    if (n.arguments.some((a) => this.isBody(a)) && this.runBy(n, file).length === 0) this.hide(n);
  }

  protected takeApart(pattern: ts.ObjectBindingPattern, from: From) {
    for (const e of pattern.elements) {
      if (e.dotDotDotToken) {
        this.hide(e, from);
        continue;
      }
      const name = (e.propertyName ?? e.name).getText().replace(/^["']|["']$/g, "");
      const need = e.initializer
        ? "optional"
        : ts.isIdentifier(e.name)
          ? this.needOfName(e.name)
          : "expected";
      this.add(name, from, e, from === "query" ? asQuery(need) : need);
    }
  }

  protected addQuery(name: string, at: ts.Expression) {
    this.add(name, "query", at, asQuery(this.needOf(at)));
  }

  protected add(name: string, from: From, at: ts.Node | Place, use: Use) {
    const known = this.found.get(name);
    if (known && stronger(known.use, use) === known.use) {
      if (from === "query") known.from = from;
      return;
    }
    this.found.set(name, { use, from: known?.from === "query" ? "query" : from, at: where(at) });
  }

  /** What one use of a value says about whether the code can do without it. */
  protected needOf(use: ts.Expression): Use {
    let n: ts.Node = use;
    let p = n.parent;
    const wraps = () =>
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isTypeOfExpression(p) ||
      // Number(x), String(x), x.trim()
      (ts.isCallExpression(p) &&
        (p.expression === n ||
          /^(Number(\.isInteger|\.isFinite)?|String|parseInt|parseFloat|BigInt)$/.test(
            p.expression.getText(),
          ))) ||
      (ts.isPropertyAccessExpression(p) && /^(trim|toString|toLowerCase|toUpperCase)$/.test(p.name.text));
    while (wraps()) {
      n = p;
      p = n.parent;
    }
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return this.needOfName(p.name);
    if (ts.isCallExpression(p) && calledName(p) === "isNaN") return refuses(p) ? "needed" : "optional";
    if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) {
      return refuses(p) ? "needed" : "optional";
    }
    if (ts.isBinaryExpression(p)) {
      if (isFallback(p) && p.left === n) return "optional";
      const other = p.left === n ? p.right : p.left;
      const op = p.operatorToken.kind;
      const isEqual = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
      const isNot =
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
      if (isEqual || isNot) {
        if (/^(undefined|null)$/.test(other.getText())) return isEqual && refuses(p) ? "needed" : "optional";
        if (ts.isStringLiteralLike(other)) {
          return ts.isTypeOfExpression(n) && isNot && refuses(p) ? "needed" : "optional";
        }
        // tickets.find((t) => t.id === Number(body.ticketId))
        if (isEqual && ts.isPropertyAccessExpression(other) && /^(_?id|.*(Id|_id))$/.test(other.name.text)) {
          return "lookup";
        }
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === n) return "optional";
    }
    if (ts.isIfStatement(p) || (ts.isConditionalExpression(p) && p.condition === n)) return "optional";
    return "expected";
  }

  /** The same for a value that was given a name: every use of the name counts. */
  protected needOfName(name: ts.Identifier): Use {
    const uses: Use[] = [];
    const visit = (n: ts.Node) => {
      const isUse = ts.isIdentifier(n) && n !== name && n.text === name.text && !isLabel(n);
      if (isUse && this.declarationOf(n)?.name === name) uses.push(this.needOf(n));
      n.forEachChild(visit);
    };
    this.once(name, undefined, () => visit(name.getSourceFile()));
    return uses.reduce(stronger, "expected");
  }
}

/** Where Gatehouse puts the inputs of a tool: for these in the address, and otherwise in the body. */
export const sendsInAddress = (method: string) => /^(GET|DELETE)$/.test(method);

export const isFallback = (n: ts.BinaryExpression) =>
  n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
  n.operatorToken.kind === ts.SyntaxKind.BarBarToken;
export const isCall = (n: ts.Expression) => ts.isCallExpression(n.parent) && n.parent.expression === n;
const isLabel = (n: ts.Identifier) =>
  (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ||
  (ts.isPropertyAssignment(n.parent) && n.parent.name === n);
export const where = (at: ts.Node | Place): Place => {
  if (!("kind" in at)) return { file: at.file, line: at.line };
  const sf = at.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1 };
};
function mentions(n: ts.Node, name: string): boolean {
  if (ts.isIdentifier(n) && n.text === name) return true;
  return ts.forEachChild(n, (c) => mentions(c, name) || undefined) ?? false;
}
/** `if (!a || !b) return ...`: this part being true is enough to be refused. */
function refuses(part: ts.Node): boolean {
  let n = part;
  while (
    ts.isParenthesizedExpression(n.parent) ||
    (ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    n = n.parent;
  }
  return ts.isIfStatement(n.parent) && n.parent.expression === n && saysNo(n.parent.thenStatement);
}

const A_NO =
  /\b[45]\d\d\b|error|fail|invalid|missing|requir|must|bad|not.?found|unauthori|forbid|denied|reject|refus|unprocess|\b(ok|success|valid)\s*:\s*false/i;
const AN_ANSWER =
  /^[[{]|\b2\d\d\b|\.(json|send)\(|^new (Next)?Response\(|^next\(\)|^(await )?([\w.]+\.)?(get|find|list|fetch|load|search|read|query|select)\w*\(/;
/**
 * Whether the call is over here with a no. `if (!term) return res.json([])` is an answer: that code manages
 * without it. Only what is clearly one counts as such.
 */
export function saysNo(then: ts.Statement): boolean {
  if (!stops(then)) return false;
  const all = ts.isBlock(then) ? [...then.statements] : [then];
  const last = all.at(-1);
  const back = last && ts.isReturnStatement(last) ? (last.expression ?? all.at(-2)) : undefined;
  return !back || A_NO.test(then.getText()) || !AN_ANSWER.test(back.getText());
}
