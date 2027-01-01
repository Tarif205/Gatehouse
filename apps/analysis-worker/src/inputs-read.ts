/**
 * Which inputs an operation's own code reads from the request, found by parsing and without AI.
 *
 * The AI once left `ticketId` out of a tool that closes a ticket, and every check passed: the
 * number is read from the request's body, and only the address was looked at. Such a tool can
 * never work, and nobody sees why. So the AI's list of inputs is compared with the code.
 *
 * Three answers for each input:
 *   needed   - the code refuses without it, or finds a record by it: it must be there and required
 *   expected - the body's code uses it as it comes: it must be there, required or not
 *   optional - the code manages without it: the developer is told when it was left out
 *
 * Known limits: a body read by a library that the route only configures, or taken apart in a loop,
 * shows no names. That is `unclear`, and the developer is told rather than the draft refused.
 */
import { identityInputs, pathParameters } from "@packages/shared";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { type Parsed, unwrap } from "./modules.js";
import type { Given } from "./nest-inputs.js";
import { appRoute, type RouteCode, routeCode, stops } from "./route-code.js";
import type { Named, Schema } from "./shapes.js";
import { contains } from "./values.js";
import type { Candidate } from "./work-list.js";

export type InputRead = Named;
export type InputsRead = {
  inputs: InputRead[];
  /** The body is handed on whole somewhere, so there may be inputs we could not name. */
  unclear?: { file: string; line: number };
};

/** Read more than once, the strongest counts. A record looked up by an input that may be missing is a choice. */
const STRENGTH = ["expected", "lookup", "optional", "needed"] as const;
type Use = (typeof STRENGTH)[number];
const stronger = (a: Use, b: Use): Use => (STRENGTH.indexOf(a) > STRENGTH.indexOf(b) ? a : b);
/** Left out of an address, a filter changes nothing. Only what the code refuses without is needed. */
const asQuery = (use: Use): Use => (use === "expected" ? "optional" : use);
const calledName = (c: ts.CallExpression) =>
  ts.isPropertyAccessExpression(c.expression)
    ? c.expression.name.text
    : ts.isIdentifier(c.expression)
      ? c.expression.text
      : "";
const plain = (n: ts.Expression): ts.Expression => {
  const u = unwrap(n);
  return ts.isAwaitExpression(u) || ts.isNonNullExpression(u) ? plain(u.expression) : u;
};
const isRequest = (n: ts.Expression): boolean => {
  const u = plain(n);
  return ts.isIdentifier(u)
    ? /^(req|request)$/i.test(u.text)
    : ts.isPropertyAccessExpression(u) && /^(req|request)$/.test(u.name.text);
};

type Declared = ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration;

class Reader {
  /** Parameters that are given the body, or the query. */
  private readonly bodies = new Set<ts.Node>();
  private readonly queries = new Set<ts.Node>();
  private readonly found = new Map<string, { use: Use; at: ts.Node }>();
  /** Names being followed right now: `const a = b, b = a` is nonsense, and must not hang us. */
  private readonly following = new Set<ts.Node>();
  private unclear: ts.Node | undefined;
  /** `given`: what the framework gives to which parameter, as in `@Body() order` and `@Query("page") page`. */
  constructor(
    private readonly code: Extract<RouteCode, { ok: true }>,
    private readonly given: readonly Given[],
  ) {
    for (const { param, from, name } of given) {
      if (name === undefined) (from === "body" ? this.bodies : this.queries).add(param);
    }
  }

  read(): InputsRead {
    const known = () => this.bodies.size + this.queries.size;
    // A helper that is given the body may give it to another, so go round until nothing is new.
    for (let before = -1; before !== known(); ) {
      before = known();
      this.each((n, file) => ts.isCallExpression(n) && this.passOn(n, file));
    }
    for (const { param, from, name } of this.given) {
      if (name === undefined) continue;
      const use = ts.isIdentifier(param.name) ? this.needOfName(param.name) : "expected";
      const mayBeMissing = from === "query" || param.questionToken || param.initializer;
      this.add(name, param, mayBeMissing ? asQuery(use) : use);
    }
    this.each((n, file) => this.look(n, file));
    const inputs = [...this.found].map(([name, { use, at }]) => ({
      name,
      need: use === "lookup" ? ("needed" as const) : use,
      ...where(at),
    }));
    const at = this.unclear;
    return { inputs, ...(at && { unclear: where(at) }) };
  }

