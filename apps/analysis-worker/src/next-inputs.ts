/**
 * Finds which inputs an operation of a Next.js app takes from its request.
 *
 * Next is told nothing about them: each route takes its own request apart. Most apps let a Zod schema look
 * at the data first, `newOrder.parse(await request.json())`. Such a schema has every name and refuses a call
 * without what is needed, so where it can be read, what happens to the data after it says nothing new.
 *
 * It may be used in a function of the app's own, `parseRequest(request, newOrder)`, or be given to what the
 * route is wrapped in, `withApi({ schemas: { body: newOrder }, handler })`. Those go by their names.
 *
 * By parsing only. Nothing is imported or run.
 */
import ts from "typescript";
import {
  type Code,
  calledName,
  InputsReader,
  isCall,
  isFallback,
  saysNo,
  sendsInAddress,
  type Use,
  where,
} from "./inputs-reader.js";
import { boundNames, type Parsed } from "./modules.js";
import type { Asks, NextRoute } from "./next.js";
import type { From, Named } from "./shapes.js";
import {
  type AnyFunction,
  assigned,
  contains,
  functionAround,
  givenAs,
  holderOf,
  isFunction,
  isGiven,
  nameOf,
  plain,
  type RouteNote,
  returned,
  takenFrom,
} from "./values.js";

/**
 * What something is, seen from the request. `search` is what `URL` makes of an address, and `address` is
 * one as text. `both` has a body and a query in it. `read body` tells whether the body was right and has it:
 * `{ success, data }`. Of what is `named`, a schema has said every name already. And an object of the code's
 * own, `{ input: await request.json() }`, is what its parts are.
 */
type Kind =
  | "request"
  | From
  | "search"
  | "url"
  | "address"
  | "text"
  | "both"
  | `read ${From}`
  | "named"
  | ts.ObjectLiteralExpression;
/**
 * What a schema looks at. `whole` are the parts of the request that it gets with everything in them, and
 * `byHand` is what the code puts in: `start` in `{ from: searchParams.get("start") }`.
 */
type Data = { from: From; whole: readonly From[]; byHand: ReadonlyMap<string, ts.Expression> };
/** `isSure`: a call without what it needs is refused. `isAround`: by what the route is wrapped in. */
type Check = Data & { names: Named[]; isSure: boolean; isAround?: true };

/** `newOrder.parse(data)` */
const PARSES = /^(safe)?(parse|decode|validate)(Sync|Async)?$|^spa$/i;
/** A function that gets both a schema and the data for it. */
const LOOKS_AT = /pars|valid|check|read|decode|body|json|quer|search|input|param|request/i;
/** What goes out is not asked for. */
const GOES_OUT = /respon|output|reply/i;
/** Parts of a request that Gatehouse fills in by itself, or not at all: `route().params(orderId)`. */
const NOT_AN_INPUT = /^(?!.*(quer|search)).*(param|header|cookie|context|meta)/i;
/** What a function of the app's own is called that gives the body, the query, or both of them. */
const GIVES_BODY =
  /^(?!(with|has|is|set|check|verify|assert|limit|sign|log|hash|accepts|wants|expects|skip)[A-Z]).*(body|json|buffer|payload)$/i;
const GIVES_QUERY = /(quer(y|ies)|search)(params)?$|^(get|read|parse)(search|quer(y|ies))/i;
const GIVES_BOTH = /^(get|read|parse|valid|check|process|decode)\w*(request|inputs?|params)$/i;
/** `getTokenFromBody` gives one thing out of it, and `getDataFromRequest` all of it. */
const GIVES_PART = /(?<!body|json|data|inputs?|params|query|payload|search)from/i;
/** Where the data is, in what tells how it went, and the words for that. */
const DATA = /^(data|value|output|body|json|input|payload|parsed|query|params)$/;
const SAYS_HOW = /^(success|ok|errors?|issues)$/;
/** Nobody reads a name from data here. */
const ONLY_LOOKS = /^(console|log(ger)?)\b|\blog(ger)?\.\w+$|^Array\.isArray$|\bbody\??\.cancel$/i;
/** What the parameter is called that has a route's own functions in it: `options.onError(...)`. */
const HAS_HANDLERS = /^(opts?|options|config|settings|handlers?|callbacks?|hooks?)$/i;
const TAKES_FORM =
  "Your code takes a form or a file here. Gatehouse sends its inputs as JSON, so this tool cannot work yet.";

