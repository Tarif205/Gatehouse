/**
 * Finds the routes of a NestJS app, by parsing. Nothing is imported or run.
 *
 * Nest adds nothing to an app by calling it. A class says what it is with decorators, and it only
 * counts when a module names it, that is named by another module, up to the one the app starts with.
 * So the modules are followed from there: a controller that no module names has no routes, and the
 * developer is told.
 *
 * What runs before a route can be on the method, on its class or on a class that this extends, in a
 * module (`APP_GUARD`, middleware), or on the app itself. All of it is shown to the AI.
 *
 * As for the other frameworks, what cannot be followed is never guessed and never dropped in silence: it
 * becomes a note for the developer, and what may hold a check says so at every route.
 *
 * What it looks up in the whole app is in `nest-links.ts`, and what a route asks for in `nest-inputs.ts`.
 *
 * Known limits: a version that is not in the address, a controller for one host name, GraphQL, `@All()`,
 * `@Sse()`, and decorators of other packages that make routes by themselves. Each of them is reported.
 * Routes that are added to the server under Nest (`app.getHttpAdapter()`) are not seen.
 */
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { fromExpressPath } from "./express.js";
import type { Found, Parsed } from "./modules.js";
import { asPattern, isListed, type Listed, mayRunFor, nestAddress, type Version } from "./nest-address.js";
import { type Given, NestInputs } from "./nest-inputs.js";
import { type Class, type Decorator, eitherOf, extendedBy } from "./nest-parts.js";
import type { Schema } from "./shapes.js";
import {
  type AppRoute,
  calledMember,
  type Handed,
  IS_CODE,
  isFunction,
  type Links,
  lineOf,
  MAY_CHECK,
  type Missing,
  plain,
  type RouteNote,
  returned,
  type Step,
} from "./values.js";

/** `given`: which parameters of the method get the body and the query, for our own check of the inputs. */
export type NestRoute = AppRoute & { schema?: Schema; missing: Missing[]; given: Given[] };
export type NestApp = { routes: NestRoute[]; notes: RouteNote[]; links: Links; handed: Handed };

const USES_NEST = /["']@nestjs\/core["']/;
const VERB: Record<string, string> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
};
/** What is called on the app that decides about its routes or what runs before them. */
const SETTINGS =
  /^(setGlobalPrefix|enableVersioning|useGlobal(Guards|Interceptors|Pipes)|use|register|listen(Async)?|init)$/;
/** What a module gives to every route of the app. */
const FOR_ALL = /^APP_(GUARD|INTERCEPTOR|PIPE)$/;
/** Whether something from a package may be a check, so the AI is shown that it is there. Its name says so. */
const MAY_BE_CHECK =
  /auth|guard|jwt|session|csrf|passport|keycloak|casl|acl|rbac|permission|oidc|saml|firebase|supabase|clerk|cerbos/i;
/** Words in the code of what runs before a route that is about who is asking. One without them comes last. */
const ABOUT_PERSON =
  /(?<!o)auth(?!or\b)|user|customer|member|account|session|cookie|token|jwt|forbid|\b40[13]\b|permission|role|tenant|api-?key|login|sign-?in|guard|verif|access/i;
/** Decorators of other packages that add routes, or put a route somewhere we cannot see. */
const MAKES_ROUTES = /crud|route|endpoint|contract|implement|handler|^api$/i;

/** `undefined`: it could not be read. */
type Maybe<T> = T | undefined;
type Setting = {
  start?: { text: Maybe<string>; leftOut: Maybe<Listed>[]; file: Parsed; at: ts.Node };
  versions?: {
    isInAddress: boolean;
    sign: Maybe<string>;
    usual: Maybe<Version>[];
    file: Parsed;
    at: ts.Node;
  };
};
type Middleware = { step: Step; to: ts.Expression[]; not: ts.Expression[]; file: Parsed };
type App = Setting & {
  file: Parsed;
  call: ts.CallExpression;
  isServed: boolean;
  isReady: boolean;
  /** `app.useGlobalGuards(...)`, and `app.use(...)` with the address it is for, if any. */
  before: { step: Step; at?: string }[];
  modules: Set<ts.Node>;
  /** In the order in which Nest adds them, with the modules that name each. */
  controllers: Map<ts.Node, { c: Class; modules: Set<ts.Node> }>;
  /** Where the `RouterModule` puts a module. */
  places: Map<ts.Node, Maybe<string>>;
  forAll: Step[];
  /** The `APP_GUARD`s among them, and those that were found elsewhere are of another app. */
  guards: Set<ts.Node>;
  /** For every route, and which of them look at the data is asked later. */
  pipes: Pick<Decorator, "file" | "args">[];
  middleware: Middleware[];
  packages: Step[];
  missing: Missing[];
  /** A list of providers that could not be followed. */
  unread?: { file: Parsed; at: ts.Expression };
};
type Handler = {
  verb: string;
  paths: Maybe<string>[];
  raw: string;
  versions?: Maybe<Version>[];
  file: Parsed;
  at: ts.Node;
  method: ts.MethodDeclaration;
  /** `@UsePipes(...)` on the method. */
  pipes: Decorator[];
};
/** What a route has from the class it is in. */
type Around = { head: Step; others: ts.Node[]; pipes: Decorator[] };