  /** Every node that lies wholly inside the picked code. */
  private each(visit: (n: ts.Node, file: Parsed) => unknown) {
    for (const { file, ranges } of this.code.picked) {
      const walk = (n: ts.Node) => {
        if (this.code.never.has(n)) return;
        const [from, to] = [n.getStart(file.sf), n.end];
        if (!ranges.some(([a, b]) => from < b && to > a)) return;
        if (ranges.some(([a, b]) => a <= from && to <= b)) visit(n, file);
        n.forEachChild(walk);
      };
      walk(file.sf);
    }
  }

  private once<T>(n: ts.Node, otherwise: T, follow: () => T): T {
    if (this.following.has(n)) return otherwise;
    this.following.add(n);
    try {
      return follow();
    } finally {
      this.following.delete(n);
    }
  }

  private declarationOf(id: ts.Identifier): Declared | undefined {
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

  /** Text collected from the request: `for await (const c of req) text += c`, or `req.on("data", ...)`. */
  private isRawText(n: ts.Node): boolean {
    if (ts.isIdentifier(n)) {
      const d = this.declarationOf(n);
      if (!d) return false;
      const from = d.initializer;
      if (from && this.once(d, false, () => this.isBody(from))) return true;
      let collected = false;
      const visit = (x: ts.Node) => {
        const source =
          ts.isForOfStatement(x) && isRequest(x.expression)
            ? x.statement
            : ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && calledName(x) === "on"
              ? isRequest(x.expression.expression) && x.arguments[1]
              : undefined;
        if (source && mentions(source, n.text)) collected = true;
        x.forEachChild(visit);
      };
      const scope = d.parent.parent?.parent; // declaration, list, statement, block
      if (ts.isVariableDeclaration(d) && scope) visit(scope);
      return collected;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      if (calledName(n) === "text" && isRequest(n.expression.expression)) return true;
    }
    return ts.forEachChild(n, (c) => this.isRawText(c) || undefined) ?? false;
  }

  /** Is this the request's body, as an object? */
  private isBody(raw: ts.Expression): boolean {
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
          isRequest(from.initializer)
        );
      }
      const from = ts.isVariableDeclaration(d) && d.initializer;
      return from ? this.once(d, false, () => this.isBody(from)) : false;
    }
    if (ts.isBinaryExpression(n) && isFallback(n)) return this.isBody(n.left);
    if (ts.isPropertyAccessExpression(n)) return n.name.text === "body" && isRequest(n.expression);
    if (!ts.isCallExpression(n)) return false;
    const name = calledName(n);
    const [first] = n.arguments;
    if (
      name === "json" &&
      ts.isPropertyAccessExpression(n.expression) &&
      isRequest(n.expression.expression)
    ) {
      return true;
    }
    if (!first) return false;
    if (/^parse(Async)?$/.test(name)) return this.isBody(first) || this.isRawText(first);
    return /body|json/i.test(name) && isRequest(first); // await readBody(req)
  }

  /** `req.query`, or a name for it. */
  private isQuery(raw: ts.Expression): boolean {
    const n = plain(raw);
    if (ts.isPropertyAccessExpression(n)) return n.name.text === "query" && isRequest(n.expression);
    if (ts.isBinaryExpression(n) && isFallback(n)) return this.isQuery(n.left);
    const d = ts.isIdentifier(n) ? this.declarationOf(n) : undefined;
    if (!d || this.queries.has(d)) return d !== undefined;
    const from = ts.isVariableDeclaration(d) && d.initializer;
    return from ? this.once(d, false, () => this.isQuery(from)) : false;
  }

  /** `close(body, customer)`: that parameter of `close` is the body too. */
  private passOn(call: ts.CallExpression, file: Parsed) {
    call.arguments.forEach((arg, i) => {
      const to = this.isBody(arg) ? this.bodies : this.isQuery(arg) ? this.queries : undefined;
      if (!to) return;
      for (const { parameters } of this.runBy(call, file)) if (parameters[i]) to.add(parameters[i]);
    });
  }
  /** The functions a call may run. By name, as the picker goes, when it is not known what the name is of. */
  private runBy(call: ts.CallExpression, file: Parsed): ts.SignatureDeclaration[] {
    const name = calledName(call);
    const e = call.expression;
    const of = this.code.links(file, e).of?.get(e);
    // The `create` of `this.orders.create(body)` is not the `create` this is written in.
    const isOther = ts.isPropertyAccessExpression(e);
    const out: ts.SignatureDeclaration[] = [];
    this.each((n) => {
      const fn =
        ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)
          ? n
          : (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) &&
              n.initializer &&
              ts.isFunctionLike(n.initializer)
            ? n.initializer
            : undefined;
      if (!fn || (n as ts.NamedDeclaration).name?.getText() !== name) return;
      if (of ? of.includes(n.parent) : !(isOther && contains(fn, call))) out.push(fn);
    });
    return out;
  }

  private look(n: ts.Node, file: Parsed) {
    // parsed.ticketId, parsed["ticketId"]
    if (ts.isPropertyAccessExpression(n) && this.isBody(n.expression)) {
      if (!isCall(n)) this.add(n.name.text, n, this.needOf(n));
    } else if (ts.isElementAccessExpression(n) && this.isBody(n.expression)) {
      const key = n.argumentExpression;
      if (ts.isStringLiteralLike(key)) this.add(key.text, n, this.needOf(n));
      else this.unclear ??= n;
    } else if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isObjectBindingPattern(n.name)) {
      const isBody = this.bodies.has(n) || (n.initializer && this.isBody(n.initializer));
      const isQuery = this.queries.has(n) || (n.initializer && this.isQuery(n.initializer));
      if (isBody || isQuery) this.takeApart(n.name, !isBody);
    } else if (ts.isCallExpression(n)) {
      this.lookInCall(n, file);
    } else if (ts.isNewExpression(n) && n.arguments?.some((a) => this.isBody(a))) {
      this.unclear ??= n;
    } else if (ts.isSpreadAssignment(n) || ts.isPropertyAssignment(n)) {
      // { ...body } and { data: body }
      if (this.isBody(ts.isSpreadAssignment(n) ? n.expression : n.initializer)) this.unclear ??= n;
    } else if (ts.isShorthandPropertyAssignment(n) && this.isBody(n.name)) this.unclear ??= n;
    // req.query.status
    if (ts.isPropertyAccessExpression(n) && !isCall(n) && this.isQuery(n.expression)) {
      this.addQuery(n.name.text, n);
    }
  }

  private lookInCall(n: ts.CallExpression, file: Parsed) {
    // url.searchParams.get("status")
    const [first] = n.arguments;
    const on = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined;
    if (on && calledName(n) === "get" && first && ts.isStringLiteralLike(first)) {
      if (/searchParams$/.test(on.getText())) this.addQuery(first.text, n);
    }
    // Handed on whole, to something that is neither a parser nor a function we can see into.
    if (/^parse(Async)?$/.test(calledName(n))) return;
    if (n.arguments.some((a) => this.isBody(a)) && this.runBy(n, file).length === 0) this.unclear ??= n;
  }

  private takeApart(pattern: ts.ObjectBindingPattern, isFromQuery = false) {
    for (const e of pattern.elements) {
      if (e.dotDotDotToken) {
        this.unclear ??= e;
        continue;
      }
      const name = (e.propertyName ?? e.name).getText().replace(/^["']|["']$/g, "");
      const need = e.initializer
        ? "optional"
        : ts.isIdentifier(e.name)
          ? this.needOfName(e.name)
          : "expected";
      this.add(name, e, isFromQuery ? asQuery(need) : need);
    }
  }

  private addQuery(name: string, at: ts.Expression) {
    this.add(name, at, asQuery(this.needOf(at)));
  }

  private add(name: string, at: ts.Node, use: Use) {
    const known = this.found.get(name);
    if (!known || stronger(known.use, use) !== known.use) this.found.set(name, { use, at });
  }

  /** What one use of a value says about whether the code can do without it. */
  private needOf(use: ts.Expression): Use {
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
  private needOfName(name: ts.Identifier): Use {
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

const isFallback = (n: ts.BinaryExpression) =>
  n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
  n.operatorToken.kind === ts.SyntaxKind.BarBarToken;
const isCall = (n: ts.Expression) => ts.isCallExpression(n.parent) && n.parent.expression === n;
const isLabel = (n: ts.Identifier) =>
  (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) ||
  (ts.isPropertyAssignment(n.parent) && n.parent.name === n);
const where = (n: ts.Node) => {
  const sf = n.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 };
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
  return ts.isIfStatement(n.parent) && n.parent.expression === n && stops(n.parent.thenStatement);
}

/** For an operation that is only in the API description: what the description says it needs. */
function inDescription(candidate: Candidate, file: EvidenceFile | undefined): InputRead[] {
  type Any = Record<string, unknown> | undefined;
  let root: Any;
  try {
    root = JSON.parse(file?.text ?? "") as Any;
  } catch {
    return [];
  }
  const follow = (v: unknown): Any => {
    let at = v as Any;
    for (let i = 0; i < 5 && typeof at?.$ref === "string"; i++) {
      at = (at.$ref as string)
        .replace(/^#\//, "")
        .split("/")
        .reduce<Any>((o, k) => o?.[k] as Any, root);
    }
    return at;
  };
  const path = (root?.paths as Any)?.[candidate.openApiPath ?? candidate.path] as Any;
  const operation = path?.[candidate.method.toLowerCase()] as Any;
  const out: InputRead[] = [];
  const add = (name: unknown, required: boolean) =>
    typeof name === "string" &&
    out.push({ name, need: required ? "needed" : "optional", file: candidate.openApiFile ?? "", line: 1 });
  for (const list of [path?.parameters, operation?.parameters]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const p = follow(raw);
      if (p?.in === "query") add(p.name, p.required === true);
    }
  }
  const content = follow(operation?.requestBody)?.content as Any;
  const schema = follow((content?.["application/json"] as Any)?.schema);
  const required = Array.isArray(schema?.required) ? schema.required : [];
  for (const name of Object.keys((schema?.properties as Any) ?? {})) add(name, required.includes(name));
  return out;
}

/** What the developer is told about a tool's inputs that is no reason to refuse it. */
export function inputNotes(
  read: InputsRead,
  schema: unknown,
  address: string,
): { message: string; file: string; line: number }[] {
  const offered = (schema as { properties?: object } | null)?.properties ?? {};
  const notes = read.inputs
    .filter((i) => i.need === "optional" && !Object.hasOwn(offered, i.name))
    .map((i) => ({
      message: `The code can also use "${i.name}", which this tool does not ask for. Add it to the inputs if customers need it.`,
      file: i.file,
      line: i.line,
    }));
  const inAddress = pathParameters(address);
  for (const i of read.inputs.filter((x) => inAddress.includes(x.name))) {
    notes.push({
      message: `Your code reads "${i.name}" from the address and also here. The tool sends it only in the address.`,
      file: i.file,
      line: i.line,
    });
  }
  if (read.unclear) {
    notes.push({
      message:
        "The request's data is handed on whole here, so we could not see every input the code reads. Compare the tool's inputs with your code.",
      ...read.unclear,
    });
  }
  return notes;
}

/** What the framework itself is told about the inputs. It may refuse a call before the route's code runs. */
function withSchema(read: InputsRead, schema: Schema): InputsRead {
  const inputs = new Map(read.inputs.map((i) => [i.name, i]));
  for (const i of schema.inputs) if (i.need === "needed" || !inputs.has(i.name)) inputs.set(i.name, i);
  // Handed on whole, but the schema has the names. One we could not read is unclear by itself.
  const unclear = schema.hidden ?? (schema.hasBody ? undefined : read.unclear);
  return { inputs: [...inputs.values()], ...(unclear && { unclear }) };
}

export function inputsRead(candidate: Candidate, files: EvidenceFile[]): InputsRead {
  let out: InputsRead = { inputs: [] };
  if (candidate.evidence) {
    const code = routeCode(candidate, files);
    const route = appRoute(candidate, files);
    const given = route && "given" in route ? route.given : [];
    if (code.ok) out = new Reader(code, given).read();
    if (route && "schema" in route && route.schema) out = withSchema(out, route.schema);
  }
  // The code is the truth, and the app's own description of itself is the next best thing.
  if (!candidate.evidence || out.unclear) {
    const file = files.find((f) => f.path === candidate.openApiFile);
    const known = new Set(out.inputs.map((i) => i.name));
    out.inputs.push(...inDescription(candidate, file).filter((i) => !known.has(i.name)));
  }
  // Who the customer is never becomes an input, even when the code reads it from one.
  const inputs = out.inputs.filter((i) => identityInputs({ properties: { [i.name]: {} } }).length === 0);
  return { ...out, inputs };
}