export class NextInputs extends InputsReader {
  private readonly asks: Asks;
  private readonly said: readonly RouteNote[];
  /** What the parameters of functions are given. */
  private readonly kinds = new Map<ts.Node, Kind>();
  /**
   * Those of them that a wrapper gives to its handler. It is known better what they are than that a handler
   * gets something of the request.
   */
  private readonly byWrapper = new Set<ts.Node>();
  private readonly known = new Map<ts.Node, Kind | undefined>();
  /** Functions that take the request apart for others, who get what is in it. */
  private readonly readers = new Set<ts.Node>();
  /** `{ body }` in a call of a function that we can see into. */
  private readonly handed = new Set<ts.Node>();
  private readonly checks: Check[] = [];
  private readonly lost = new Map<From, ts.Node>();
  private form: ts.Node | undefined;
  private isJson = false;

  constructor(code: Code, { asks, method, said }: NextRoute) {
    super(code, [], method);
    this.asks = asks;
    this.said = said;
    for (const call of asks.around) this.lookAround(call);
  }

  // --- what something is ---------------------------------------------------------------------------

  protected override howMuch(): number {
    this.known.clear(); // what a function is given says more about what is done in it
    return this.kinds.size + this.readers.size;
  }
  protected override isRequest(n: ts.Expression): boolean {
    return this.asks.isRequest(n);
  }
  protected override isBody(n: ts.Expression): boolean {
    return this.kindOf(n) === "body";
  }
  protected override isQuery(n: ts.Expression): boolean {
    return this.kindOf(n) === "query";
  }
  protected override isData(n: ts.Expression): boolean {
    const kind = this.kindOf(n);
    return typeof kind === "object" || asPart(kind) !== undefined;
  }
  protected override givenTo(d: ts.VariableDeclaration | ts.ParameterDeclaration): From | undefined {
    return asPart(this.kindOfWhole(d));
  }