class Reader extends NestInputs {
  private readonly apps = new Map<ts.Node, App>();
  /** Parameters that are given an app, as `app` is in `configure(app)`. */
  private readonly given = new Map<ts.Node, Set<App>>();
  private readonly found: NestRoute[] = [];
  private readonly reached = new Set<ts.Node>();

  read(): NestApp {
    const calls: { file: Parsed; call: ts.CallExpression | ts.NewExpression }[] = [];
    for (const file of this.files) {
      const visit = (n: ts.Node) => {
        n.forEachChild(visit);
        if (ts.isCallExpression(n) || ts.isNewExpression(n)) calls.push({ file, call: n });
      };
      visit(file.sf);
    }
    for (const { file, call } of calls) if (ts.isCallExpression(call)) this.start(file, call);
    if (this.apps.size > 0) {
      for (let before = -1; before !== this.given.size; ) {
        before = this.given.size;
        for (const { file, call } of calls) this.handOver(file, call);
      }
      for (const { file, call } of calls) if (ts.isCallExpression(call)) this.setting(file, call);
    }

    const all = [...this.apps.values()];
    // An app that is made to look something up in it, and then thrown away, answers nobody.
    const served = [all.filter((a) => a.isServed), all.filter((a) => a.isReady), all].find(
      (l) => l.length > 0,
    );
    for (const app of served ?? []) {
      const [root] = app.call.arguments;
      if (root) this.open(root, app.file, app);
      const guards = this.provided().filter((p) => this.nest(p.token.raw, p.token.file) === "APP_GUARD");
      if (app.unread && guards.some((g) => !app.guards.has(g.node))) {
        app.missing.push(this.maybe(app.unread.at, app.unread.file));
      }
      for (const { c, modules } of app.controllers.values()) this.controller(app, c, modules);
    }
    this.unused(served ?? []);
    const links: Links = (file, code) => this.linksOf(file, code);
    return { routes: this.found, notes: this.notes, links, handed: this.handed };
  }

  // --- the app itself -----------------------------------------------------------------------

  /** `await NestFactory.create(AppModule)` */
  private start(file: Parsed, call: ts.CallExpression) {
    const e = call.expression;
    if (calledMember(call)?.text !== "create" || !ts.isPropertyAccessExpression(e)) return;
    if (this.nest(e.expression, file) !== "NestFactory") return;
    this.apps.set(call, {
      file,
      call,
      isServed: false,
      isReady: false,
      before: [],
      modules: new Set(),
      controllers: new Map(),
      places: new Map(),
      forAll: [],
      guards: new Set(),
      pipes: [],
      middleware: [],
      packages: [],
      missing: [],
    });
  }
  private appsOf(raw: ts.Expression, file: Parsed): App[] {
    const v = this.value(raw, file);
    if (!v) return [];
    const known = this.apps.get(v.node);
    if (known) return [known];
    if (!ts.isCallExpression(v.node)) return [...(this.given.get(v.node) ?? [])];
    const { expression } = v.node;
    return (
      this.once(v.node, () => {
        // app.setGlobalPrefix("api").use(...) is still that app.
        if (ts.isPropertyAccessExpression(expression) && SETTINGS.test(expression.name.text)) {
          return this.appsOf(expression.expression, v.file);
        }
        const fn = this.value(expression, v.file); // const app = await createApp()
        return fn && isFunction(fn.node) ? returned(fn.node).flatMap((e) => this.appsOf(e, fn.file)) : [];
      }) ?? []
    );
  }
  /** `configure(app)`: inside, the parameter stands for this app. */
  private handOver(file: Parsed, call: ts.CallExpression | ts.NewExpression) {
    if (!call.arguments?.length) return;
    if (call.expression.kind === ts.SyntaxKind.SuperKeyword) {
      // class SocketAdapter extends IoAdapter: what a package does with the app is not ours to follow
      const around = ts.findAncestor(call, ts.isClassLike);
      const base = around && extendedBy(around);
      if (!base || !this.isOwn(base, file)) return;
    }
    const find = (raw: ts.Expression) => {
      const apps = this.appsOf(raw, file);
      return apps.length > 0 ? apps : undefined;
    };
    for (const { it: apps, as } of this.handedOver(file, call, find)) {
      if (as) this.given.set(as, new Set([...(this.given.get(as) ?? []), ...apps]));
      else if (this.isOwn(call.expression, file)) {
        this.note(
          file,
          call,
          "We could not follow this call. If it changes the addresses, they are wrong here.",
        );
        for (const a of apps) a.missing.push(this.maybe(call.expression, file));
      }
    }
  }
  private maybe(at: ts.Node, file: Parsed): Missing {
    return { name: at.getText(file.sf).slice(0, 60), why: MAY_CHECK, file, at };
  }

