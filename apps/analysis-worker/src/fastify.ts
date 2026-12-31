/**
 * Finds the routes of a Fastify app, also when they are split over many plugins and files.
 *
 * An address is put together from the `prefix` a plugin is registered with and the place a route is
 * written, by parsing. Nothing is imported or run. What cannot be followed becomes a note for the
 * developer, as for Express: it is never guessed and never dropped in silence.
 *
 * Fastify differs from Express in three ways that decide what is shown to the AI:
 *   - a hook runs for every route of its plugin and of the plugins inside it, wherever it is
 *     written, and for no route outside it, unless `fastify-plugin` takes that wall away
 *   - a check is often kept on the app itself (`app.decorate("authenticate", ...)`) and used by name
 *   - what a route asks for is often written in its `schema`, and Fastify refuses a call without it
 *
 * Two ways of starting an app say nothing in its code, so they are read by their own rules: a folder
 * of plugins (`@fastify/autoload`), and `fastify start app.js` in package.json.
 *
 * Known limits: a folder that is filtered by a pattern, routes with `constraints`, `.all()`, and a list of routes that
 * is not written out. Each of them is reported.
 */
import { posix } from "node:path";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { fromExpressPath } from "./express.js";
import { type AutoloadOptions, autoloaded, startedByCli } from "./fastify-autoload.js";
import { boundNames, type Found, type Parsed } from "./modules.js";
import {
  type AppRoute,
  assigned,
  calledMember,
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

/** An input that the route's `schema` names. Fastify itself refuses a call without a required one. */
export type InSchema = {
  name: string;
  required: boolean;
  from: "body" | "query";
  file: string;
  line: number;
};
/** `hidden`: the schema says something about this part that could not be read. */
export type Schema = { inputs: InSchema[]; hasBody: boolean; hidden?: { file: string; line: number } };
export type FastifyRoute = AppRoute & {
  schema?: Schema;
  /** Checks named on the route that we could not find the code of. */
  missing: { name: string; file: Parsed; at: ts.Node }[];
};
/** `app.decorate("authenticate", ...)`: from then on `app.authenticate` is that. */
export type Decorator = { name: string; step: Step };
export type FastifyApp = { routes: FastifyRoute[]; notes: RouteNote[]; decorators: Decorator[] };

const USES_FASTIFY = /["'](fastify|fastify-plugin|@fastify\/[\w-]+)["']/;
/** Each gives the app itself back, so another call may follow it. */
const CHAINS = new Set(
  [...VERBS, "all", "head", "options", "route", "register", "use", "after", "addHook", "addSchema"].concat(
    ["decorate", "decorateRequest", "decorateReply", "withTypeProvider", "setErrorHandler"],
    ["setNotFoundHandler", "setValidatorCompiler", "setSerializerCompiler", "addContentTypeParser"],
  ),
);
/** These run when the answer is made already, or not for a request at all. No check can be in them. */
const NOT_BEFORE = new Set(
  ["preSerialization", "onSend", "onResponse", "onError", "onTimeout", "onRequestAbort"].concat([
    "onReady",
    "onListen",
    "onClose",
    "preClose",
    "onRegister",
  ]),
);
/** What may be a check on a route itself. */
const CHECKS = ["onRequest", "preParsing", "preValidation", "preHandler"];

type Hook = { step: Step; checks: ts.Expression[] };
type Route = {
  steps: Step[];
  methods: string[];
  /** `undefined` when it could not be read. */
  url: string | undefined;
  raw: string;
  at: { file: Parsed; line: number };
  options?: Found;
};
/** Something that adds to an app from another place. `isSame`: it adds to this very app. */
type Child = { node: ts.Node; step?: Step; prefix: string | undefined; isSame: boolean };
type Instance = {
  file: Parsed;
  node: ts.Node;
  isApp: boolean;
  routes: Route[];
  hooks: Hook[];
  children: Child[];
};
type Level = { hooks: Hook[]; way: Step[] };
type Plugin = { file: Parsed; fn: ts.FunctionLikeDeclaration; isSame: boolean };
/** One file of a folder that is loaded: a plugin, or an object that is a route. */
type Loaded = {
  plugin?: Plugin;
  route?: Found /** Asked for when all is known: it may depend on where the plugin around it is registered. */;
  prefix: () => string | undefined;
  folder: string;
  hooks: Plugin[];
};

/** The options of `@fastify/autoload` whose meaning is followed. */
const READ_OPTIONS = new Set(
  [
    "dir",
    "options",
    "dirNameRoutePrefix",
    "autoHooks",
    "cascadeHooks",
    "overwriteHooks",
    "routeParams",
  ].concat(["maxDepth", "encapsulate", "appendAutoPrefix", "forceESM"]),
);
const UNREADABLE =
  "This address is a pattern, or is worked out while the program runs, so the routes here are missing.";

class Reader extends Values {
  private readonly instances = new Map<ts.Node, Instance>();
  /** Parameters that are given an app, as `fastify` is in `async function orders(fastify) {}`. */
  private readonly given = new Set<ts.Node>();
  /** What the second parameter of a plugin has as its `prefix`, for each place it is registered. */
  private readonly optionsOf = new Map<ts.Node, Map<ts.Node, () => string | undefined>>();
  private readonly folders = new Map<ts.Node, Loaded[]>();
  private readonly decorators: Decorator[] = [];
  private readonly found: FastifyRoute[] = [];
  private readonly reached = new Set<ts.Node>();

  constructor(private readonly all: readonly EvidenceFile[]) {
    super(all);
  }

  read(): FastifyApp {
    const calls: { file: Parsed; call: ts.CallExpression }[] = [];
    const made: { file: Parsed; call: ts.NewExpression }[] = [];
    for (const file of this.files) {
      const visit = (n: ts.Node) => {
        n.forEachChild(visit); // the inner part of a chain comes first, as it runs first
        if (ts.isCallExpression(n)) calls.push({ file, call: n });
        if (ts.isNewExpression(n)) made.push({ file, call: n });
      };
      visit(file.sf);
    }
    this.startWithCli();
    // A plugin may register another, so go round until nothing is new.
    for (let before = -1; before !== this.given.size; ) {
      before = this.given.size;
      for (const { file, call } of [...calls, ...made]) {
        this.eachRound(file, call, () => {
          if (ts.isCallExpression(call) && this.receiver(file, call)) this.open(file, call);
          else this.handOver(file, call);
        });
      }
    }
    for (const { file, call } of calls) {
      const name = calledMember(call)?.text ?? "";
      if (name === "register" || name === "route") {
        this.eachRound(file, call, () => this.event(file, call));
      } else this.event(file, call);
    }

    for (const i of [...this.instances.values()]) if (i.isApp) this.walk(i, "", []);
    for (const i of this.instances.values()) {
      const [first] = i.routes;
      if (!first || this.reached.has(i.node)) continue;
      const { file, line } = first.at;
      this.noteAt(
        file,
        line,
        "We could not see where this plugin is registered, so the full addresses of its routes are not known.",
      );
    }
    return { routes: this.found, notes: this.notes, decorators: this.decorators };
  }

  private noteAt(file: Parsed, line: number, message: string) {
    if (this.notes.some((n) => n.file === file.path && n.line === line)) return;
    this.notes.push({ file: file.path, line, message });
  }

  // --- which app something is ----------------------------------------------------------------

  private instance(raw: ts.Expression, file: Parsed): Instance | undefined {
    const v = this.value(raw, file);
    if (!v) return undefined;
    const known = this.instances.get(v.node);
    if (known) return known;
    const add = (isApp: boolean) => {
      const i: Instance = { file: v.file, node: v.node, isApp, routes: [], hooks: [], children: [] };
      this.instances.set(v.node, i);
      return i;
    };
    if (isGiven(v.node)) {
      const type = (ts.isParameter(v.node) && v.node.type?.getText(v.file.sf)) || "";
      return this.given.has(v.node) || /^(\w+\.)?FastifyInstance\b/.test(type) ? add(false) : undefined;
    }
    if (!ts.isCallExpression(v.node)) return undefined;
    const call = v.node;
    const o = this.origin(call.expression, v.file);
    if (o?.from === "fastify" && (o.name === undefined || /^(default|fastify)$/.test(o.name)))
      return add(true);
    return this.once(call, () => {
      const name = calledMember(call)?.text;
      if (name && CHAINS.has(name) && ts.isPropertyAccessExpression(call.expression)) {
        const i = this.instance(call.expression.expression, v.file);
        if (i) return i;
      }
      const fn = this.value(call.expression, v.file);
      if (!fn || !isFunction(fn.node)) return undefined;
      for (const e of returned(fn.node)) {
        const i = this.instance(e, fn.file);
        if (i) return i;
      }
      return undefined;
    });
  }

  /** The app a call is made on, if it is one. */
  private receiver(file: Parsed, call: ts.CallExpression): Instance | undefined {
    const e = call.expression;
    if (ts.isElementAccessExpression(e)) return this.instance(e.expression, file);
    return ts.isPropertyAccessExpression(e) ? this.instance(e.expression, file) : undefined;
  }

  /** What `register` is given, when it is a function of the app's own code. */
  private plugin(raw: ts.Expression, file: Parsed): Plugin | undefined {
    const n = plain(raw);
    if (ts.isCallExpression(n) && this.origin(n.expression, file)?.from === "fastify-plugin") {
      const [inner] = n.arguments;
      const p = inner && this.plugin(inner, file);
      return p && { ...p, isSame: true };
    }
    const v = this.value(n, file);
    if (!v) return undefined;
    if (ts.isSourceFile(v.node)) {
      const [found] = this.modules.exported(v.file, "default");
      return found && ts.isExpression(found.node) ? this.plugin(found.node, found.file) : undefined;
    }
    if (isFunction(v.node)) {
      return { file: v.file, fn: v.node, isSame: hasNoWall(v.file, v.node) };
    }
    if (v.node === n && !ts.isCallExpression(n)) return undefined;
    if (!ts.isCallExpression(v.node)) return undefined;
    const call = v.node;
    return this.once(call, () => {
      if (call !== n) return this.plugin(call, v.file);
      // register(orders(db)), where orders gives the plugin back
      const maker = this.value(call.expression, v.file);
      if (!maker || !isFunction(maker.node)) return undefined;
      for (const e of returned(maker.node)) {
        const p = this.plugin(e, maker.file);
        if (p) return p;
      }
      return undefined;
    });
  }

  /** Inside a plugin that is registered here, its first parameter is an app. */
  private open(file: Parsed, call: ts.CallExpression) {
    const [first] = call.arguments;
    if (calledMember(call)?.text !== "register" || !first) return;
    const options = call.arguments[1];
    if (this.isAutoload(first, file)) {
      for (const l of this.load(file, call) ?? []) {
        for (const p of l.hooks) this.openPlugin(p, call, () => "");
        if (l.plugin) this.openPlugin(l.plugin, call, l.prefix);
      }
      return;
    }
    const p = this.plugin(first, file);
    if (p) this.openPlugin(p, call, () => (options ? this.prefix(options, file) : ""));
  }
  private openPlugin(p: Plugin, at: ts.Node, prefix: () => string | undefined) {
    const [app, options] = p.fn.parameters;
    if (app) this.given.add(app);
    if (!options) return;
    const known = this.optionsOf.get(options) ?? new Map();
    this.optionsOf.set(options, known.set(at, prefix));
  }

  /** `fastify start app.js`: that file's plugin is the app, and nothing in the code registers it. */
  private startWithCli() {
    for (const f of this.all) {
      const start = /(^|\/)package\.json$/.test(f.path) && f.text ? startedByCli(f.text) : undefined;
      if (!start) continue;
      const bare = start.file.replace(/^\.\//, "");
      const source = bare.replace(/^(dist|build|lib|out)\//, "");
      const target = [bare, `src/${source}`, source]
        .map((p) => this.modules.locate(f.path, `./${p}`))
        .find((x) => x?.text !== undefined && IS_CODE.test(x.path));
      const file = target && this.files.find((x) => x.path === target.path);
      const p = file && this.exportedPlugin(file);
      const node = p?.fn.parameters[0];
      if (!file || !p || !node) continue;
      this.openPlugin(p, file.sf, () => start.prefix);
      const app = this.madeUp(file, true);
      app.children.push({ node, prefix: start.prefix, isSame: start.prefix === "" });
    }
  }
  /** An app that has no expression of its own in the code. */
  private madeUp(file: Parsed, isApp: boolean): Instance {
    const node = ts.factory.createIdentifier("app");
    const i: Instance = { file, node, isApp, routes: [], hooks: [], children: [] };
    this.instances.set(node, i);
    return i;
  }
  private exportedPlugin(file: Parsed): Plugin | undefined {
    const [found] = this.modules.exported(file, "default");
    if (!found) return undefined;
    if (isFunction(found.node)) {
      return { file: found.file, fn: found.node, isSame: hasNoWall(found.file, found.node) };
    }
    if (ts.isExpression(found.node)) return this.plugin(found.node, found.file);
    const v = this.settle(found);
    return v && ts.isExpression(v.node) ? this.plugin(v.node, v.file) : undefined;
  }

  // --- a folder of plugins --------------------------------------------------------------------

  private isAutoload(raw: ts.Expression, file: Parsed): boolean {
    return /^(@fastify\/|fastify-)autoload$/.test(this.origin(raw, file)?.from ?? "");
  }

  /** What is loaded here, or undefined when an option says something we cannot follow. */
  private load(file: Parsed, call: ts.CallExpression): Loaded[] | undefined {
    const known = this.folders.get(call);
    if (known) return known;
    const raw = call.arguments[1];
    const v = raw && this.value(raw, file);
    if (!v || !ts.isObjectLiteralExpression(v.node) || v.node.properties.some(ts.isSpreadAssignment))
      return undefined;
    const given = new Map(v.node.properties.map((p) => [p.name ? nameOf(p.name) : "", p]));
    const rawOf = (name: string) => {
      const p = given.get(name);
      return p && ts.isPropertyAssignment(p) ? p.initializer : undefined;
    };
    /** True or false as it is written, or undefined for something else. */
    const flag = (name: string, usual: boolean) => {
      if (!given.has(name)) return usual;
      const text = rawOf(name)?.getText(v.file.sf);
      return text === "true" ? true : text === "false" ? false : undefined;
    };
    for (const [name, p] of given) {
      if (READ_OPTIONS.has(name)) continue;
      // Files of tests are not read at all, so leaving them out changes nothing.
      if (
        name === "ignorePattern" &&
        /^[^a-z]*(test|spec)s?([^a-z]+(test|spec)s?)*([^a-z]+[cm]?[jt]s?x?)*[^a-z]*$/i.test(
          rawOf(name)?.getText() ?? p.getText(),
        )
      )
        continue;
      return undefined;
    }
    const dirNode = rawOf("dir");
    const dir = dirNode && this.folder(dirNode, v.file);
    const usesNames = flag("dirNameRoutePrefix", true);
    const routeParams = flag("routeParams", false);
    const isWalled = flag("encapsulate", true);
    const appends = flag("appendAutoPrefix", false);
    const depth = given.has("maxDepth") ? Number(rawOf("maxDepth")?.getText() ?? "x") : undefined;
    if (dir === undefined || usesNames === undefined || routeParams === undefined || isWalled === undefined)
      return undefined;
    if (appends === undefined || Number.isNaN(depth)) return undefined;
    const o: AutoloadOptions = {
      usesNames,
      routeParams,
      maxDepth: depth,
      // When in doubt a hook counts.
      autoHooks: flag("autoHooks", false) ?? true,
      cascadeHooks: flag("cascadeHooks", false) ?? true,
      overwriteHooks: flag("overwriteHooks", false) ?? false,
    };
    const list = autoloaded(
      this.files.map((f) => f.path),
      dir,
      o,
    );
    if (list.length === 0) return undefined;
    const fileAt = (path: string) => this.files.find((f) => f.path === path) as Parsed;
    const options = rawOf("options");
    const shared = () => (options ? this.prefix(options, v.file) : given.has("options") ? undefined : "");
    const out: Loaded[] = [];
    for (const { path, prefix, folder, hooks } of list) {
      const module = fileAt(path);
      const about = (name: string) => this.about(module, name);
      if (about("autoload")?.getText() === "false") continue;
      const plugin = this.exportedPlugin(module);
      const given = defaultOf(module.sf);
      const object = !plugin && given ? this.value(given, module) : undefined;
      const isObject = object && ts.isObjectLiteralExpression(object.node);
      const isRoute = isObject && namesIn(object.node as ts.ObjectLiteralExpression).includes("method");
      if (!plugin && !isRoute) {
        // Autoload too skips a file that gives nothing, or an object that is no route.
        if (given && !isObject && !this.isFromPackage(given, module)) {
          this.note(
            module,
            given,
            "We could not follow what this file gives. If it has routes, they are missing.",
          );
        }
        continue;
      }
      out.push({
        ...(plugin ? { plugin: { ...plugin, isSame: plugin.isSame || !isWalled } } : { route: object }),
        prefix: () => this.loadedPrefix(module, shared(), prefix, appends),
        folder,
        hooks: hooks.flatMap((h) => this.exportedPlugin(fileAt(h)) ?? []),
      });
    }
    this.folders.set(call, out);
    return out;
  }
  /** `export const autoPrefix = "/x"`, or `orders.autoPrefix = "/x"` for the plugin itself. */
  private about(module: Parsed, name: string): ts.Expression | undefined {
    const [found] = this.modules.exported(module, name);
    if (found && ts.isExpression(found.node)) return found.node;
    if (found && ts.isVariableStatement(found.node)) {
      return found.node.declarationList.declarations.find((d) => d.name.getText() === name)?.initializer;
    }
    const [main] = this.modules.exported(module, "default");
    const holder =
      main?.name ?? (main && ts.isFunctionDeclaration(main.node) ? main.node.name?.text : undefined);
    return holder ? assigned(module.sf, `${holder}.${name}`) : undefined;
  }
  private loadedPrefix(module: Parsed, shared: string | undefined, folder: string, appends: boolean) {
    const textOf = (name: string) => {
      const raw = this.about(module, name);
      return raw && { is: this.text(raw, module) };
    };
    const whole = textOf("prefixOverride");
    if (whole) return whole.is;
    const config = this.about(module, "autoConfig");
    // The options of the whole folder win from the file's own.
    const start = shared === "" && config ? this.prefix(config, module) : shared;
    const own = textOf("autoPrefix");
    if (start === undefined || (own && own.is === undefined)) return undefined;
    const rest = own ? (appends && folder ? `${folder}/${own.is}` : (own.is as string)) : folder;
    return start.replace(/\/$/, "") + rest.replace(/\/+/g, "/");
  }

  /** A folder of the app, written as `join(__dirname, "routes")` or in one of the other usual ways. */
  private folder(raw: ts.Expression, file: Parsed): string | undefined {
    const here = posix.dirname(file.path);
    const at = (start: string | undefined, rest: (string | undefined)[]) => {
      if (start === undefined || rest.includes(undefined)) return undefined;
      const path = posix.join(start, ...(rest as string[])).replace(/\/$/, "");
      return path.startsWith("..") ? undefined : path === "." ? "" : path;
    };
    const visit = (e: ts.Expression, f: Parsed): string | undefined => {
      const n = plain(e);
      const text = n.getText(f.sf);
      if (/^(__dirname|import\.meta\.dirname)$/.test(text)) return here;
      // Not a folder yet: dirname() makes it one, and so does what `desm` calls join.
      if (/^(__filename|import\.meta\.(url|filename))$/.test(text)) return here;
      if (ts.isTemplateExpression(n) && n.head.text === "") {
        const [first, ...more] = n.templateSpans;
        const rest = more.map((s) => this.text(s.expression, f));
        if (!first || rest.length > 0) return undefined;
        return at(visit(first.expression, f), [first.literal.text]);
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        return at(visit(n.left, f), [this.text(n.right, f)]);
      }
      if (ts.isNewExpression(n) && n.expression.getText(f.sf) === "URL") {
        const [to, from] = n.arguments ?? [];
        return to && from?.getText(f.sf) === "import.meta.url" ? at(here, [this.text(to, f)]) : undefined;
      }
      if (ts.isPropertyAccessExpression(n) && n.name.text === "pathname") return visit(n.expression, f);
      if (ts.isCallExpression(n)) {
        const name = calledMember(n)?.text ?? n.expression.getText(f.sf);
        const [first, ...rest] = n.arguments;
        if (!first) return undefined;
        if (/^(join|resolve)$/.test(name))
          return at(
            visit(first, f),
            rest.map((r) => this.text(r, f)),
          );
        if (/^(dirname|fileURLToPath)$/.test(name)) return visit(first, f);
        return undefined;
      }
      if (!ts.isIdentifier(n)) return undefined;
      const v = this.value(n, f);
      return v && v.node !== n && v.file === f && ts.isExpression(v.node)
        ? this.once(v.node, () => visit(v.node as ts.Expression, f))
        : undefined;
    };
    return visit(raw, file);
  }

  /** Puts a loaded folder in the app: one wall around the files that share hooks. */
  private useFolder(file: Parsed, call: ts.CallExpression, app: Instance, list: Loaded[]) {
    const step: Step = { file, call, args: [] };
    const shared = new Map<string, Instance>();
    for (const l of list) {
      let into = app;
      if (l.hooks.length > 0) {
        into = shared.get(l.folder) ?? this.madeUp(file, false);
        if (!shared.has(l.folder)) {
          shared.set(l.folder, into);
          app.children.push({ node: into.node, step, prefix: "", isSame: false });
          for (const h of l.hooks) {
            const node = h.fn.parameters[0];
            if (node) into.children.push({ node, step, prefix: "", isSame: true });
          }
        }
      }
      const node = l.plugin?.fn.parameters[0];
      const isSame = l.plugin?.isSame ?? false;
      if (node) into.children.push({ node, step, prefix: isSame ? "" : l.prefix(), isSame });
      if (l.route) {
        const holder = this.madeUp(l.route.file, false);
        this.addObject(holder, l.route, [], step);
        into.children.push({ node: holder.node, step, prefix: l.prefix(), isSame: false });
      }
    }
  }

  /** `setup(app)`: inside, the parameter is this very app. */
  private handOver(file: Parsed, call: ts.CallExpression | ts.NewExpression) {
    if (this.origin(call.expression, file)?.from === "fastify-plugin") return;
    const given = [...(call.arguments ?? [])].flatMap((arg, i) => {
      if (!ts.isObjectLiteralExpression(arg)) return [{ arg: arg as ts.Expression, i, key: undefined }];
      return arg.properties.flatMap((p) => {
        const key = p.name?.getText(file.sf);
        if (ts.isShorthandPropertyAssignment(p)) return [{ arg: p.name as ts.Expression, i, key }];
        return ts.isPropertyAssignment(p) ? [{ arg: p.initializer, i, key }] : [];
      });
    });
    for (const { arg, i, key } of given) {
      if (ts.isStringLiteralLike(arg) || isFunction(arg)) continue;
      const app = this.instance(arg, file);
      if (!app) continue;
      const fn = this.value(call.expression, file);
      const run =
        fn && ts.isClassLike(fn.node) ? fn.node.members.find(ts.isConstructorDeclaration) : fn?.node;
      const whole = run && isFunction(run) ? run.parameters[i] : undefined;
      const p = whole && key !== undefined ? givenAs(whole, key) : whole;
      if (!p) {
        if (this.isOwn(call.expression, file)) {
          this.note(file, call, "We could not follow this call. If it adds routes, they are missing.");
        }
        continue;
      }
      if (this.given.has(p) && app.children.some((c) => c.step?.call === call && c.node === p)) continue;
      this.given.add(p);
      app.children.push({ node: p, step: { file, call, args: [] }, prefix: "", isSame: true });
    }
  }

  // --- what is done with an app --------------------------------------------------------------

  private event(file: Parsed, call: ts.CallExpression) {
    const app = this.receiver(file, call);
    if (!app) return this.maybeRoute(file, call);
    const name = calledMember(call)?.text;
    const args = [...call.arguments];
    const [first] = args;
    if (!name) {
      if (args.length > 1) {
        this.note(
          file,
          call,
          "The method of this route is worked out while the program runs, so it is missing.",
        );
      }
      return;
    }
    if (!first) return;
    if (name === "register") return this.register(file, call, app);
    if (name === "route") return this.routeObject(file, call, app, first);
    if (name === "addHook") {
      const which = this.text(first, file);
      if (which && NOT_BEFORE.has(which)) return;
      app.hooks.push({ step: { file, call, args: args.slice(1) }, checks: args.slice(1) });
      return;
    }
    if (name === "use") {
      app.hooks.push({ step: { file, call, args }, checks: args });
      return;
    }
    if (/^decorate(Request|Reply)?$/.test(name)) {
      const key = this.text(first, file);
      if (key) this.decorators.push({ name: key, step: { file, call, args: args.slice(1) } });
      else {
        this.note(
          file,
          call,
          "What is added to the app here is named while the program runs. If it is a check, the AI was not shown it.",
        );
      }
      return;
    }
    if (args.length < 2) return;
    if (name === "all") {
      this.note(file, call, "This answers every method, so it is not listed as a route.");
      return;
    }
    if (!VERBS.has(name)) return;
    const options =
      args.length > 2
        ? args[1]
        : ts.isObjectLiteralExpression(plain(args[1] as ts.Expression))
          ? args[1]
          : undefined;
    app.routes.push({
      steps: [{ file, call, args: args.slice(1) }],
      methods: [name.toUpperCase()],
      url: this.text(first, file),
      raw: first.getText(file.sf),
      at: { file, line: lineOf(file, calledMember(call) ?? call) },
      options: options && this.value(options, file),
    });
  }

  /** `fastify.get("/x", ...)` in a plugin that nobody was seen to register: it must not go unsaid. */
  private maybeRoute(file: Parsed, call: ts.CallExpression) {
    const name = calledMember(call);
    if (!name || !(VERBS.has(name.text) || name.text === "route")) return;
    const on = plain((call.expression as ts.PropertyAccessExpression).expression);
    if (!ts.isIdentifier(on)) return;
    const [first] = call.arguments;
    const last = call.arguments[call.arguments.length - 1];
    const handler = last && this.value(last, file)?.node;
    // client.get("/x", options) is a question to another program, and not a route
    if (!/^(fastify|instance|app|server)$/i.test(on.text) && !(handler && isFunction(handler))) return;
    const isRoute =
      name.text === "route"
        ? first !== undefined
        : call.arguments.length > 1 && first && this.text(first, file)?.startsWith("/");
    const v = this.value(on, file);
    if (!isRoute || (v && !isGiven(v.node))) return;
    this.note(
      file,
      call,
      "We could not see where this plugin is registered, so the full addresses of its routes are not known.",
    );
  }

  private register(file: Parsed, call: ts.CallExpression, app: Instance) {
    const [first, options] = call.arguments;
    if (!first) return;
    if (this.isAutoload(first, file)) {
      const list = this.load(file, call);
      if (list) return this.useFolder(file, call, app, list);
      this.note(
        file,
        call,
        "We could not work out which plugins are loaded from a folder here. If they have routes, those are missing.",
      );
      return;
    }
    const p = this.plugin(first, file);
    if (!p) {
      const v = this.value(first, file);
      if (v ? isGiven(v.node) || !this.isFromPackage(first, file) : this.isOwn(first, file)) {
        this.note(
          file,
          call,
          "We could not follow what is registered here. If it has routes, they are missing.",
        );
      }
      return;
    }
    const node = p.fn.parameters[0];
    if (!node) return;
    const inline = contains(call, p.fn) && isFunction(p.fn) ? p.fn.body : undefined;
    const step: Step = { file, call, args: options ? [options] : [], ...(inline && { leaveOut: inline }) };
    // fastify-plugin takes the wall away, and the prefix with it: Fastify ignores it then.
    const prefix = p.isSame || !options ? "" : this.prefix(options, file);
    app.children.push({ node, step, prefix, isSame: p.isSame });
  }
  /** `register(cors())`, or a plugin made by a package. */
  private isFromPackage(raw: ts.Expression, file: Parsed): boolean {
    const n = plain(raw);
    const o = this.origin(ts.isCallExpression(n) ? n.expression : n, file);
    if (o?.from === "fastify-plugin" && ts.isCallExpression(n) && n.arguments[0]) {
      return this.isFromPackage(n.arguments[0], file);
    }
    return o !== undefined && !this.isOwnModule(file, o.from);
  }

  /** The `prefix` of the options. Undefined when there may be one that cannot be read. */
  private prefix(raw: ts.Expression, file: Parsed): string | undefined {
    const n = plain(raw);
    if (ts.isCallExpression(n) && n.expression.getText(file.sf) === "Object.assign") {
      const each = n.arguments.map((a) => this.prefix(a, file));
      return each.includes(undefined) ? undefined : (each.findLast((p) => p !== "") ?? "");
    }
    const v = this.value(n, file);
    // The options this plugin was given itself: the same prefix again, when it is one and the same.
    const given = v && this.optionsOf.get(v.node);
    if (v && given) {
      const each = new Set(this.once(v.node, () => [...given.values()].map((p) => p())) ?? [undefined]);
      return each.size === 1 ? [...each][0] : undefined;
    }
    if (!v || !ts.isObjectLiteralExpression(v.node)) return undefined;
    let out: string | undefined = "";
    for (const p of v.node.properties) {
      if (ts.isSpreadAssignment(p)) {
        const inner = this.once(p, () => ({ is: this.prefix(p.expression, v.file) }));
        if (inner?.is !== "") out = inner?.is; // it may have one, and then it wins
      } else if (p.name && ts.isComputedPropertyName(p.name)) out = undefined;
      else if (p.name?.getText(v.file.sf).replace(/["']/g, "") === "prefix") {
        out = this.textOf(v, "prefix");
      }
    }
    return out;
  }

  /** The text of one part of an object. */
  private textOf(of: Found, name: string): string | undefined {
    const m = this.member(of, name);
    return m && ts.isExpression(m.node) ? this.text(m.node, m.file) : undefined;
  }

  private routeObject(file: Parsed, call: ts.CallExpression, app: Instance, first: ts.Expression) {
    const v = this.value(first, file);
    if (!v || !ts.isObjectLiteralExpression(v.node)) {
      this.note(file, call, "We could not read what this route is, so it is missing.");
      return;
    }
    this.addObject(app, v, [first], { file, call, args: [] });
  }
  /** `{ method: "GET", url: "/x", handler }`. `use` is the call that makes a route of it. */
  private addObject(app: Instance, v: Found, args: ts.Expression[], use: Step) {
    const o = v.node as ts.ObjectLiteralExpression;
    const { sf } = v.file;
    const at = namesIn(o).includes("url") ? "url" : "path";
    const url = this.textOf(v, at);
    const m = this.member(v, "method");
    const list = m && (ts.isArrayLiteralExpression(m.node) ? [...m.node.elements] : [m.node]);
    const methods = list?.map((e) => (m && ts.isExpression(e) ? this.text(e, m.file) : undefined));
    if (
      !methods ||
      methods.includes(undefined) ||
      (url === undefined && o.properties.some(ts.isSpreadAssignment))
    ) {
      this.note(v.file, o, "The method or the address of this route could not be read, so it is missing.");
      return;
    }
    const isHere = contains(use.call, o);
    const p = o.properties.find((x) => x.name && nameOf(x.name) === at);
    app.routes.push({
      steps: isHere ? [{ ...use, args }] : [{ file: v.file, call: o, args: [] }, use],
      methods: methods.map((x) => (x as string).toUpperCase()).filter((x) => VERBS.has(x.toLowerCase())),
      url,
      raw: (p && ts.isPropertyAssignment(p) ? p.initializer : p)?.getText(sf) ?? "",
      at: isHere
        ? { file: use.file, line: lineOf(use.file, calledMember(use.call) ?? use.call) }
        : { file: v.file, line: lineOf(v.file, o) },
      options: v,
    });
  }

  // --- putting it together -------------------------------------------------------------------

  /** The app with everything that adds to this very app from elsewhere. */
  private whole(i: Instance, seen = new Set<Instance>()): { part: Instance; way: Step[] }[] {
    if (seen.has(i)) return [];
    seen.add(i);
    this.reached.add(i.node);
    const inner = i.children
      .filter((c) => c.isSame)
      .flatMap((c) => {
        const child = this.instances.get(c.node);
        return child
          ? this.whole(child, seen).map((x) => ({
              part: x.part,
              way: [...x.way, ...(c.step ? [c.step] : [])],
            }))
          : [];
      });
    return [{ part: i, way: [] }, ...inner];
  }

  private walk(i: Instance, prefix: string, above: Level[], path: Instance[] = []) {
    if (path.includes(i)) return; // a plugin that registers itself
    const parts = this.whole(i);
    // A hook counts wherever it is written: Fastify puts them on the routes when all is loaded.
    const hooks = parts.flatMap((p) => p.part.hooks);
    for (const { part, way } of parts) {
      const here = [{ hooks, way }, ...above];
      for (const r of part.routes) this.add(r, prefix, here);
      for (const c of part.children) {
        const child = this.instances.get(c.node);
        if (c.isSame || !child) continue;
        const start = c.prefix === undefined ? undefined : joinPrefix(prefix, c.prefix);
        if (start === undefined || (start !== "" && fromExpressPath(start) === undefined)) {
          if (this.hasRoutes(child) && c.step) this.note(c.step.file, c.step.call, UNREADABLE);
          this.reachAll(child);
          continue;
        }
        this.walk(child, start, [{ hooks: [], way: c.step ? [c.step] : [] }, ...here], [...path, i]);
      }
    }
  }
  private hasRoutes(i: Instance, seen = new Set<Instance>()): boolean {
    if (seen.has(i)) return false;
    seen.add(i);
    return i.routes.length > 0 || this.below(i).some((c) => this.hasRoutes(c, seen));
  }
  private below = (i: Instance) =>
    i.children.flatMap((c) => this.instances.get(c.node) ?? []).filter((c) => c !== i);
  /** Its address is not known, and a note says so. It is not "never registered". */
  private reachAll(i: Instance) {
    if (this.reached.has(i.node)) return;
    this.reached.add(i.node);
    for (const c of this.below(i)) this.reachAll(c);
  }

  private add(r: Route, prefix: string, above: Level[]) {
    const { file, line } = r.at;
    const o = r.options;
    if (o && ts.isObjectLiteralExpression(o.node) && namesIn(o.node).includes("constraints")) {
      return this.noteAt(
        file,
        line,
        "This route answers only some calls to its address (`constraints`), so it is not listed.",
      );
    }
    const slash = o && this.textOf(o, "prefixTrailingSlash");
    const path = r.url === undefined ? undefined : address(prefix, r.url, slash === "slash");
    if (path === undefined) return this.noteAt(file, line, UNREADABLE);
    const before: Step[] = [];
    const missing: FastifyRoute["missing"] = [];
    // Nearest first: if something has to be left out for its size, it is what is furthest away.
    for (const level of above) {
      for (const h of level.hooks) {
        if (!before.includes(h.step)) before.push(h.step);
        missing.push(...h.checks.flatMap((c) => this.notFound(c, h.step.file)));
      }
      for (const s of level.way) if (!before.includes(s)) before.push(s);
    }
    for (const name of CHECKS) {
      if (!o || !ts.isObjectLiteralExpression(o.node)) break;
      const p = o.node.properties.find((x) => x.name && nameOf(x.name) === name);
      if (p && ts.isPropertyAssignment(p)) missing.push(...this.notFound(p.initializer, o.file));
    }
    const schema = o && this.schema(o);
    for (const method of r.methods) {
      if (this.found.some((f) => f.method === method && f.path === path)) continue; // Fastify refuses to start then
      const where = { file: file.path, line, rawPath: r.raw };
      this.found.push({ method, path, ...where, route: r.steps, before, missing, ...(schema && { schema }) });
    }
  }

  /** `preHandler: [app.authenticate]`, where nothing in the code adds `authenticate` to the app. */
  private notFound(raw: ts.Expression, file: Parsed): FastifyRoute["missing"] {
    const out: FastifyRoute["missing"] = [];
    const visit = (n: ts.Node) => {
      n.forEachChild(visit);
      if (ts.isIdentifier(n)) {
        // const { authenticate } = app
        const d = this.lookup(n.text, n)?.node;
        if (!d || !ts.isVariableDeclaration(d) || !ts.isObjectBindingPattern(d.name) || !d.initializer)
          return;
        const e = d.name.elements.find((x) => x.name.getText() === n.text);
        const name = (e?.propertyName ?? e?.name)?.getText() ?? n.text;
        if (this.decorators.some((x) => x.name === name)) return;
        if (this.instance(d.initializer, file)) out.push({ name: `app.${name}`, file, at: n });
        return;
      }
      if (!ts.isPropertyAccessExpression(n) || ts.isPropertyAccessExpression(n.parent)) return;
      const name = n.name.text;
      // `auth` is of @fastify/auth, and only runs the checks it is given
      if (name === "auth" || this.decorators.some((d) => d.name === name)) return;
      if (this.instance(n.expression, file)) out.push({ name: n.getText(file.sf), file, at: n });
    };
    visit(raw);
    return out;
  }

  // --- what a route asks for -----------------------------------------------------------------

  private schema(options: Found): Schema | undefined {
    const s = this.member(options, "schema");
    if (!s) return undefined;
    const out: Schema = { inputs: [], hasBody: false };
    if (!ts.isObjectLiteralExpression(s.node)) return { ...out, hidden: spot(s) };
    for (const [part, from] of [
      ["body", "body"],
      ["querystring", "query"],
      ["query", "query"],
    ] as const) {
      if (!namesIn(s.node).includes(part)) continue;
      const v = this.member(s, part);
      const read = v && this.shape(v);
      if (read) out.inputs.push(...read.map((i) => ({ ...i, from })));
      else out.hidden ??= spot(v ?? s);
      if (read && from === "body") out.hasBody = true;
    }
    return out;
  }

  /** The names in a JSON schema, a Zod object or a TypeBox object. Undefined when it is none of them. */
  private shape(v: Found): Omit<InSchema, "from">[] | undefined {
    const { file, node } = v;
    let names: ts.ObjectLiteralExpression | undefined;
    let isRequired: (p: ts.ObjectLiteralElementLike, name: string) => boolean;
    if (ts.isObjectLiteralExpression(node)) {
      const own = namesIn(node);
      if (
        own.some((n) => /^(\$ref|allOf|anyOf|oneOf|if)$/.test(n)) ||
        node.properties.some(ts.isSpreadAssignment)
      )
        return undefined;
      const p = this.member(v, "properties");
      if (!p || !ts.isObjectLiteralExpression(p.node)) return undefined;
      const r = this.member(v, "required");
      const list =
        r && ts.isArrayLiteralExpression(r.node) ? r.node.elements.map((e) => this.text(e, r.file)) : [];
      names = p.node;
      isRequired = (_p, name) => list.includes(name);
    } else if (ts.isCallExpression(node) && /^object$/i.test(calledMember(node)?.text ?? "")) {
      // z.object({ ... }) and Type.Object({ ... })
      const [first] = node.arguments;
      const o = first && this.value(first, file);
      if (!o || !ts.isObjectLiteralExpression(o.node)) return undefined;
      names = o.node;
      isRequired = (p) => {
        const of = ts.isPropertyAssignment(p) ? this.value(p.initializer, o.file) : undefined;
        return !/\.(optional|nullish|default|catch)\(|\bOptional\(/.test(of?.node.getText() ?? "");
      };
    } else return undefined;
    if (names.properties.some((p) => ts.isSpreadAssignment(p))) return undefined;
    return names.properties.flatMap((p) => {
      const name = p.name && nameOf(p.name);
      if (!name) return [];
      return [{ name, required: isRequired(p, name), ...spot({ file: file, node: p }) }];
    });
  }
}

const spot = ({ node }: Found) => {
  const sf = node.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
};
const contains = (outer: ts.Node, inner: ts.Node) =>
  outer.getSourceFile() === inner.getSourceFile() && outer.pos <= inner.pos && inner.end <= outer.end;
const nameOf = (n: ts.PropertyName) => n.getText().replace(/^["']|["']$/g, "");
const namesIn = (o: ts.ObjectLiteralExpression) =>
  o.properties.flatMap((p) => (p.name ? [nameOf(p.name)] : []));

/** What a file gives as a whole: `export default x`, or `module.exports = x`. */
function defaultOf(sf: ts.SourceFile): ts.Expression | undefined {
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st)) return st.expression;
    if (!ts.isExpressionStatement(st) || !ts.isBinaryExpression(st.expression)) continue;
    if (st.expression.left.getText(sf) === "module.exports") return st.expression.right;
  }
  return undefined;
}

/** `orders[Symbol.for("skip-override")] = true` is what fastify-plugin does. */
function hasNoWall(file: Parsed, fn: ts.FunctionLikeDeclaration): boolean {
  const holder = ts.isVariableDeclaration(fn.parent) ? boundNames(fn.parent.name) : [];
  const names = [...holder, ...(fn.name ? [fn.name.getText(file.sf)] : [])];
  return names.some((n) =>
    new RegExp(
      `\\b${n.replace(/\W/g, "\\$&")}\\[Symbol\\.for\\(["']skip-override["']\\)\\]\\s*=\\s*true`,
    ).test(file.sf.text),
  );
}

/** As Fastify joins the prefixes of a plugin in a plugin. */
function joinPrefix(outer: string, inner: string): string {
  if (inner === "") return outer;
  const start = inner.startsWith("/") ? inner : `/${inner}`;
  return outer.endsWith("/") ? outer + start.slice(1) : outer + start;
}

/** The whole address, or undefined when it is a pattern. `/orders/` and `/orders` are two addresses here. */
export function address(prefix: string, url: string, keepsSlash = false): string | undefined {
  if (url !== "" && !url.startsWith("/")) return undefined;
  const whole =
    prefix !== "" && url === "/" && !keepsSlash
      ? prefix // answers with and without the slash
      : prefix.endsWith("/") && url.startsWith("/")
        ? prefix + url.slice(1)
        : prefix + url;
  const path = fromExpressPath(whole);
  if (path === undefined) return undefined;
  if (path === "") return "/";
  return whole.endsWith("/") ? `${path}/` : path;
}

const read = new WeakMap<readonly EvidenceFile[], FastifyApp>();
export function fastifyApp(files: readonly EvidenceFile[]): FastifyApp {
  let app = read.get(files);
  if (!app) {
    const isFastify = files.some((f) => IS_CODE.test(f.path) && f.text && USES_FASTIFY.test(f.text));
    app = isFastify ? new Reader(files).read() : { routes: [], notes: [], decorators: [] };
    read.set(files, app);
  }
  return app;
}