  private kindOf(raw: ts.Expression): Kind | undefined {
    const n = plain(raw);
    if (this.known.has(n)) return this.known.get(n);
    const kind = this.once(n, undefined, () => this.find(n));
    this.known.set(n, kind);
    return kind;
  }
  private find(n: ts.Expression): Kind | undefined {
    const d = ts.isIdentifier(n) ? this.declarationOf(n) : undefined;
    if (d && this.byWrapper.has(d)) return this.kinds.get(d);
    if (this.asks.isRequest(n)) return "request";
    if (ts.isIdentifier(n)) return this.kindOfName(n);
    if (ts.isPropertyAccessExpression(n)) return this.partOf(this.kindOf(n.expression), n.name.text);
    if (ts.isBinaryExpression(n)) return isFallback(n) ? this.kindOf(n.left) : undefined;
    if (ts.isConditionalExpression(n)) {
      // isGet ? req.query : req.body
      const done = [n.whenTrue, n.whenFalse].filter((x) => !this.code.never.has(x));
      return done.map((x) => this.kindOf(x)).find((k) => k !== undefined);
    }
    if (ts.isObjectLiteralExpression(n))
      return n.properties.some((p) => this.kindOfProperty(p) !== undefined) ? n : undefined;
    if (ts.isNewExpression(n)) {
      const of = n.arguments?.[0] && this.kindOf(n.arguments[0]);
      if (n.expression.getText() === "URL") return of === "address" || of === "url" ? "url" : undefined;
      if (isCopy(n)) return of === "request" || of === "address" || of === "url" ? "request" : undefined;
      // Made of the text of a body it is a form, and no address.
      return n.expression.getText() === "URLSearchParams" && of && of !== "text" ? "search" : undefined;
    }
    return ts.isCallExpression(n) ? this.kindOfCall(n) : undefined;
  }
  private hasRequest(kind: Kind | undefined): boolean {
    return typeof kind === "object"
      ? kind.properties.some((p) => this.hasRequest(this.kindOfProperty(p)))
      : kind === "request";
  }
  /** What `body: x` holds, or `...x` adds. */
  private kindOfProperty(p: ts.ObjectLiteralElementLike): Kind | undefined {
    const value = ts.isSpreadAssignment(p) ? p.expression : valueIn(p);
    return value && this.kindOf(value);
  }
  private kindOfName(n: ts.Identifier): Kind | undefined {
    const d = this.declarationOf(n);
    if (!d || ts.isParameter(d)) return d && this.kinds.get(d);
    if (ts.isBindingElement(d)) return this.kindOfPart(d);
    const from = d.initializer && this.kindOf(d.initializer);
    if (from) return from;
    // let body; try { body = await request.json() } catch { ... }
    const later = assigned(functionAround(d)?.body ?? d.getSourceFile(), n.text);
    return later && this.kindOf(later);
  }
  /** The `query` of `const { query } = req`, and of what a function is given. */
  private kindOfPart(e: ts.BindingElement): Kind | undefined {
    if (e.dotDotDotToken) return undefined;
    return this.kinds.get(e) ?? this.partOf(this.kindOfWhole(e.parent.parent), takenFrom(e));
  }
  private kindOfWhole(d: ts.Node): Kind | undefined {
    if (ts.isBindingElement(d)) return this.kindOfPart(d);
    const known = this.kinds.get(d) ?? (this.asks.isGiven(d) ? "request" : undefined);
    const from = ts.isVariableDeclaration(d) || ts.isParameter(d) ? d.initializer : undefined;
    return known ?? (from && this.kindOf(from));
  }
  private partOf(of: Kind | undefined, name: string): Kind | undefined {
    if (of === "named" || of === undefined) return of;
    if (typeof of === "object") {
      const own = of.properties.find((p) => p.name && nameOf(p.name) === name);
      if (own) return this.kindOfProperty(own);
      const others = of.properties.filter(ts.isSpreadAssignment);
      return others.map((p) => this.partOf(this.kindOfProperty(p), name)).find((k) => k !== undefined);
    }
    if (of === "url" && name === "searchParams") return "search";
    if (of === "url") return /^(search|href)$/.test(name) ? "address" : undefined;
    if (of === "read body" || of === "read query")
      return DATA.test(name) ? (of === "read body" ? "body" : "query") : undefined;
    if (of !== "request" && of !== "both") return undefined;
    if (/^(query|search(Params)?)$/.test(name)) return this.unlessNamed("query");
    if (name === "body") return this.unlessNamed("body");
    if (of === "both")
      return /^(data|json|input|payload)$/.test(name) ? this.unlessNamed(this.usual) : undefined;
    if (name === "parsedInput") return "both";
    return name === "nextUrl" ? "url" : name === "url" ? "address" : undefined;
  }
  /**
   * Where a name comes from that is in an object because of what is spread in it: `{ ...req.body, user }`.
   * `unsure` when it may be from something that we cannot see into: `{ ...context, ...req.body }`.
   */
  private spreadIn(of: ts.ObjectLiteralExpression, name: string): From | "unsure" | undefined {
    const from: From[] = [];
    let isSure = true;
    const visit = (o: ts.ObjectLiteralExpression): boolean =>
      o.properties.some((p) => {
        if (!ts.isSpreadAssignment(p)) return p.name !== undefined && nameOf(p.name) === name;
        const kind = this.kindOf(p.expression);
        if (typeof kind === "object") return visit(kind);
        from.push(...this.allIn(kind));
        if (kind) return false;
        const own = madeOf(p.expression, this.asks.valueOf);
        if (!own) isSure = false;
        return own?.some(visit) ?? false;
      });
    if (visit(of) || from.length === 0) return undefined;
    return isSure ? this.eitherOf(from) : "unsure";
  }
  /** What the route is wrapped in may have looked at it. */
  private unlessNamed(from: From): Kind {
    return this.checks.some((c) => c.isAround && c.from === from) ? "named" : from;
  }
  /** Where the inputs for this method are, when nothing else says so. */
  private get usual(): From {
    return sendsInAddress(this.method) ? "query" : "body";
  }