  private setting(file: Parsed, call: ts.CallExpression) {
    const e = call.expression;
    if (!ts.isPropertyAccessExpression(e) || !SETTINGS.test(e.name.text)) return;
    const name = e.name.text;
    const [first, second] = call.arguments;
    for (const app of this.appsOf(e.expression, file)) {
      if (name.startsWith("listen")) app.isServed = true;
      else if (name === "init") app.isReady = true;
      else if (name === "setGlobalPrefix") {
        const text = first && isCertain(call, first) ? this.text(first, file) : undefined;
        const without = second && this.member({ file, node: plain(second) }, "exclude");
        app.start = { text, leftOut: without ? this.listed(without) : [], file, at: call };
      } else if (name === "enableVersioning") app.versions = this.versioning(first, file, call);
      else {
        const at = name === "use" && first ? this.text(first, file) : undefined;
        const all = [...call.arguments];
        if (name === "useGlobalPipes") app.pipes.push({ file, args: all });
        const args = name === "useGlobalGuards" ? all : all.filter((a) => this.mayBeCheck(a, file));
        if (args.length === 0) continue;
        const isLast = name === "use" && !args.some((a) => this.isAboutPerson(a, file));
        app.before.push({
          step: { file, call, args, ...(isLast && { isLast }) },
          ...(at !== undefined && { at }),
        });
      }
    }
  }
  private versioning(options: Maybe<ts.Expression>, file: Parsed, at: ts.Node): Setting["versions"] {
    const o = options && this.value(options, file);
    const type = o && this.raw(o, "type");
    const sign = o && this.raw(o, "prefix");
    const usual = o && this.raw(o, "defaultVersion");
    const isOff = sign?.raw.kind === ts.SyntaxKind.FalseKeyword;
    return {
      // Without a word on it, the version is in the address.
      isInAddress: !type || /\.URI$/.test(type.raw.getText()),
      sign: isOff ? "" : sign ? this.text(sign.raw, sign.file) : "v",
      usual: usual ? this.versionsIn(usual.raw, usual.file) : [null],
      file,
      at,
    };
  }
  /** What an object has under a name, as it is written. */
  private raw(o: Found, name: string): Maybe<{ raw: ts.Expression; file: Parsed }> {
    const p = this.parts(o)?.find((x) => x.name === name);
    if (!p) return undefined;
    const raw = ts.isPropertyAssignment(p.node)
      ? p.node.initializer
      : ts.isShorthandPropertyAssignment(p.node)
        ? p.node.name
        : undefined;
    return raw && { raw: plain(raw), file: p.file };
  }
  private versionsIn(raw: ts.Expression, file: Parsed): Maybe<Version>[] {
    const isNeutral = (e: ts.Expression, f: Parsed) => this.nest(e, f) === "VERSION_NEUTRAL";
    if (isNeutral(raw, file)) return [null];
    const v = this.value(raw, file);
    if (!v || !ts.isArrayLiteralExpression(v.node)) return this.texts(raw, file);
    return v.node.elements.map((e) => (isNeutral(e, v.file) ? null : this.text(e, v.file)));
  }
  /** Addresses in a list, each as a text or as `{ path, method }`. */
  private listed({ node, file }: Found): Maybe<Listed>[] {
    const one = (e: ts.Expression, f: Parsed): Maybe<Listed>[] => {
      const v = this.value(e, f);
      if (!v || !ts.isObjectLiteralExpression(v.node))
        return this.texts(e, f).map((t) => (t === undefined ? t : { path: t }));
      const [path, method] = [this.textOf(v, "path"), this.raw(v, "method")];
      const verb = method && /^RequestMethod\.(\w+)$/.exec(method.raw.getText())?.[1];
      if (path === undefined || (method && !verb)) return [undefined];
      return [{ path, ...(verb && verb !== "ALL" && { method: verb }) }];
    };
    if (!ts.isArrayLiteralExpression(node)) return ts.isExpression(node) ? one(node, file) : [undefined];
    return node.elements.flatMap((e) => {
      if (!ts.isSpreadElement(e)) return one(e, file);
      const v = this.value(e.expression, file);
      return v && ts.isArrayLiteralExpression(v.node) ? this.listed(v) : one(e.expression, file);
    });
  }

