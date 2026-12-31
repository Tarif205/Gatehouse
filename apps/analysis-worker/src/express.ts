/**
 * Finds the routes of an Express app, also when they are split over many routers and files.
 *
 * An address is put together from the place a router is used (`app.use("/orders", orders)`) and the
 * place a route is written (`orders.get("/open", ...)`), so both are looked up, by parsing. Nothing
 * is imported or run.
 *
 * What cannot be followed is never guessed and never dropped in silence: it becomes a note for the
 * developer. A wrong address would make a tool that calls something else.
 *
 * Each route also carries what runs before it, on the way from the app to the route. That is where
 * a sign-in check usually is. When it is not certain that something runs before a route, it counts
 * as if it does: showing the AI too much is better than hiding a check.
 *
 * A loop over a list that is written out in the code (`[{ path, route }].forEach(...)`) is followed
 * where it uses routers. Known limits: other loops, an address known only while the program runs, and
 * `.all()`, which has no method of its own.
 */
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import type { Parsed } from "./modules.js";
import { pathFromRegex } from "./reader.js";
import {
  type AppRoute,
  calledMember,
  functionAround,
  givenAs,
  IS_CODE,
  isFunction,
  isGiven,
  lineOf,
  plain,
  type RouteNote,
  returned,
  type Step,
  Values,
  VERBS,
} from "./values.js";

export type ExpressApp = { routes: AppRoute[]; notes: RouteNote[] };