  private kindOfCall(n: ts.CallExpression): Kind | undefined {
    const name = calledName(n);
    const on = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined;
    const of = on && this.kindOf(on);
    if (of === "request" && name === "json") return this.unlessNamed("body");
    if (of === "request") return name === "text" ? "text" : undefined;
    // request.json().catch(() => ({})), and url.searchParams.entries()
    if (of && /^(catch|finally|entries|trim)$/.test(name)) return of;
    if (of)
      return name !== "toString" ? undefined : of === "search" ? "address" : of === "body" ? "text" : of;
    if (this.checkIn(n)) return "named";

    const given = n.arguments.map((a) => this.kindOf(a));
    const [first] = given;
    const isAddress = given.some((k) => k === "address" || k === "url" || k === "search");
    if (on && PARSES.test(name) && !/^validate/.test(name)) {
      const from = this.lostIn(first) ?? (isAddress ? "query" : undefined);
      return from && (name.startsWith("s") ? `read ${from}` : from);
    }
    if (name === "fromEntries") return this.lostIn(first);
    // A function of the app's own: what it gives back in the end, or else what its name says
    const fn = this.functionOf(n);
    const back = fn && returned(fn).findLast((r) => !isNothing(r) && !ts.findAncestor(r, ts.isCatchClause));
    const kind = back && this.kindOf(back);
    if (kind || (back && ts.isObjectLiteralExpression(plain(back))) || GIVES_PART.test(name)) return kind;
    const isGiven = given.includes("request");
    const isQuery = (isGiven || isAddress) && GIVES_QUERY.test(name);
    if (isQuery || (isAddress && /params$/i.test(name))) return tellsHow(n) ? "read query" : "query";
    if (isGiven && GIVES_BODY.test(name)) return tellsHow(n) ? "read body" : "body";
    return isGiven && GIVES_BOTH.test(name) ? "both" : undefined;
  }
  private functionOf(n: ts.CallExpression) {
    const to = this.asks.valueOf(n.expression);
    return to && isFunction(to) ? to : undefined;
  }
  /** The route's own function, where what it is wrapped in calls it: `handler(order)`, `options.handler(order)`. */
  private handlerOf(n: ts.CallExpression): AnyFunction | undefined {
    const e = plain(n.expression);
    const on = ts.isPropertyAccessExpression(e) ? e : undefined;
    const given = this.asks.valueOf(on ? on.expression : e);
    if (!given || !isGiven(given)) return undefined;
    const param = ts.isParameter(given) ? given : (given.parent.parent as ts.ParameterDeclaration);
    const key = on?.name.text ?? (ts.isBindingElement(given) ? takenFrom(given) : undefined);
    const i = param.parent.parameters.indexOf(param);
    for (const around of this.asks.around) {
      // withBody(handler), and in validate(newOrder)(handler) it is a function that the first one gives
      for (let c: ts.Expression = around; ts.isCallExpression(c); c = plain(c.expression)) {
        const to = this.functionOf(firstOf(c));
        const arg = to && contains(to, param) && c.arguments[i];
        const value = arg && this.asks.valueOf(arg);
        const own =
          value && key !== undefined && ts.isObjectLiteralExpression(value)
            ? value.properties.find((p) => p.name && nameOf(p.name) === key)
            : value;
        const fn = own && ts.isPropertyAssignment(own) ? this.asks.valueOf(own.initializer) : own;
        if (fn && isFunction(fn)) return fn;
      }
    }
    return undefined;
  }
  /** `handler({ req, body })` in what a route is wrapped in: what the route does with it is looked at there. */
  private isHandler(n: ts.Node): boolean {
    if (!ts.isCallExpression(n)) return false;
    const e = plain(n.expression);
    const on = ts.isPropertyAccessExpression(e) ? plain(e.expression) : undefined;
    if (on && !(ts.isIdentifier(on) && HAS_HANDLERS.test(on.text))) return false;
    const to = this.asks.valueOf(on ?? e);
    return to !== undefined && isGiven(to);
  }

  // --- schemas ---------------------------------------------------------------------------------------

