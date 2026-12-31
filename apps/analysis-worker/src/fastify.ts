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
 * A plugin of the app's own that cannot be followed may hold a check, so every route it could stand in
 * front of says so.
 *
 * Known limits: a folder that is filtered by a pattern, routes with `constraints`, `.all()`, and a list
 * of routes that is not written out. Each of them is reported.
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
  givenByName,
  type Handed,
  IS_CODE,
  isFunction,
  isGiven,
  lineOf,
  nameOf,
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
/** Something that may be a check, and whose code we do not have. The AI and the developer are told. */
export type Missing = { name: string; why: string; file: Parsed; at: ts.Node };
export type FastifyRoute = AppRoute & { schema?: Schema; missing: Missing[] };
/** `app.decorate("authenticate", ...)`: from then on `app.authenticate` is that. */
export type Decorator = { name: string; step: Step };
export type FastifyApp = {
  routes: FastifyRoute[];
  notes: RouteNote[];
  decorators: Decorator[];
  handed: Handed;
  /** What this code uses of the app, as in `app.assertOwner(order)`, that nothing in the code adds to it. */
  unknownIn: (file: Parsed, code: ts.Node) => Missing[];
};

const USES_FASTIFY = /["'](fastify|fastify-plugin|@fastify\/[\w-]+)["']/;
const words = (list: string) => new Set(list.trim().split(/\s+/));
/** Each gives the app itself back, so another call may follow it. */
const CHAINS = words(`
  get post put patch delete all head options route register use after addHook addSchema decorate
  decorateRequest decorateReply withTypeProvider setErrorHandler setNotFoundHandler
  setValidatorCompiler setSerializerCompiler addContentTypeParser`);
/** These run when the answer is made already, or not for a request at all. No check can be in them. */
const NOT_BEFORE = words(`
  preSerialization onSend onResponse onError onTimeout onRequestAbort onReady onListen onClose
  preClose onRegister`);
/** What Fastify has on the app, and what its own packages add. It is known what these do. */
const KNOWN_ON_APP = words(`
  ${[...CHAINS].join(" ")} addHttpMethod addresses childLoggerFactory close defaultTextParser
  errorHandler findRoute genReqId getDecorator getDefaultJsonParser getSchema getSchemas
  hasContentTypeParser hasDecorator hasPlugin hasReplyDecorator hasRequestDecorator hasRoute
  initialConfig inject listen listeningOrigin log pluginName prefix printPlugins printRoutes ready
  removeAllContentTypeParsers removeContentTypeParser serializerCompiler server
  setChildLoggerFactory setGenReqId setReplySerializer setSchemaController setSchemaErrorFormatter
  supportedMethods validatorCompiler version
  assert auth basicAuth cache config createRateLimit csrfProtection elastic httpErrors io jwt kafka
  mongo multipartErrors mysql parseCookie pg rateLimit redis requestContext scheduler
  serializeCookie signCookie swagger to unsignCookie verifyBearerAuth view websocketServer`);
/** The same for what can be called on a request. */
const KNOWN_ON_REQUEST = words(`
  compileValidationSchema getDecorator getValidationFunction setDecorator toString validateInput
  accepts charset charsets encoding encodings file files formData is isAuthenticated isMultipart
  isUnauthenticated jwtDecode jwtVerify language languages logIn logOut login logout parts
  saveRequestFiles type types unsignCookie`);
/**
 * Whether a package's plugin may be a check, so the AI is shown that it is there. Of Fastify's own
 * packages the names say so. Of others nobody knows.
 */
const mayCheck = (name: string) => !/^@fastify\//.test(name) || /auth|jwt|session|csrf|passport/.test(name);
/** These find routes in files or in a description by themselves, which cannot be followed. */
const FINDS_ROUTES = /(auto-?routes?|file-?routes?|openapi-glue|fastify-decorators|fastify-now)$/i;
const NOT_ADDED = "we could not find where it is added to the app";
const MAY_CHECK = "we could not follow it, and it may hold a check";

/** What runs before a route, or may do so: then `missing` says what of it we do not have. */
type Hook = { step: Step; missing?: Missing };
type Route = {
  steps: Step[];
  methods: string[];
  /** `undefined` when it could not be read. */
  url: string | undefined;
  raw: string;
  at: { file: Parsed; line: number };
  options?: Found;
};
/**
 * Something that adds to an app from another place. `isSame`: it adds to this very app, as with
 * fastify-plugin. Fastify ignores the prefix then, and so does `walk`.
 */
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
type Part = Found & { name: string };
type Plugin = { file: Parsed; fn: ts.FunctionLikeDeclaration; isSame: boolean };
/** One file of a folder that is loaded: a plugin, an object that is a route, or something else that may check. */
type Loaded = {
  plugin?: Plugin;
  route?: Found;
  hook?: Hook;
  /** Asked for when all is known: it may depend on where the plugin around it is registered. */
  prefix: () => string | undefined;
  folder: string;
  hooks: Plugin[];
};

/** The options of `@fastify/autoload` whose meaning is followed. */
const READ_OPTIONS = words(`
  dir options dirNameRoutePrefix autoHooks cascadeHooks overwriteHooks routeParams maxDepth
  encapsulate appendAutoPrefix forceESM`);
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
  /** The packages that are registered, by name. */
  private readonly packages: string[] = [];
  private readonly found: FastifyRoute[] = [];
  private readonly reached = new Set<ts.Node>();
  private readonly unknown = new Map<ts.Node, Missing[]>();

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
    const { found: routes, notes, decorators, handed } = this;
    return { routes, notes, decorators, handed, unknownIn: (file, code) => this.unknownIn(file, code) };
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
        if (!i) continue;
        this.hand(fn.node, { file: v.file, call, args: [] });
        return i;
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
        if (!p) continue;
        this.hand(maker.node, { file: v.file, call, args: [] });
        return p;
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
      const isRoute = object && this.has(object, "method");
      if (!plugin && !isRoute) {
        // Autoload too skips a file that gives nothing, or an object that is no route.
        if (!given || isObject) continue;
        const step: Step = { file, call, args: [] };
        const from = this.packageOf(given, module);
        const missing = { name: posix.basename(path), why: MAY_CHECK, file: module, at: given };
        if (from === undefined) {
          this.note(
            module,
            given,
            "We could not follow what this file gives. If it has routes, they are missing.",
          );
        }
        if (from !== undefined) this.packages.push(from.toLowerCase());
        if (from === undefined || mayCheck(from)) {
          out.push({ hook: { step, missing }, prefix: () => "", folder, hooks: [] });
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
      if (l.hook) app.hooks.push(l.hook);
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
      if (node) into.children.push({ node, step, prefix: l.prefix(), isSame });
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
    for (const { it: app, as: p } of this.handedOver(file, call, (raw) => this.instance(raw, file))) {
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
      app.hooks.push({ step: { file, call, args: args.slice(1) } });
      return;
    }
    if (name === "use") {
      app.hooks.push({ step: { file, call, args } });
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
    const args = [...call.arguments];
    const unread = (message: string) => {
      this.note(file, call, message);
      const name = first.getText(file.sf).slice(0, 60);
      app.hooks.push({ step: { file, call, args }, missing: { name, why: MAY_CHECK, file, at: first } });
    };
    if (this.isAutoload(first, file)) {
      const list = this.load(file, call);
      if (list) return this.useFolder(file, call, app, list);
      return unread(
        "We could not work out which plugins are loaded from a folder here. If they have routes, those are missing.",
      );
    }
    const p = this.plugin(first, file);
    if (!p) {
      const v = this.value(first, file);
      const from =
        this.packageOf(first, file) ??
        (v && ts.isExpression(v.node) ? this.packageOf(v.node, v.file) : undefined);
      if (from !== undefined) this.packages.push(from.toLowerCase(), ...this.namesFor(options, file));
      if (from === undefined) {
        unread("We could not follow what is registered here. If it has routes, they are missing.");
      } else if (FINDS_ROUTES.test(from)) {
        unread("This package looks for routes by itself, so those are missing.");
      } else if (mayCheck(from)) app.hooks.push({ step: { file, call, args } });
      return;
    }
    const node = p.fn.parameters[0];
    if (!node) return;
    const inline = contains(call, p.fn) ? p.fn.body : undefined;
    // Its options come along when the plugin uses them.
    const step: Step = { file, call, args: [], ...(inline && { leaveOut: inline }) };
    this.hand(p.fn, step, node);
    const prefix = !options ? "" : this.prefix(options, file);
    app.children.push({ node, step, prefix, isSame: p.isSame });
  }
  /** `github` in `register(oauth2, { name: "github" })`: a package may be told how to call what it adds. */
  private namesFor(options: ts.Expression | undefined, file: Parsed): string[] {
    const v = options && this.value(options, file);
    const parts = (v && this.parts(v)) ?? [];
    return parts.flatMap(({ file: f, node }) => {
      const text = ts.isPropertyAssignment(node) ? this.text(node.initializer, f) : undefined;
      return text ? [text.toLowerCase()] : [];
    });
  }
  /** The package that gives what is registered: `cors`, `cors()` and `fp(cors)`. */
  private packageOf(raw: ts.Expression, file: Parsed): string | undefined {
    const n = plain(raw);
    const o = this.origin(n, file) ?? (ts.isCallExpression(n) ? this.origin(n.expression, file) : undefined);
    if (o?.from === "fastify-plugin") {
      const [inner] = ts.isCallExpression(n) ? n.arguments : [];
      return inner && this.packageOf(inner, file);
    }
    return o && !this.modules.isOwn(file.path, o.from) ? o.from : undefined;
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
      else if (p.name && nameOf(p.name) === "prefix") out = this.textOf(v, "prefix");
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
    const at = this.has(v, "url") ? "url" : "path";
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
    if (o && this.has(o, "constraints")) {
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
    const missing: Missing[] = [];
    // Nearest first: if something has to be left out for its size, it is what is furthest away.
    for (const level of above) {
      for (const h of level.hooks) {
        if (!before.includes(h.step)) before.push(h.step);
        if (h.missing) missing.push(h.missing);
      }
      for (const s of level.way) if (!before.includes(s)) before.push(s);
    }
    const schema = o && this.schema(o);
    for (const method of r.methods) {
      if (this.found.some((f) => f.method === method && f.path === path)) continue; // Fastify refuses to start then
      const where = { file: file.path, line, rawPath: r.raw };
      this.found.push({ method, path, ...where, route: r.steps, before, missing, ...(schema && { schema }) });
    }
  }

  /** What `code` uses of the app or of a request, and nothing in the code adds: it may be a check. */
  private unknownIn(file: Parsed, code: ts.Node): Missing[] {
    const known = this.unknown.get(code);
    if (known) return known;
    const out: Missing[] = [];
    this.unknown.set(code, out);
    const say = (name: string, at: ts.Node) => out.push({ name, why: NOT_ADDED, file, at });
    const isKnown = (name: string) =>
      this.decorators.some((d) => d.name === name) || // or it is what `fastify-bcrypt` adds
      this.packages.some((p) => p.split(/[^a-z\d]+/).includes(name.toLowerCase()));
    const visit = (n: ts.Node) => {
      n.forEachChild(visit);
      if (ts.isPropertyAccessExpression(n)) {
        const name = n.name.text;
        const isCalled = ts.isCallExpression(n.parent) && n.parent.expression === n;
        const isUnknown =
          (!KNOWN_ON_APP.has(name) && this.isApp(n.expression, file)) ||
          (isCalled && !KNOWN_ON_REQUEST.has(name) && this.isGivenAs(REQUEST, n.expression));
        if (isUnknown && !isKnown(name)) say(n.getText(file.sf).slice(-60), n);
      }
      // const { authenticate } = app
      if (!ts.isVariableDeclaration(n) || !ts.isObjectBindingPattern(n.name) || !n.initializer) return;
      if (!this.isApp(n.initializer, file)) return;
      for (const e of n.name.elements) {
        const name = (e.propertyName ?? e.name).getText(file.sf);
        if (!KNOWN_ON_APP.has(name) && !isKnown(name)) say(`app.${name}`, e);
      }
    };
    visit(code);
    return out;
  }
  /** The app by its name, as `this` in a handler, or as `request.server`. */
  private isApp(raw: ts.Expression, file: Parsed): boolean {
    const n = plain(raw);
    if (this.instance(n, file)) return true;
    if (n.kind === ts.SyntaxKind.ThisKeyword) {
      const fn = ts.findAncestor(n, (a) => isFunction(a) && !ts.isArrowFunction(a));
      const [first] = fn && isFunction(fn) && !ts.isClassLike(fn.parent) ? fn.parameters : [];
      return first !== undefined && isOne(first, REQUEST);
    }
    if (ts.isPropertyAccessExpression(n)) {
      return n.name.text === "server" && this.isGivenAs(REQUEST_OR_REPLY, n.expression);
    }
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    if (!d) return false;
    if (ts.isVariableDeclaration(d) && ts.isIdentifier(d.name)) {
      const from = d.initializer; // const app = request.server
      return from !== undefined && (this.once(d, () => this.isApp(from, file)) ?? false);
    }
    // const { server } = request, and async ({ server }) => ...
    const e = ts.isVariableDeclaration(d)
      ? givenByName(d, n.getText())
      : ts.isBindingElement(d)
        ? d
        : undefined;
    if (!e || (e.propertyName ?? e.name).getText() !== "server") return false;
    const whole = e.parent.parent;
    if (ts.isParameter(whole)) return true;
    return whole.initializer !== undefined && this.isGivenAs(REQUEST, whole.initializer);
  }
  private isGivenAs(what: RegExp, raw: ts.Expression): boolean {
    const n = plain(raw);
    const d = ts.isIdentifier(n) ? this.lookup(n.text, n)?.node : undefined;
    return d !== undefined && ts.isParameter(d) && isOne(d, what);
  }

  // --- what a route asks for -----------------------------------------------------------------

  private schema(options: Found): Schema | undefined {
    if (!this.has(options, "schema")) return undefined;
    const out: Schema = { inputs: [], hasBody: false };
    const s = this.member(options, "schema");
    const parts = s && this.parts(s);
    if (!parts) return { ...out, hidden: spot(s ?? options) };
    for (const p of parts) {
      if (!/^(body|query(string)?)$/.test(p.name)) continue;
      const from = p.name === "body" ? ("body" as const) : ("query" as const);
      const v = this.settle(p);
      const read = v && this.shape(v);
      if (read) out.inputs.push(...read.map((i) => ({ ...i, from })));
      else out.hidden ??= spot(p);
      if (read && from === "body") out.hasBody = true;
    }
    return out;
  }

  /** The names in a JSON schema, a Zod object or a TypeBox object. Undefined when it is none of them. */
  private shape(v: Found): Omit<InSchema, "from">[] | undefined {
    if (ts.isCallExpression(v.node)) {
      // z.object({ ... }) and Type.Object({ ... })
      const name = calledMember(v.node)?.text ?? "";
      if (/^(strict|passthrough|loose|strip|describe|meta|openapi|refine|superRefine)$/.test(name)) {
        const on = this.value((v.node.expression as ts.PropertyAccessExpression).expression, v.file);
        return on && this.shape(on);
      }
      const [first] = v.node.arguments;
      const o = first && /^(strict|loose)?object$/i.test(name) ? this.value(first, v.file) : undefined;
      return (
        o &&
        this.parts(o)?.map((p) => ({
          name: p.name,
          required: !this.mayBeLeftOut(this.settle(p)),
          ...spot(p),
        }))
      );
    }
    const own = this.parts(v);
    if (!own || own.some((p) => /^(\$ref|allOf|anyOf|oneOf|if)$/.test(p.name))) return undefined;
    const [properties, required] = ["properties", "required"].map((n) => own.find((p) => p.name === n));
    // Before version 5 the word `properties` could be left out.
    const isShort = !properties && !required && !own.some((p) => p.name === "type");
    const all = properties ? this.settle(properties) : isShort ? v : undefined;
    const parts = all && this.parts(all);
    const r = required && this.settle(required);
    const list = r && ts.isArrayLiteralExpression(r.node) ? [...r.node.elements] : undefined;
    const names = list?.map((e) => this.text(e, (r as Found).file)) ?? [];
    if (!parts || (required && !list) || names.includes(undefined)) return undefined;
    // A name may be required without a word on what it is.
    const others = (names as string[]).filter((n) => !parts.some((p) => p.name === n));
    return [
      ...parts.map((p) => ({ name: p.name, required: names.includes(p.name), ...spot(p) })),
      ...others.map((name) => ({ name, required: true, ...spot(r as Found) })),
    ];
  }
  /** Zod and TypeBox: `z.string().optional()` and `Type.Optional(...)`. What is inside it does not count. */
  private mayBeLeftOut(v: Found | undefined): boolean {
    if (!v || !ts.isCallExpression(v.node)) return false;
    const e = v.node.expression;
    const name = (ts.isPropertyAccessExpression(e) ? e.name : e).getText();
    if (/^(optional|nullish|default|catch)$/i.test(name)) return true;
    return ts.isPropertyAccessExpression(e) && this.mayBeLeftOut(this.value(e.expression, v.file));
  }

  // --- the parts of an object ----------------------------------------------------------------

  /** Whether it has this part, also through `...another`. */
  private has({ file, node }: Found, name: string): boolean {
    if (!ts.isObjectLiteralExpression(node)) return false;
    return node.properties.some((p) => {
      if (!ts.isSpreadAssignment(p)) return p.name !== undefined && nameOf(p.name) === name;
      const rest = this.value(p.expression, file);
      return rest !== undefined && (this.once(p, () => this.has(rest, name)) ?? false);
    });
  }
  /** All of them, also those from `...another`. Undefined when one of them cannot be followed. */
  private parts({ file, node }: Found): Part[] | undefined {
    if (!ts.isObjectLiteralExpression(node)) return undefined;
    const out = new Map<string, Part>(); // the last one wins, as it does when the code runs
    for (const p of node.properties) {
      if (ts.isSpreadAssignment(p)) {
        const rest = this.value(p.expression, file);
        const inner = rest && this.once(p, () => this.parts(rest));
        if (!inner) return undefined;
        for (const x of inner) out.set(x.name, x);
      } else if (!p.name || ts.isComputedPropertyName(p.name)) return undefined;
      else out.set(nameOf(p.name), { file, node: p, name: nameOf(p.name) });
    }
    return [...out.values()];
  }
}

/** By the name everybody uses, or by its type. */
const REQUEST = /^_?req(uest)?$|^FastifyRequest\b/i;
const REQUEST_OR_REPLY = /^_?(req(uest)?|rep(ly)?|res)$|^Fastify(Request|Reply)\b/i;
const isOne = (p: ts.ParameterDeclaration, of: RegExp) =>
  of.test(p.name.getText()) || of.test(p.type?.getText() ?? "");

const spot = ({ node }: Found) => {
  const sf = node.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
};
const contains = (outer: ts.Node, inner: ts.Node) =>
  outer.getSourceFile() === inner.getSourceFile() && outer.pos <= inner.pos && inner.end <= outer.end;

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

const NOTHING: FastifyApp = {
  routes: [],
  notes: [],
  decorators: [],
  handed: new Map(),
  unknownIn: () => [],
};
const read = new WeakMap<readonly EvidenceFile[], FastifyApp>();
export function fastifyApp(files: readonly EvidenceFile[]): FastifyApp {
  let app = read.get(files);
  if (!app) {
    const isFastify = files.some((f) => IS_CODE.test(f.path) && f.text && USES_FASTIFY.test(f.text));
    app = isFastify ? new Reader(files).read() : NOTHING;
    read.set(files, app);
  }
  return app;
}