  // --- modules ------------------------------------------------------------------------------

  /** One module that is imported: a class, `X.forRoot(...)`, or an object that says which. */
  private open(raw: ts.Expression, file: Parsed, app: App) {
    if (this.isOpened(raw, file, app)) return;
    if (!this.isOwn(raw, file)) this.fromPackage(raw, file, app);
    else {
      this.note(file, raw, "We could not follow what is imported here. If it has routes, they are missing.");
      app.missing.push(this.maybe(raw, file));
    }
  }
  /** False when it could not be followed. */
  private isOpened(raw: ts.Expression, file: Parsed, app: App): boolean {
    const v = this.value(raw, file);
    if (!v) return false;
    const c = this.classOf(raw, file);
    const either = ts.isExpression(v.node) && eitherOf(v.node); // isMongo ? OrdersMongo : OrdersSql
    if (c) this.module(c, app);
    else if (ts.isObjectLiteralExpression(v.node)) this.contents(v, app);
    else if (either) for (const e of either) this.open(e, v.file, app);
    else return ts.isCallExpression(v.node) && this.isMade(v.node, v.file, app);
    return true;
  }
  private isMade(call: ts.CallExpression, file: Parsed, app: App): boolean {
    const { expression: callee } = call;
    const [first] = call.arguments;
    const on = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
    const known = on && this.nest(on, file);
    if (first && known === "RouterModule") {
      this.place(first, file, app, "");
      return true;
    }
    if (first && known === "ConditionalModule") {
      this.open(first, file, app); // registerWhen(OrdersModule, "ORDERS"): it may be there, so it is
      return true;
    }
    const of = on && this.classOf(on, file);
    if (of) this.module(of, app);
    const fn = this.value(callee, file);
    if (!fn || !isFunction(fn.node)) return of !== undefined; // one that Nest makes has only settings
    const made = returned(fn.node);
    this.bound(fn.node, fn.file, [...call.arguments], file, () => {
      for (const e of made) this.open(e, fn.file, app);
    });
    return of !== undefined || made.length > 0;
  }
  /** A package's module is only of interest when it may put a check in front of the routes. */
  private fromPackage(raw: ts.Expression, file: Parsed, app: App) {
    if (this.mayBeCheck(raw, file)) app.packages.push({ file, call: raw, args: [], isAlone: true });
  }
  /** Whether something that runs before a route may be a check: the app's own, or a package that says so. */
  private mayBeCheck(raw: ts.Expression, file: Parsed): boolean {
    let of = plain(raw);
    while (ts.isCallExpression(of) || ts.isNewExpression(of) || ts.isPropertyAccessExpression(of))
      of = plain(of.expression);
    const from = this.origin(of, file)?.from ?? "";
    if (/^@nestjs\//.test(from)) return false; // Nest's own only do what they are told to do elsewhere
    return this.isOwn(raw, file) || isFunction(plain(raw)) || MAY_BE_CHECK.test(`${from} ${of.getText()}`);
  }
  /** Only decides what comes first when not all of it fits. What redirects a browser is hardly a check. */
  private isAboutPerson(raw: ts.Expression, file: Parsed): boolean {
    if (!this.isOwn(raw, file)) return true; // its name says so, or it would not be here
    const c = this.classOf(raw, file)?.node;
    const code = c?.members.find((m) => m.name?.getText() === "use") ?? c ?? this.value(raw, file)?.node;
    return ABOUT_PERSON.test((code ?? raw).getText());
  }
  private module(c: Class, app: App) {
    if (app.modules.has(c.node)) return;
    app.modules.add(c.node);
    for (const b of this.withBases(c)) {
      let isModule = false;
      this.eachDecorator(b.node, b.file, (d) => {
        if (d.name !== "Module" || isModule || !d.from?.startsWith("@nestjs/")) return;
        isModule = true;
        const [first] = d.args;
        const o = first && this.value(first, d.file);
        if (o) this.contents(o, app, c);
      });
      this.middlewareIn(b, app);
      if (isModule) break;
    }
  }
  /** What is in `@Module({ ... })`, or in the object that `X.forRoot(...)` gives. */
  private contents(o: Found, app: App, of?: Class) {
    if (!ts.isObjectLiteralExpression(o.node)) return;
    const module = this.raw(o, "module");
    const c = of ?? (module && this.classOf(module.raw, module.file));
    if (!of && c) this.module(c, app);
    const listOf = (name: string) => {
      const l = this.raw(o, name);
      if (l) return this.items(l.raw, l.file);
      // One that `...another` may have, which could not be followed.
      const at = o.node as ts.ObjectLiteralExpression;
      return { list: [], unread: this.has(o, name) || !this.parts(o) ? [{ raw: at, file: o.file }] : [] };
    };
    // Nest adds what a module has itself before what it imports.
    const { list, unread } = listOf("controllers");
    for (const { raw, file } of list) {
      const one = this.classOf(raw, file);
      if (one) {
        const known = app.controllers.get(one.node) ?? { c: one, modules: new Set() };
        app.controllers.set(one.node, known);
        if (c) known.modules.add(c.node);
      } else unread.push({ raw, file });
    }
    for (const { raw, file } of unread) {
      if (this.isOwn(raw, file)) {
        this.note(file, raw, "We could not follow this list of controllers, so routes may be missing.");
      }
    }
    this.providers(listOf("providers"), app);
    const imports = listOf("imports");
    for (const { raw, file } of [...imports.list, ...imports.unread]) this.open(raw, file, app);
  }
  private providers({ list, unread }: ReturnType<Reader["items"]>, app: App) {
    for (const { raw, file } of list) {
      const v = this.value(raw, file);
      const made = v && ts.isCallExpression(v.node) ? this.value(v.node.expression, v.file) : undefined;
      const objects = made && isFunction(made.node) ? returned(made.node) : v ? [v.node] : [];
      if (made && isFunction(made.node)) this.hand(made.node, { file, call: (v as Found).node, args: [] });
      for (const o of objects) {
        const file = made?.file ?? (v as Found).file;
        const of = { file, node: ts.isExpression(o) ? plain(o) : o };
        const token = this.raw(of, "provide");
        const kind = token && this.nest(token.raw, token.file);
        if (!kind || !FOR_ALL.test(kind)) continue;
        const uses = ["useClass", "useExisting", "useFactory", "useValue"].map((n) => this.raw(of, n));
        const args = uses.flatMap((u) => (u ? [u.raw] : []));
        if (kind === "APP_GUARD") app.guards.add(of.node);
        if (kind === "APP_PIPE") app.pipes.push({ file, args });
        if (kind !== "APP_GUARD" && !args.some((x) => this.mayBeCheck(x, file))) continue;
        app.forAll.push({ file, call: of.node, args: [], isAlone: true });
      }
    }
    const [first] = unread;
    if (first && this.isOwn(first.raw, first.file)) app.unread ??= { file: first.file, at: first.raw };
  }
  /** `RouterModule.register([{ path: "admin", module: AdminModule, children: [...] }])` */
  private place(raw: ts.Expression, file: Parsed, app: App, above: string) {
    for (const i of this.items(raw, file).list) {
      const c = this.classOf(i.raw, i.file);
      if (c) {
        app.places.set(c.node, above);
        continue;
      }
      const o = this.value(i.raw, i.file);
      if (!o) continue;
      const [path, module, children] = ["path", "module", "children"].map((n) => this.raw(o, n));
      const own = path ? this.text(path.raw, path.file) : "";
      const whole = own === undefined ? undefined : nestAddress({ ...PLAIN, pieces: [above, own] }).path;
      const of = module && this.classOf(module.raw, module.file);
      if (of) app.places.set(of.node, whole);
      if (children) this.place(children.raw, children.file, app, whole ?? UNKNOWN);
    }
  }
  /** `consumer.apply(CheckLogin).exclude("health").forRoutes("orders")` in a module. */
  private middlewareIn({ node, file }: Class, app: App) {
    const m = node.members.find((x) => ts.isMethodDeclaration(x) && x.name.getText(file.sf) === "configure");
    if (!m) return;
    const before = app.middleware.length;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && calledMember(n)?.text === "forRoutes") {
        const not: ts.Expression[] = [];
        let applied: readonly ts.Expression[] = [];
        for (
          let e: ts.Expression = n;
          ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression);
        ) {
          if (e.expression.name.text === "apply") {
            applied = e.arguments;
            break;
          }
          if (e.expression.name.text === "exclude") not.push(...e.arguments);
          e = e.expression.expression;
        }
        const call = ts.findAncestor(n, ts.isExpressionStatement) ?? n;
        const isPlain = applied.length > 0 && !applied.some((a) => this.mayBeCheck(a, file));
        const isLast = applied.length > 0 && !applied.some((a) => this.isAboutPerson(a, file));
        if (!isPlain)
          app.middleware.push({
            step: { file, call, args: [], isAlone: true, ...(isLast && { isLast }) },
            to: [...n.arguments],
            not,
            file,
          });
      }
      n.forEachChild(visit);
    };
    visit(m);
    if (app.middleware.length > before || /\.forRoutes\(/.test(m.getText(file.sf))) return;
    app.middleware.push({ step: { file, call: m, args: [], isAlone: true }, to: [], not: [], file });
  }

  // --- controllers --------------------------------------------------------------------------

  private controller(app: App, c: Class, modules: Set<ts.Node>) {
    const bases = this.withBases(c);
    for (const b of bases) this.reached.add(b.node);
    const handlers = this.handlersOf(bases);
    const about = this.aboutController(bases);
    if (handlers.length === 0) return;
    if (!about) {
      this.note(
        c.file,
        c.node,
        "We could not find the address of this controller, so its routes are missing.",
      );
      return;
    }
    if (about.isForHost) {
      this.note(
        about.file,
        about.at,
        "This controller answers for one host name only, so its routes are not listed.",
      );
      return;
    }
    const others = handlers.map((h) => h.method);
    const around: Around = {
      head: { file: c.file, call: c.node, args: [], leaveOut: others },
      others,
      pipes: bases.flatMap((b) => this.pipesOn(b.node, b.file)),
    };
    const places =
      modules.size > 0 ? [...modules].map((m) => (app.places.has(m) ? app.places.get(m) : "")) : [""];
    for (const h of handlers) {
      for (const place of places) {
        for (const path of about.paths) {
          for (const own of h.paths)
            this.route(app, c, h, [place, path, own], h.versions ?? about.versions, around);
        }
      }
    }
  }
  private pipesOn(on: ts.Node, file: Parsed): Decorator[] {
    const out: Decorator[] = [];
    this.eachDecorator(on, file, (d) => {
      if (d.name === "UsePipes" && d.from === "@nestjs/common") out.push(d);
    });
    return out;
  }
  /** What `@Controller(...)` says, also on a class that this one extends. */
  private aboutController(bases: Class[]) {
    type About = {
      paths: Maybe<string>[];
      versions?: Maybe<Version>[];
      isForHost: boolean;
      file: Parsed;
      at: ts.Node;
    };
    let about: About | undefined;
    for (const b of bases) {
      const { node, file } = b;
      const look = () =>
        this.eachDecorator(node, file, (d, at) => {
          if (about || d.name !== "Controller" || d.from !== "@nestjs/common") return;
          const [first] = d.args;
          const o = first && this.value(first, d.file);
          if (!o || !ts.isObjectLiteralExpression(o.node)) {
            about = { paths: first ? this.texts(first, d.file) : [""], isForHost: false, file, at };
            return;
          }
          const [path, version] = [this.raw(o, "path"), this.raw(o, "version")];
          about = {
            paths: path ? this.texts(path.raw, path.file) : [this.has(o, "path") ? undefined : ""],
            ...(version && { versions: this.versionsIn(version.raw, version.file) }),
            isForHost: this.has(o, "host"),
            file,
            at,
          };
        });
      this.inside(b, look);
      if (about) break;
    }
    return about;
  }

  /** The routes of a class and of those it extends. A method that is written again takes the other's place. */
  private handlersOf(bases: Class[]): Handler[] {
    const out: Handler[] = [];
    const seen = new Set<string>();
    for (const b of bases) {
      const here = b.node.members.filter(ts.isMethodDeclaration);
      this.inside(b, () => {
        for (const m of here) {
          if (seen.has(m.name.getText(b.file.sf))) continue;
          const h = this.handler(m, b.file);
          if (h) out.push(h);
        }
      });
      for (const m of here) seen.add(m.name.getText(b.file.sf));
    }
    return out;
  }
  private handler(method: ts.MethodDeclaration, file: Parsed): Handler | undefined {
    let h: Handler | undefined;
    let versions: Handler["versions"];
    this.eachDecorator(method, file, (d, at) => {
      if (d.from !== "@nestjs/common") {
        if (d.from && !d.from.startsWith("@nestjs/") && MAKES_ROUTES.test(d.name)) {
          this.note(
            file,
            at,
            "This may make a route in a way that Gatehouse cannot follow. If so, it is missing.",
          );
        }
        return;
      }
      const [first] = d.args;
      if (d.name === "Version") versions = first && this.versionsIn(first, d.file);
      if (h) return;
      const raw = first?.getText(d.file.sf) ?? "";
      const made = { raw, file, at, method, pipes: this.pipesOn(method, file) };
      if (d.name === "All") this.note(file, at, "This answers every method, so it is not listed as a route.");
      if (d.name === "Sse")
        this.note(file, at, "This keeps the connection open, so it is not listed as a route.");
      const verb = VERB[d.name];
      if (verb) h = { ...made, verb, paths: first ? this.texts(first, d.file) : [""] };
      if (d.name === "RequestMapping") h = this.mapped(d, made);
    });
    return h && versions ? { ...h, versions } : h;
  }
  /** `@RequestMapping({ path: "open", method: RequestMethod.GET })` */
  private mapped(
    { args: [first], file }: Decorator,
    made: Omit<Handler, "verb" | "paths">,
  ): Handler | undefined {
    const o = first && this.value(first, file);
    const [path, method] = o ? [this.raw(o, "path"), this.raw(o, "method")] : [];
    const verb = method ? /^RequestMethod\.(\w+)$/.exec(method.raw.getText())?.[1] : "GET";
    if (!verb || !Object.values(VERB).includes(verb)) {
      this.note(
        made.file,
        made.at,
        "This answers a method that Gatehouse cannot call, so it is not listed as a route.",
      );
      return undefined;
    }
    return { ...made, verb, paths: path ? this.texts(path.raw, path.file) : [""] };
  }

  private route(
    app: App,
    c: Class,
    h: Handler,
    pieces: Maybe<string>[],
    versions: Maybe<Version>[] | undefined,
    around: Around,
  ) {
    const { start } = app;
    if (start && (start.text === undefined || start.leftOut.some((l) => !l || !asPattern(l.path)))) {
      return this.note(start.file, start.at, NO_START);
    }
    const which = app.versions ? (versions ?? app.versions.usual) : [null];
    for (const v of which) {
      if (v !== null && app.versions && !app.versions.isInAddress) {
        this.note(app.versions.file, app.versions.at, NOT_IN_ADDRESS);
        continue;
      }
      const sign = app.versions?.sign;
      const isRead = v === null || (v !== undefined && sign !== undefined);
      if (!isRead || pieces.some((p) => p === undefined || p.includes(UNKNOWN))) {
        this.note(h.file, h.at, UNREADABLE);
        continue;
      }
      const { path, short } = nestAddress({
        start: start?.text ?? "",
        leftOut: (start?.leftOut ?? []) as Listed[],
        version: v === null ? null : `${sign}${v}`,
        pieces: pieces as string[],
        method: h.verb,
      });
      const address = fromExpressPath(path);
      if (address === undefined) this.note(h.file, h.at, UNREADABLE);
      else this.add(app, h, address || "/", this.before(app, c, h, [short, path], around.head), around);
    }
  }
  private add(app: App, h: Handler, path: string, before: Step[], { others, pipes }: Around) {
    const same = this.found.find((f) => f.method === h.verb && f.path === path);
    if (same && same.route[0]?.call !== h.method) {
      return this.note(
        h.file,
        h.at,
        `This has the same address as a route in ${same.file}, so only that one is listed.`,
      );
    }
    if (same) {
      // One app that is made twice, or two that share a controller: what runs before it in either.
      for (const b of before) if (!same.before.some((x) => x.call === b.call)) same.before.push(b);
      same.missing.push(...app.missing);
      return;
    }
    this.found.push({
      method: h.verb,
      path,
      rawPath: h.raw,
      file: h.file.path,
      line: lineOf(h.file, h.at),
      route: [{ file: h.file, call: h.method, args: [], leaveOut: others }],
      before,
      missing: [...app.missing],
      ...this.asked(
        h.method,
        h.file,
        [...h.pipes, ...pipes],
        app.pipes.some((p) => this.isChecking(p)),
      ),
    });
  }
  /** Nearest first: if something has to be left out for its size, it is what is furthest away. */
  private before(app: App, c: Class, h: Handler, addresses: string[], head: Step): Step[] {
    const runs = ({ to, not, file }: Middleware) => {
      const listed = (e: ts.Expression) =>
        this.listed({ file, node: ts.isSpreadElement(e) ? e.expression : e });
      const isOut = not.flatMap(listed).some((l) => l && addresses.some((a) => isListed(l, a, h.verb)));
      if (isOut) return false;
      return (
        to.length === 0 ||
        to.some((e) => {
          const of = ts.isSpreadElement(e) ? undefined : this.classOf(e, file);
          if (of) return this.withBases(c).some((b) => b.node === of.node);
          return listed(e).some(
            (l) => !l || ((!l.method || l.method === h.verb) && addresses.some((a) => mayRunFor(l.path, a))),
          );
        })
      );
    };
    const onApp = app.before.filter(({ at }) => at === undefined || addresses.some((a) => mayRunFor(at, a)));
    const isGuard = ({ call }: Step) =>
      /\bAPP_GUARD\b|^[\w.]+\.useGlobalGuards\b|\.use\(/.test(call.getText());
    const all = [...app.forAll, ...onApp.map((b) => b.step)];
    const steps = [
      head,
      ...app.middleware.filter(runs).map((m) => m.step),
      ...all.filter(isGuard),
      ...app.packages,
      ...all.filter((s) => !isGuard(s)).map((s): Step => ({ ...s, isLast: true })),
    ];
    return steps.filter((s, i) => steps.findIndex((x) => x.call === s.call) === i);
  }

  /** Controllers that no app has, so nobody can call them. They may be in use in a way we cannot see. */
  private unused(served: App[]) {
    for (const file of this.files) {
      const visit = (n: ts.Node): boolean | undefined => {
        if (ts.isClassLike(n) && !this.reached.has(n)) {
          const c: Class = { file, node: n };
          if (this.aboutController([c]) && this.handlersOf([c]).length > 0) {
            this.note(file, n, served.length > 0 ? NOT_USED : NOT_STARTED);
            if (served.length === 0) return true; // the same for all of them, so it is said once
          }
        }
        return ts.forEachChild(n, visit);
      };
      if (visit(file.sf)) return;
    }
  }
}