  /** A call that looks at data from the request with a schema, when we can read that. */
  private checkIn(n: ts.CallExpression): Check | undefined {
    const name = calledName(n);
    const on = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined;
    const isIt = (x: ts.Expression) => this.asks.namesIn(x) !== undefined;
    const schema =
      on && PARSES.test(name) && isIt(on)
        ? on
        : LOOKS_AT.test(name) && n.arguments.find((a) => !GOES_OUT.test(a.getText()) && isIt(a));
    const names = schema && this.asks.namesIn(schema);
    const data = n.arguments.map((a) => (a === schema ? undefined : this.dataIn(a, name))).find((d) => d);
    if (!names || !data) return undefined;
    return { ...data, names, isSure: isRefused(n) && this.isAlways(n) };
  }
  /** What of the request some data is, in a call with this name. */
  private dataIn(raw: ts.Expression, called: string): Data | undefined {
    const n = plain(raw);
    if (!ts.isObjectLiteralExpression(n)) {
      const kind = this.kindOf(n);
      const whole = kind === "request" ? [this.saidBy(called)] : this.allIn(kind);
      const from = this.eitherOf(whole);
      return from && { from, whole, byHand: this.putIn(n) };
    }
    // { ...body, id } and { page: searchParams.get("page") }
    const spread = n.properties.filter(ts.isSpreadAssignment);
    const byHand = spread.length > 0 ? this.putIn(n) : new Map<string, ts.Expression>();
    let part: From | undefined;
    for (const p of n.properties) {
      const value = valueIn(p);
      if (!value || !p.name) continue;
      byHand.set(nameOf(p.name), value);
      part ??= this.inputIn(value)?.from;
    }
    const whole = spread.flatMap((p) => this.allIn(this.kindOf(p.expression)));
    const from = this.eitherOf(whole) ?? part;
    return from && { from, whole, byHand };
  }
  private saidBy(name: string): From {
    return /quer|search/i.test(name) ? "query" : /body|json/i.test(name) ? "body" : this.usual;
  }
  /** The one input that an expression is, when nothing is put in its place if it is missing. */
  private inputIn(raw: ts.Expression): { name: string; from: From } | undefined {
    const n = plain(raw);
    const part = (from: From | undefined, name: string) => from && { name, from };
    if (ts.isBinaryExpression(n))
      return isFallback(n) && /^(undefined|null)$/.test(n.right.getText()) ? this.inputIn(n.left) : undefined;
    if (ts.isPropertyAccessExpression(n)) return part(asPart(this.kindOf(n.expression)), n.name.text);
    if (ts.isIdentifier(n)) {
      const d = this.declarationOf(n);
      if (d && ts.isBindingElement(d))
        return d.initializer ? undefined : part(asPart(this.kindOfWhole(d.parent.parent)), takenFrom(d));
      const from = d && ts.isVariableDeclaration(d) ? d.initializer : undefined;
      return from && this.once(n, undefined, () => this.inputIn(from));
    }
    const [first] = ts.isCallExpression(n) ? n.arguments : [];
    if (!first || !ts.isCallExpression(n)) return undefined;
    if (/^(Number|parseInt|parseFloat)$/.test(n.expression.getText())) return this.inputIn(first);
    const isGet = ts.isPropertyAccessExpression(n.expression) && calledName(n) === "get";
    const of = isGet && this.kindOf((n.expression as ts.PropertyAccessExpression).expression);
    return part(
      of && ts.isStringLiteralLike(first) ? this.lostIn(of) : undefined,
      first.getText().slice(1, -1),
    );
  }
  /** Whether the code always comes to this place for this method, when it does what the place is in. */
  private isAlways(n: ts.Node): boolean {
    for (let at = n; !ts.isFunctionLike(at.parent) && !ts.isSourceFile(at.parent); at = at.parent) {
      const p = at.parent;
      const isMet = (of: ts.Expression, is: boolean) => this.asks.isMet(of) === is;
      if (ts.isCatchClause(p)) return false;
      if (ts.isIfStatement(p) && at !== p.expression && !isMet(p.expression, at === p.thenStatement))
        return false;
      if (ts.isConditionalExpression(p) && at !== p.condition && !isMet(p.condition, at === p.whenTrue))
        return false;
      if (ts.isCaseOrDefaultClause(p) && !this.asks.isMethod(p.parent.parent.expression)) return false;
      if (!ts.isBinaryExpression(p) || at !== p.right) continue;
      const sign = p.operatorToken.getText();
      if (sign === "??" || (/^(&&|\|\|)$/.test(sign) && !isMet(p.left, sign === "&&"))) return false;
    }
    return true;
  }