const CHAINS = new Set([...VERBS, "all", "use", "param"]);
const USES_EXPRESS = /["']express(-promise-router)?["']/;

/** `undefined` for an address that cannot be read. */
type Address = string | undefined;
type Event = {
  kind: "use" | "route" | "param";
  step: Step;
  methods: string[];
  /** "" for all addresses under the router. */
  at: Address[];
  raw: string;
  children: ts.Node[];
  /** `setup(app)`: what that function adds, it adds to this very router. */
  isSame?: true;
  /** The name in `router.param("id", ...)`. */
  param?: string;
};
type Router = {
  file: Parsed;
  node: ts.Node;
  isApp: boolean;
  events: Event[];
  /** The function that makes it, and where that is called. Each call makes another router. */
  maker?: ts.Node;
  made: Set<ts.Node>;
};
/** `/tickets/:id` as `/tickets/{id}`. Undefined for a pattern, which stands for many addresses. */
export function fromExpressPath(raw: string): Address {
  if (raw === "" || raw === "/") return "";
  if (!raw.startsWith("/")) return undefined;
  const out = raw.replace(/:(\w+)(\((?:[^()\\]|\\.)*\))?/g, "\u0000$1\u0001");
  if (/[*?+(){}[\]\\!:|\s]/.test(out)) return undefined;
  return out.replaceAll("\u0000", "{").replaceAll("\u0001", "}").replace(/\/+$/, "");
}

/** Whether something used for `prefix` runs for this address. When that cannot be read, it does. */
function covers(prefix: Address, path: string): boolean {
  if (prefix === undefined) return true;
  const [a, b] = [prefix.split("/"), path.split("/")];
  return (
    a.length <= b.length &&
    a.every((s, i) => s.toLowerCase() === b[i]?.toLowerCase() || /\{/.test(s) || /\{/.test(b[i] ?? ""))
  );
}

class Reader extends Values {
  private readonly routers = new Map<ts.Node, Router>();
  /** Parameters that are given a router, as `app` is in `register(app)`. */
  private readonly given = new Set<ts.Node>();

  read(): ExpressApp {
    // A function that is given the app may give it to another, so go round until nothing is new.
    const calls: { file: Parsed; call: ts.CallExpression }[] = [];
    const made: { file: Parsed; call: ts.NewExpression }[] = []; // new Routes(app)
    for (const file of this.files) {
      const visit = (n: ts.Node) => {
        n.forEachChild(visit); // the inner part of a chain comes first, as it runs first
        if (ts.isCallExpression(n)) calls.push({ file, call: n });
        if (ts.isNewExpression(n)) made.push({ file, call: n });
      };
      visit(file.sf);
    }
    // A router made in a loop is another one each time. Read as one, their addresses would mix.
    const isOneEach = (file: Parsed) => (body: ts.Node) => this.makesRouter(body, file);
    for (let before = -1; before !== this.given.size; ) {
      before = this.given.size;
      for (const c of [...calls, ...made]) {
        this.eachRound(c.file, c.call, () => this.handOver(c.file, c.call), isOneEach(c.file));
      }
    }
    for (const c of calls) {
      // Routes made in a loop share one line, which is how a route is found again: only `use`.
      if (calledMember(c.call)?.text === "use") {
        this.eachRound(c.file, c.call, () => this.event(c.file, c.call), isOneEach(c.file));
      } else this.event(c.file, c.call);
    }

    const found: AppRoute[] = [];
    const reached = new Set<ts.Node>();
    for (const r of [...this.routers.values()]) {
      const isUsed = [...this.routers.values()].some((o) =>
        o.events.some((e) => e.children.includes(r.node)),
      );
      if (r.isApp && !isUsed) this.walk(r, "", [], found, reached);
    }
    for (const r of this.routers.values()) {
      const first = r.events.find((e) => e.kind === "route");
      if (first && !reached.has(r.node)) {
        this.note(
          first.step.file,
          first.step.call,
          "We could not see where this router is used, so the full addresses of its routes are not known.",
        );
      }
    }
    return { routes: found, notes: this.notes };
  }

  private makesRouter(n: ts.Node, file: Parsed): boolean {
    if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && this.fromExpress(n.expression, file))
      return true;
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const from = plain(n.initializer);
      if ((ts.isCallExpression(from) || ts.isNewExpression(from)) && this.router(from, file)) return true;
    }
    return ts.forEachChild(n, (c) => this.makesRouter(c, file) || undefined) ?? false;
  }

  /** Whether this is Express itself, or its `Router`. */
  private fromExpress(raw: ts.Expression, file: Parsed): "express" | "Router" | undefined {
    const o = this.origin(raw, file);
    if (o?.from === "express-promise-router") return "Router";
    if (o?.from !== "express") return undefined;
    if (o.name === undefined || o.name === "default") return "express";
    return o.name === "Router" ? "Router" : undefined;
  }

  private router(raw: ts.Expression, file: Parsed): Router | undefined {
    const v = this.value(raw, file);
    if (!v) return undefined;
    const known = this.routers.get(v.node);
    if (known) return known;
    const add = (isApp: boolean) => {
      const r: Router = { file: v.file, node: v.node, isApp, events: [], made: new Set() };
      this.routers.set(v.node, r);
      return r;
    };
    if (isGiven(v.node)) {
      const type = (ts.isParameter(v.node) && v.node.type?.getText(v.file.sf)) || "";
      const isTyped =
        /^(\w+\.)?(Express|Application|I?Router)$/.test(type) && USES_EXPRESS.test(v.file.sf.text);
      return this.given.has(v.node) || isTyped ? add(false) : undefined;
    }
    if (!ts.isCallExpression(v.node) && !ts.isNewExpression(v.node)) return undefined;
    const made = this.fromExpress(v.node.expression, v.file);
    if (made) return add(made === "express");
    if (!ts.isCallExpression(v.node)) return undefined;
    const call = v.node;
    return this.once(call, () => {
      // Router().get(...).get(...) is still that router.
      const name = calledMember(call)?.text;
      if (name && CHAINS.has(name) && ts.isPropertyAccessExpression(call.expression)) {
        const r = this.router(call.expression.expression, v.file);
        if (r) return r;
      }
      const fn = this.value(call.expression, v.file);
      if (!fn || !isFunction(fn.node)) return undefined;
      for (const e of returned(fn.node)) {
        const r = this.router(e, fn.file);
        if (!r) continue;
        r.maker = fn.node;
        r.made.add(call);
        return r;
      }
      return undefined;
    });
  }

  // --- what is done with a router ------------------------------------------------------------

  /** `register(app)`: inside, the parameter stands for this router, from this line on. */
  private handOver(file: Parsed, call: ts.CallExpression | ts.NewExpression) {
    if (!call.arguments?.length || (ts.isCallExpression(call) && this.receiver(file, call))) return;
    const given = [...call.arguments].flatMap((arg, i) => {
      if (!ts.isObjectLiteralExpression(arg)) return [{ arg: arg as ts.Expression, i, key: undefined }];
      return arg.properties.flatMap((p) => {
        const key = p.name?.getText(file.sf);
        if (ts.isShorthandPropertyAssignment(p)) return [{ arg: p.name as ts.Expression, i, key }];
        return ts.isPropertyAssignment(p) ? [{ arg: p.initializer, i, key }] : [];
      });
    });
    given.forEach(({ arg, i, key }) => {
      if (ts.isStringLiteralLike(arg) || isFunction(arg)) return;
      const r = this.router(arg, file);
      if (!r) return;
      const fn = this.value(call.expression, file);
      const run =
        fn && ts.isClassLike(fn.node) ? fn.node.members.find(ts.isConstructorDeclaration) : fn?.node;
      const whole = run && isFunction(run) ? run.parameters[i] : undefined;
      const p = whole && key !== undefined ? givenAs(whole, key) : whole;
      if (!p) {
        if (this.isOwn(call.expression, file)) {
          this.note(file, call, "We could not follow this call. If it adds routes, they are missing.");
        }
        return;
      }
      if (this.given.has(p) && r.events.some((e) => e.step.call === call && e.children.includes(p))) return;
      this.given.add(p);
      r.events.push({
        kind: "use",
        step: { file, call, args: [] },
        methods: [],
        at: [""],
        raw: "",
        children: [p],
        isSame: true,
      });
    });
  }

  /** The router a call is made on, if it is one. */
  private receiver(file: Parsed, call: ts.CallExpression): Router | undefined {
    const e = call.expression;
    if (ts.isElementAccessExpression(e)) return this.router(e.expression, file);
    if (!ts.isPropertyAccessExpression(e)) return undefined;
    const name = e.name.text;
    // map.get(key) has one argument, and so has app.get("setting").
    if (name === "route" || (CHAINS.has(name) && call.arguments.length > (VERBS.has(name) ? 1 : 0))) {
      return this.router(e.expression, file);
    }
    return undefined;
  }

  private event(file: Parsed, call: ts.CallExpression) {
    const chain = routeCall(call);
    const r = chain ? this.receiver(file, chain) : this.receiver(file, call);
    if (!r) return;
    const name = calledMember(call)?.text;
    if (!name) {
      this.note(
        file,
        call,
        "The method of this route is worked out while the program runs, so it is missing.",
      );
      return;
    }
    if (name === "route") return; // its .get() and .post() come by themselves
    const args = [...call.arguments];
    const step = { file, call, args };
    const from = chain ? chain.arguments[0] : args[0];
    const raw = from?.getText(file.sf) ?? "";
    if (name === "param") {
      const param = from && this.text(from, file);
      r.events.push({
        kind: "param",
        step: { ...step, args: args.slice(1) },
        methods: [],
        at: [""],
        raw,
        children: [],
        param,
      });
      return;
    }
    if (name === "use") {
      this.use(file, call, r, args);
      return;
    }
    if (!from) return;
    const at = this.addresses(from, file);
    if (!chain) step.args = args.slice(1);
    if (VERBS.has(name)) {
      r.events.push({ kind: "route", step, methods: [name.toUpperCase()], at, raw, children: [] });
      if (at.includes(undefined)) this.note(file, call, UNREADABLE);
      return;
    }
    // .all() has no method to call it by. It is how a check is put in front of an address.
    r.events.push({ kind: "use", step, methods: ["ALL"], at, raw, children: [] });
  }

  private use(file: Parsed, call: ts.CallExpression, r: Router, args: ts.Expression[]) {
    const flat = args.flatMap((a) => (ts.isArrayLiteralExpression(a) ? [...a.elements] : [a]));
    const [first] = args;
    const hasAddress = first !== undefined && args.length > 1 && this.isAddress(first, file);
    const at = hasAddress ? this.addresses(first, file) : [""];
    const rest = hasAddress
      ? args.slice(1).flatMap((a) => (ts.isArrayLiteralExpression(a) ? [...a.elements] : [a]))
      : flat;
    const children: ts.Node[] = [];
    const handlers: ts.Expression[] = [];
    for (const a of rest) {
      const child = ts.isSpreadElement(a) ? undefined : this.router(a, file);
      if (child) {
        children.push(child.node);
        continue;
      }
      handlers.push(a);
      const v = ts.isSpreadElement(a) ? undefined : this.value(a, file);
      const isHidden = !v ? ts.isSpreadElement(a) || this.isOwn(a, file) : isGiven(v.node);
      if (isHidden && (hasAddress || /rout/i.test(a.getText(file.sf)))) {
        this.note(file, call, "We could not follow what is used here. If it has routes, they are missing.");
      }
    }
    if (children.length > 0 && at.includes(undefined)) this.note(file, call, UNREADABLE);
    r.events.push({
      kind: "use",
      step: { file, call, args: handlers },
      methods: [],
      at,
      raw: hasAddress ? first.getText(file.sf) : "",
      children,
    });
  }

  // --- addresses -----------------------------------------------------------------------------

  private addresses(raw: ts.Expression, file: Parsed): Address[] {
    const n = plain(raw);
    if (ts.isArrayLiteralExpression(n)) return n.elements.flatMap((e) => this.addresses(e, file));
    if (ts.isRegularExpressionLiteral(n)) {
      return [pathFromRegex(n.text.replace(/^\/|\/[a-z]*$/g, ""))];
    }
    const text = this.text(n, file);
    return [text === undefined ? undefined : fromExpressPath(text)];
  }
  /** Whether the first argument of `use` is an address, and not something to run. */
  private isAddress(raw: ts.Expression, file: Parsed): boolean {
    const n = plain(raw);
    if (ts.isArrayLiteralExpression(n)) return n.elements.some((e) => this.isAddress(e, file));
    if (ts.isRegularExpressionLiteral(n) || ts.isTemplateExpression(n) || ts.isBinaryExpression(n))
      return true;
    if (this.text(n, file) !== undefined) return true;
    if (!ts.isIdentifier(n) && !ts.isPropertyAccessExpression(n)) return false;
    const v = this.value(n, file);
    if (v && (ts.isBinaryExpression(v.node) || ts.isTemplateExpression(v.node))) return true;
    return !v && /(path|prefix|base|url|version|mount)$/i.test(n.getText(file.sf));
  }

  // --- putting it together -------------------------------------------------------------------

  /** Goes down from an app through every router it uses. `above` is the way that was taken. */
  private walk(
    r: Router,
    prefix: string,
    above: { router: Router; event: Event; prefix: string }[],
    found: AppRoute[],
    reached: Set<ts.Node>,
  ) {
    reached.add(r.node);
    if (above.some((a) => a.router === r)) return; // a router that uses itself
    if (isMixed(r)) {
      this.note(r.file, r.node, MIXED);
      return this.reachAll(r, reached, true);
    }
    for (const event of r.events) {
      const way = [...above, { router: r, event, prefix }];
      for (const at of event.at) {
        for (const c of event.children) {
          const child = this.routers.get(c);
          // Its address is not known, and a note says so. It is not "never used".
          if (child && at === undefined) this.reachAll(child, reached);
          else if (child) this.walk(child, prefix + at, way, found, reached);
        }
        if (at === undefined || event.kind !== "route") continue;
        this.add(prefix + at || "/", event, way, found);
      }
      const isPlainAll = event.methods.includes("ALL") && event.at.some((a) => a);
      const hasOwn = r.events.some((e) => e.kind === "route" && e.at.some((a) => event.at.includes(a)));
      if (isPlainAll && !hasOwn && !r.events.some((e) => e !== event && e.children.length > 0)) {
        this.note(
          event.step.file,
          event.step.call,
          "This answers every method, so it is not listed as a route.",
        );
      }
    }
  }
  private reachAll(r: Router, reached: Set<ts.Node>, again = false) {
    if (reached.has(r.node) && !again) return;
    reached.add(r.node);
    for (const c of r.events.flatMap((e) => e.children)) {
      const child = this.routers.get(c);
      if (child) this.reachAll(child, reached);
    }
  }

  /** Something used, and for `setup(app)` also all that this function uses. */
  private within(e: Event, seen = new Set<Event>()): Event[] {
    if (!e.isSame || seen.has(e)) return [e];
    seen.add(e);
    return e.children.flatMap((c) => this.routers.get(c)?.events ?? []).flatMap((x) => this.within(x, seen));
  }

  private add(
    path: string,
    event: Event,
    way: { router: Router; event: Event; prefix: string }[],
    found: AppRoute[],
  ) {
    const before: Step[] = [];
    // Nearest first: if something has to be left out for its size, it is what is furthest away.
    for (const level of [...way].reverse()) {
      if (level.event !== event) before.push(level.event.step); // it holds a part of the address
      const own = level.router.events
        .filter((e) => e !== level.event && runsBefore(e, level.event))
        .flatMap((e) => this.within(e));
      for (const e of own.reverse()) {
        if (e.kind === "route" || e.step.args.length === 0) continue;
        if (e.kind === "param" && e.param !== undefined && !path.includes(`{${e.param}}`)) continue;
        if (e.at.some((a) => covers(a === undefined ? undefined : level.prefix + a, path)))
          before.push(e.step);
      }
    }
    for (const method of event.methods) {
      // The same address twice: the first may pass the request on to the second.
      const same = found.find((f) => f.method === method && f.path === path);
      if (same) {
        if (!same.route.includes(event.step)) same.route.push(event.step);
        for (const b of before) if (!same.before.includes(b)) same.before.push(b);
        continue;
      }
      const { file, call } = event.step;
      const line = lineOf(file, calledMember(call) ?? call);
      found.push({ method, path, rawPath: event.raw, file: file.path, line, route: [event.step], before });
    }
  }
}

/** Several routers from one function, and more is added to them outside it: which gets what is not known. */
function isMixed({ isApp, maker, made, events }: Router): boolean {
  const isInside = (n: ts.Node) => ts.findAncestor(n, (a) => a === maker) !== undefined;
  return !isApp && made.size > 1 && events.some((e) => !isInside(e.step.call));
}
const MIXED = "Several routers are made here and we could not tell them apart, so their routes are missing.";
const UNREADABLE =
  "This address is a pattern, or is worked out while the program runs, so the routes here are missing.";

/** In another function or file it is not known which runs first, so then it counts. */
function runsBefore(e: Event, than: Event): boolean {
  const [a, b] = [e.step, than.step];
  if (a.file !== b.file || functionAround(a.call) !== functionAround(b.call)) return true;
  return (calledMember(a.call) ?? a.call).pos < (calledMember(b.call) ?? b.call).pos;
}

/** The `router.route("/x")` at the start of `router.route("/x").get(a).post(b)`. */
export function routeCall(call: ts.CallExpression): ts.CallExpression | undefined {
  let n: ts.Expression = call;
  while (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
    if (n !== call && n.expression.name.text === "route") return n;
    if (!CHAINS.has(n.expression.name.text)) return undefined;
    n = plain(n.expression.expression);
  }
  return undefined;
}

const read = new WeakMap<readonly EvidenceFile[], ExpressApp>();
export function expressApp(files: readonly EvidenceFile[]): ExpressApp {
  let app = read.get(files);
  if (!app) {
    const isExpress = files.some((f) => IS_CODE.test(f.path) && f.text && USES_EXPRESS.test(f.text));
    app = isExpress ? new Reader(files).read() : { routes: [], notes: [] };
    read.set(files, app);
  }
  return app;
}