const PLAIN = { start: "", leftOut: [], version: null, method: "GET" };
/** Stands for a piece of an address that could not be read, inside a longer one. */
const UNKNOWN = "\u0000";
const UNREADABLE =
  "This address is a pattern, or is worked out while the program runs, so the routes here are missing.";
const NO_START =
  "The start that all addresses share is worked out while the program runs, so the routes are missing.";
const NOT_IN_ADDRESS =
  "The version of a route is not in its address here, and Gatehouse cannot send it, so routes are missing.";
const NOT_USED = "We could not see which module uses this controller, so its routes are missing.";
const NOT_STARTED =
  "We could not see where this app is started (NestFactory.create), so its routes are missing.";

/** Whether a setting is always there: not in an `if` that is about something else than its own value. */
function isCertain(call: ts.Node, value: ts.Expression): boolean {
  const within = ts.findAncestor(
    call,
    (n) => ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isFunctionLike(n),
  );
  if (!within || ts.isFunctionLike(within)) return true;
  const condition = ts.isIfStatement(within)
    ? within.expression
    : (within as ts.ConditionalExpression).condition;
  return condition.getText() === value.getText();
}

const NOTHING: NestApp = {
  routes: [],
  notes: [],
  links: () => ({ steps: [], missing: [] }),
  handed: new Map(),
};
const read = new WeakMap<readonly EvidenceFile[], NestApp>();
export function nestApp(files: readonly EvidenceFile[]): NestApp {
  let app = read.get(files);
  if (!app) {
    const isNest = files.some((f) => IS_CODE.test(f.path) && f.text && USES_NEST.test(f.text));
    app = isNest ? new Reader(files).read() : NOTHING;
    read.set(files, app);
  }
  return app;
}