  /** `withApi({ schemas: { body: newOrder }, handler })`: what the route is wrapped in looks at the inputs first. */
  private lookAround(call: ts.CallExpression) {
    const take = (raw: ts.Expression, from: From) => {
      const names = this.asks.namesIn(raw);
      if (names)
        this.checks.push({ names, from, whole: [from], isSure: true, isAround: true, byHand: NOTHING });
      else if (!ts.isLiteralExpression(raw)) this.hide(raw, from);
    };
    const visit = (o: ts.ObjectLiteralExpression) => {
      for (const p of o.properties) {
        const value = valueIn(p);
        const name = p.name ? nameOf(p.name) : "";
        if (!value || GOES_OUT.test(name) || isFunction(plain(value))) continue;
        const inner = this.asks.valueOf(value);
        const isOne =
          /^(request)?(quer(y|ies)|search(params)?|body|json|payload|input|data|schema)s?(schema|shape|validator)?$/i;
        if (inner && ts.isObjectLiteralExpression(inner)) {
          if (isOne.test(name) || /^(valid|request|input|pars)/i.test(name)) visit(inner);
        } else if (isOne.test(name)) take(value, this.saidBy(name));
      }
    };
    // validate(newOrder)(handler), and route().body(newOrder).handler(handler)
    let c: ts.Expression = call;
    for (; ts.isCallExpression(c) || ts.isPropertyAccessExpression(c); c = plain(c.expression)) {
      const name = ts.isCallExpression(c) ? calledName(c) : "";
      if (!ts.isCallExpression(c) || GOES_OUT.test(name) || NOT_AN_INPUT.test(name)) continue;
      for (const a of c.arguments) {
        const o = isFunction(plain(a)) ? undefined : this.asks.valueOf(a);
        if (o && ts.isObjectLiteralExpression(o)) visit(o);
        else if (this.asks.namesIn(a)) take(a, this.saidBy(name));
      }
    }
  }

  // --- going through the code ------------------------------------------------------------------------

  protected override runBy(call: ts.CallExpression, file: Parsed): ts.SignatureDeclaration[] {
    const fn = this.functionOf(call) ?? this.handlerOf(call);
    if (!fn) {
      // Only its name is the same when that one is given the request, and here it is something else.
      const isOther = (p: ts.ParameterDeclaration, i: number) =>
        this.asks.isGiven(p) && call.arguments[i] && !this.hasRequest(this.kindOf(call.arguments[i]));
      return super.runBy(call, file).filter((f) => !f.parameters.some(isOther));
    }
    const [sf, from] = [fn.getSourceFile(), fn.getStart()];
    const isHere = this.code.picked.some(
      (p) => p.file.sf === sf && p.ranges.some(([a, b]) => a <= from && fn.end <= b),
    );
    return isHere ? [fn] : [];
  }
  protected override passOn(call: ts.CallExpression, file: Parsed) {
    const isHandler = !this.functionOf(call) && this.handlerOf(call) !== undefined;
    const give = (to: ts.Node | undefined, kind: Kind | undefined) => {
      if (!to || !kind || kind === "request" || (kind === "named" && !isHandler)) return false;
      if (isHandler) this.byWrapper.add(to);
      if (!this.kinds.has(to)) this.kinds.set(to, kind);
      return true;
    };
    const fns = call.arguments.length > 0 ? this.runBy(call, file) : [];
    if (fns.length === 0) return;
    if (this.kindOf(call)) for (const fn of fns) this.readers.add(fn);
    call.arguments.forEach((arg, i) => {
      const o = plain(arg);
      for (const { parameters } of fns) {
        const to = parameters[i];
        if (!to || !give(to, this.kindOf(arg)) || !ts.isObjectLiteralExpression(o)) continue;
        // save({ body }), where a rest in the pattern has what it does not name
        const { name } = to;
        const isKnown = !ts.isObjectBindingPattern(name) || !name.elements.some((e) => e.dotDotDotToken);
        for (const p of o.properties) {
          if (isKnown || (p.name && givenAs(to, nameOf(p.name)))) this.handed.add(p);
        }
      }
    });
  }

  protected override look(n: ts.Node, file: Parsed) {
    const value = valueIn(n);
    const to = n.parent?.parent;
    if (this.handed.has(n) || (value && (this.isHandler(to) || onlyLooks(to) || this.isSeen(to, file))))
      return;
    // const input = { body: req.body }: its name leads to all that is done with it
    const isPut = value || ts.isSpreadAssignment(n);
    if (
      isPut &&
      ts.isVariableDeclaration(holderOf(n.parent)) &&
      typeof this.kindOfWhole(holderOf(n.parent)) === "object"
    )
      return;
    if (ts.isPropertyAccessExpression(n) && n.name.text === "length" && this.isBody(n.expression))
      return this.hide(n);
    super.look(n, file);
    if (ts.isNewExpression(n) && n.expression.getText() === "URLSearchParams") {
      const [first] = n.arguments ?? [];
      if (first && this.kindOf(first) === "text") this.form ??= n;
    }
    if (ts.isElementAccessExpression(n) && this.isQuery(n.expression)) {
      const key = n.argumentExpression;
      if (ts.isStringLiteralLike(key)) this.take(key.text, "query", n);
      else this.hide(n, "query");
    }
    this.takeOut(n);
    // const { body: { orderId } } = req
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.name)) {
      const from = asPart(this.kindOfPart(n));
      if (from) this.takeApart(n.name, from);
    }
    const whole = ts.isForOfStatement(n) || ts.isSpreadAssignment(n) ? [n.expression] : [value];
    for (const x of ts.isArrayLiteralExpression(n) ? n.elements : whole) {
      const kind = x && this.kindOf(x);
      // { ...input, user }: what is done with this one is done with `input`
      const from = typeof kind === "object" && ts.isSpreadAssignment(n) ? undefined : this.lostIn(kind);
      if (from) this.hide(n, from);
    }
  }
  /** `handler(new Request(request.url, { body: text }))`: what is done with that copy is looked at there. */
  private isSeen(n: ts.Node, file: Parsed): boolean {
    const call = isCopy(n) ? holderOf(n) : undefined;
    return call !== undefined && ts.isCallExpression(call) && this.runBy(call, file).length > 0;
  }
  /** The names that are taken from an object of the code's own, which has them from the request. */
  private takeOut(n: ts.Node) {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n)) && ts.isObjectBindingPattern(n.name)) {
      const of = this.kindOfWhole(n);
      if (typeof of !== "object") return;
      for (const e of n.name.elements) {
        const from = e.dotDotDotToken ? this.lostIn(of) : this.spreadIn(of, takenFrom(e));
        if (from === "unsure") this.hide(e, this.lostIn(of));
        else if (from) this.takeOne(e, from);
      }
      return;
    }
    const isName = ts.isPropertyAccessExpression(n);
    const of = isName || ts.isElementAccessExpression(n) ? this.kindOf(n.expression) : undefined;
    if (typeof of !== "object" || !(isName || ts.isElementAccessExpression(n)) || isCall(n)) return;
    const key = isName ? n.name : n.argumentExpression;
    const name = isName || ts.isStringLiteralLike(key) ? (key as ts.Identifier).text : undefined;
    const from = name === undefined ? "unsure" : this.spreadIn(of, name);
    if (from === "unsure") this.hide(n, this.lostIn(of));
    else if (from && name !== undefined) this.take(name, from, n);
  }
  protected override lookInCall(n: ts.CallExpression, file: Parsed) {
    const name = calledName(n);
    const [first] = n.arguments;
    const of = ts.isPropertyAccessExpression(n.expression) && this.kindOf(n.expression.expression);
    if (of === "request") {
      if (/^(formData|blob|arrayBuffer|bytes)$/.test(name)) this.form ??= n;
      if (name === "json") this.isJson = true;
    }
    if (PARSES.test(name) && n.arguments.some((a) => this.kindOf(a) === "text")) this.isJson = true;
    if ((of === "search" || of === "query") && /^(get|getAll|has)$/.test(name)) {
      if (first && ts.isStringLiteralLike(first)) this.take(first.text, "query", n);
      else this.hide(n, "query");
      return;
    }
    const check = this.checkIn(n);
    if (check) this.checks.push(check);
    if (this.kindOf(n) || this.isHandler(n) || onlyLooks(n)) return;
    // body.map(...), or handed on whole to something that we cannot see into
    const args = this.runBy(n, file).length > 0 ? [] : n.arguments.map((a) => this.kindOf(a));
    for (const kind of [typeof of === "string" ? of : undefined, ...args]) {
      const from = this.lostIn(kind);
      if (from) this.hide(n, from);
    }
  }
  /** Where the names would be that we miss, when this is handed on whole. */
  private lostIn(kind: Kind | undefined): From | undefined {
    return this.eitherOf(this.allIn(kind));
  }
  private allIn(kind: Kind | undefined): From[] {
    if (typeof kind === "object") return kind.properties.flatMap((p) => this.allIn(this.kindOfProperty(p)));
    const from = kind === "text" ? "body" : kind === "search" ? "query" : asPart(kind);
    return from ? [from] : [];
  }
  /** In `{ ...req.query, ...req.body }` a name may come from both, so it does from where we send it. */
  private eitherOf(all: readonly From[]): From | undefined {
    return all.includes(this.usual) ? this.usual : all[0];
  }
  protected override add(name: string, from: From, at: ts.Node | Named, use: Use) {
    if (from === "body" || !this.asks.inQuery.includes(name)) super.add(name, from, at, use);
  }
  protected override hide(at: ts.Node, from: From = "body") {
    if (ts.findAncestor(at, (n) => this.readers.has(n)) || this.lost.has(from)) return;
    this.lost.set(from, at);
  }

  protected override finish() {
    for (const from of ["body", "query"] as const) {
      const all = this.checks.filter((c) => c.from === from && c.whole.length > 0);
      const isNeeded = (name: string) =>
        all.every((c) => c.isSure && c.names.some((i) => i.name === name && i.need === "needed"));
      for (const { names, byHand } of all) {
        for (const i of names) {
          if (!byHand.has(i.name)) this.add(i.name, from, i, isNeeded(i.name) ? "needed" : "optional");
        }
      }
    }
    for (const { names, byHand, isSure } of this.checks) {
      for (const i of names) {
        const value = byHand.get(i.name);
        const input = value && this.inputIn(value);
        if (input) this.add(input.name, input.from, i, isSure ? i.need : "optional");
      }
    }
  }
  protected override notSeen(): ts.Node | undefined {
    const isOpen = (from: From) => !this.checks.some((c) => c.whole.includes(from));
    // Without a body in the request, nothing in it can be missed.
    const body = sendsInAddress(this.method) ? undefined : this.lost.get("body");
    return (body && isOpen("body") && body) || (isOpen("query") ? this.lost.get("query") : undefined);
  }
  protected override told() {
    const form = this.form && !this.isJson ? [{ ...where(this.form), message: TAKES_FORM }] : [];
    return [...this.said, ...form];
  }
}

const NOTHING: Data["byHand"] = new Map();
/** Data with its names in it, as an object. */
const asPart = (kind: Kind | undefined) => (kind === "body" || kind === "query" ? kind : undefined);
const isNothing = (n: ts.Expression) => /^(null|undefined|false)$/.test(n.getText());
/** The objects that something is, when it is certainly one of them: `user && { user }`. */
function madeOf(raw: ts.Expression, follow: Asks["valueOf"]): ts.ObjectLiteralExpression[] | undefined {
  const n = plain(raw);
  if (ts.isConditionalExpression(n)) {
    const both = [madeOf(n.whenTrue, follow), madeOf(n.whenFalse, follow)];
    return both[0] && both[1] && both.flatMap((o) => o ?? []);
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    return madeOf(n.right, follow);
  const v = follow(n);
  return v && ts.isObjectLiteralExpression(v) ? [v] : undefined;
}
/** The `validate(newOrder)` of `validate(newOrder)(handler)`. */
const firstOf = (n: ts.CallExpression): ts.CallExpression => {
  const on = plain(n.expression);
  return ts.isCallExpression(on) ? firstOf(on) : n;
};
/** `new Request(request.url, { body: text })` */
const isCopy = (n: ts.Node) => ts.isNewExpression(n) && /^(Next)?Request$/.test(n.expression.getText());
const onlyLooks = (n: ts.Node) => ts.isCallExpression(n) && ONLY_LOOKS.test(n.expression.getText());
/** The `x` of `{ a: x }` and of `{ x }`. */
const valueIn = (p: ts.Node): ts.Expression | undefined =>
  ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;

/** Whether what a call gives only says how it went, with the data in it: `{ success, data }`. */
function tellsHow(n: ts.CallExpression): boolean {
  const d = holderOf(n);
  if (!ts.isVariableDeclaration(d)) return false;
  if (ts.isObjectBindingPattern(d.name)) return d.name.elements.some((e) => SAYS_HOW.test(takenFrom(e)));
  const asked = new RegExp(`\\b${d.name.getText()}\\.(success|ok|errors?|issues)\\b`);
  return asked.test((functionAround(d) ?? d.getSourceFile()).getText());
}
/** Whether wrong data ends the call. `safeParse` by itself does not do that: the code has to look at what it says. */
function isRefused(n: ts.CallExpression): boolean {
  if (!/^(safe|spa$)/.test(calledName(n))) return true;
  const d = holderOf(n);
  const names = ts.isVariableDeclaration(d) ? boundNames(d.name) : [];
  const isAbout = (x: ts.Node): boolean | undefined =>
    (ts.isIdentifier(x) && names.includes(x.text)) || ts.forEachChild(x, isAbout);
  const visit = (x: ts.Node): boolean | undefined =>
    (ts.isIfStatement(x) && saysNo(x.thenStatement) && isAbout(x.expression)) || ts.forEachChild(x, visit);
  return visit(functionAround(d) ?? d.getSourceFile()) ?? false;
}
