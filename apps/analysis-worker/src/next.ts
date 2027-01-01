/**
 * Finds the routes of a Next.js app, by parsing. Nothing is imported or run.
 *
 * In Next the address is where the file is. `app/api/orders/[id]/route.ts` answers `/api/orders/{id}`,
 * with one exported function for each method. In the older kind, `pages/api/orders/[id].ts`, one function
 * gets every method, and `next-methods.ts` finds out which of them it answers.
 *
 * What may check a request before that: the functions a route is wrapped in, which are in its own code,
 * and the one file for the whole app, `middleware.ts` or `proxy.ts`, when its `matcher` is met.
 *
 * As for the other frameworks, what cannot be followed is never guessed and never dropped in silence: it
 * becomes a note for the developer, and what may hold a check says so at every route.
 *
 * Known limits: `rewrites` and `redirects` in `next.config`, routes in `.jsx` files, one file for many
 * addresses (`[...slug]`), what a package like tRPC or `next-connect` looks up, and Server Actions. All but
 * the first are reported.
 */
import { posix } from "node:path";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { declared, type Imported, type Parsed, parse } from "./modules.js";
import { appAddress, mayRunFor, type NoAddress, pagesAddress, withSlash } from "./next-address.js";
import { type Answer, NextMethods, type Said } from "./next-methods.js";
import { type Handler, METHODS } from "./next-request.js";
import { cutsIn } from "./picker.js";
import type { Named } from "./shapes.js";
import {
  ABOUT_PERSON,
  type AppRoute,
  contains,
  holderOf,
  IS_CODE,
  IS_TEST,
  isFunction,
  lineOf,
  MAY_CHECK,
  type Missing,
  nameOf,
  plain,
  type RouteNote,
  returned,
  type Step,
} from "./values.js";

export type NextRoute = AppRoute & {
  /** What may be a check, and whose code we do not have. */
  missing: Missing[];
  /** What of its code is never done for this method. */
  never: ReadonlySet<ts.Node>;
  /** The names of the functions that get the request, for the picker. */
  near: ReadonlyMap<ts.Node, number>;
  /** What the developer is told at this one tool. */
  said: RouteNote[];
  asks: Asks;
};
/** What the reader of a route's inputs asks about the code. */
export type Asks = {
  isRequest(n: ts.Expression): boolean;
  /** Whether a parameter is given the request, or something that has it in it. */
  isGiven(n: ts.Node): boolean;
  valueOf(n: ts.Expression): ts.Node | undefined;
  /** The names in a schema. Undefined when it is none, or one that we cannot read. */
  namesIn(n: ts.Expression): Named[] | undefined;
  isMethod(n: ts.Expression): boolean;
  /** Whether a condition is met for the method of this route. Undefined when that is not only up to the method. */
  isMet(n: ts.Expression): boolean | undefined;
  /** The calls that its handler is given to: `withUser(handler)`. */
  around: readonly ts.CallExpression[];
  /** The names in its address. The older kind of route finds them in `req.query`. */
  inQuery: readonly string[];
};
export type NextApp = {
  routes: NextRoute[];
  notes: RouteNote[];
  /**
   * Whether a file belongs to an app of Next that has routes. Only folders say what an address is there, so code
   * in it that compares one asks about somebody else's. The app's own server is the exception.
   */
  isInside(path: string): boolean;
};

/** A folder with an app of Next in it. */
type Place = {
  dir: string;
  /** Where its routes are, in the newer kind and in the older one. */
  app?: string;
  pages?: string;
  /** What the name of a route's file may end with: `.ts`, or `.api.ts` when the app says so. */
  endings: string[];
  start: Start;
  hasSlash: boolean;
  checks: { steps: Step[]; to: Matchers; near: ReadonlyMap<ts.Node, number> }[];
  missing: Missing[];
};
/** What is in front of every address. `by`: a setting can change it. */
type Start = { text?: string; by?: string; file?: Parsed; at?: ts.Node };
/** The addresses that `middleware.ts` runs for. Undefined when it runs for all of them, or may do so. */
type Matchers = string[] | undefined;
/** What a file exports under a name: where its own line says so, and the lines that lead to what it is. */
type Export = { file: Parsed; node: ts.Node; name?: string; at: ts.Node; lines: Step[]; isLost?: boolean };
type File = { file: Parsed; path: string; raw: string; isPages: boolean };

const ENDINGS = ["tsx", "ts", "jsx", "js"];
/** What gets the request and looks up by itself what to do with it. */
const HANDS_ON =
  /^(@trpc\/server|@apollo\/server|apollo-server|@as-integrations\/|graphql-(yoga|http)|@graphql-yoga\/|@orpc\/server|@ts-rest\/|next-connect$|(@?hono|elysia)(\/|$))/;

class Reader extends NextMethods {
  private readonly found: NextRoute[] = [];

  read(all: readonly EvidenceFile[]): NextApp {
    const places = this.placesIn(all);
    const apps = places.filter((p) => {
      const before = this.found.length;
      this.place(p, all);
      return this.found.length > before;
    });
    const last = apps.length > 1 ? this.found.at(-1) : undefined;
    if (last) this.say(last.file, manyApps(apps.map((p) => p.dir)));
    this.actions(places, all);
    const servers = apps.flatMap((p) => p.missing).filter((m) => m.why === OWN_SERVER);
    const isInside = (path: string) =>
      apps.some((p) => isUnder(p.dir, path)) && !servers.some((m) => m.file.path === path);
    return { routes: this.found, notes: this.notes, isInside };
  }
  /** Functions that only the app's own pages can call. Told once, because a big app has hundreds of them. */
  private actions(places: readonly Place[], all: readonly EvidenceFile[]) {
    const own = all.filter(
      (f) =>
        IS_CODE.test(f.path) &&
        !IS_TEST.test(f.path) &&
        /^[ \t]*(["'])use server\1[ \t;]*$/m.test(f.text ?? "") &&
        places.some((p) => isUnder(p.dir, f.path)),
    );
    if (own[0]) this.say(own[0].path, serverActions(own.length));
  }
  /** About a file as a whole. */
  private say(file: string, message: string) {
    this.notes.push({ file, line: 1, message });
  }

  // --- the apps ---------------------------------------------------------------------------------

  private placesIn(all: readonly EvidenceFile[]): Place[] {
    const dirs = new Map<string, string | undefined>();
    for (const f of all) {
      const [dir, name] = [posix.dirname(f.path), posix.basename(f.path)];
      if (IS_TEST.test(`${dir}/`)) continue; // an app that is only there to be tested
      const version = name === "package.json" ? versionIn(f) : undefined;
      if (version !== undefined) dirs.set(dir, version);
      else if (/^next\.config\.\w+$/.test(name) && !dirs.has(dir)) dirs.set(dir, undefined);
    }
    const has = (dir: string) => all.some((f) => f.path.startsWith(`${dir}/`));
    return [...dirs].flatMap(([dir, version]) => {
      const at = (name: string) => [posix.join(dir, name), posix.join(dir, "src", name)].find((d) => has(d));
      const [app, pages] = [at("app"), at("pages")];
      if (!app && !pages) return [];
      const config = this.configIn(dir, all);
      const p: Place = {
        dir,
        ...(app && { app }),
        ...(pages && { pages }),
        ...config,
        checks: [],
        missing: [],
      };
      this.middleware(p, all, version);
      this.ownServer(p);
      return [p];
    });
  }

  private place(p: Place, all: readonly EvidenceFile[]) {
    const files: File[] = [];
    for (const f of all) {
      const route = this.addressOf(p, f.path);
      if (!route) continue;
      const { address, raw, isPages } = route;
      if (typeof address !== "string") {
        const message = NO_ADDRESS[address.why];
        if (message) this.say(f.path, message);
      } else if (f.text === undefined) this.say(f.path, /\.jsx$/.test(f.path) ? NOT_JSX : UNSAFE);
      else files.push({ file: parse(f), path: address, raw, isPages });
    }
    if (files.length === 0) return;
    const { start } = p;
    if (start.text === undefined && start.file && start.at) return this.note(start.file, start.at, NO_START);
    if (start.by && start.file && start.at) {
      this.note(
        start.file,
        start.at,
        `The setting ${start.by} can put something else in front of every address. ${start.text ? `Without it that is "${start.text}", as here.` : "The addresses here are without it."}`,
      );
    }
    for (const f of files) {
      if (f.isPages) this.older(p, f);
      else this.newer(p, f);
    }
  }
  /** The address of a route's file, or why it has none. Undefined when it is no route. */
  private addressOf(p: Place, path: string) {
    const under = (dir: string | undefined) =>
      dir && path.startsWith(`${dir}/`) ? path.slice(dir.length + 1).split("/") : undefined;
    const ending = p.endings.find((e) => path.endsWith(`.${e}`));
    if (!ending) return undefined;
    const bare = (name: string) => name.slice(0, -ending.length - 1);
    const app = under(p.app);
    if (app) {
      const folders = app.slice(0, -1);
      if (bare(app.at(-1) ?? "") !== "route") return undefined;
      return { address: appAddress(folders), raw: `/${folders.join("/")}`, isPages: false };
    }
    const pages = under(p.pages);
    if (!pages || /(^|\/)__(tests|mocks|e2e)__\/|\.(test|spec|d)\.\w+$/.test(path)) return undefined;
    const parts = [...pages.slice(0, -1), bare(pages.at(-1) ?? "")];
    return parts[0] === "api"
      ? { address: pagesAddress(parts), raw: `/${parts.join("/")}`, isPages: true }
      : undefined;
  }

  // --- next.config ------------------------------------------------------------------------------

  private configIn(dir: string, all: readonly EvidenceFile[]): Pick<Place, "start" | "endings" | "hasSlash"> {
    const out = { start: { text: "" } as Start, endings: ENDINGS, hasSlash: false };
    const config = all.find(
      (f) => posix.dirname(f.path) === dir && /^next\.config\.\w+$/.test(posix.basename(f.path)),
    );
    if (config?.text === undefined) return out;
    const visit = (file: Parsed) => (n: ts.Node) => {
      const set = setsOption(n);
      if (set?.name === "basePath") out.start = this.startFrom(set.to, n, file);
      if (set?.name === "trailingSlash") out.hasSlash = plain(set.to).kind === ts.SyntaxKind.TrueKeyword;
      if (set?.name === "pageExtensions") {
        const list = this.value(set.to, file);
        const names =
          list && ts.isArrayLiteralExpression(list.node)
            ? list.node.elements.map((e) => this.text(e, list.file))
            : [];
        const known = names.filter((t) => t !== undefined);
        // The longest first: `api.ts` is not only `ts`.
        if (known.length > 0) out.endings = known.sort((a, b) => b.length - a.length);
      }
      n.forEachChild(visit(file));
    };
    const own = parse(config);
    const others = own.sf.statements.filter(ts.isImportDeclaration).flatMap((i) => {
      const from = ts.isStringLiteral(i.moduleSpecifier) ? i.moduleSpecifier.text : "";
      const target = this.modules.locate(config.path, from);
      return target?.text !== undefined && IS_CODE.test(target.path) ? [parse(target)] : [];
    });
    for (const file of [...others, own]) visit(file)(file.sf);
    return out;
  }
  private startFrom(raw: ts.Expression, at: ts.Node, file: Parsed): Start {
    const text = this.text(raw, file);
    if (text !== undefined) return { text: text.replace(/\/+$/, "") };
    const usual = this.usual(raw, file);
    if (!usual?.by || (usual.is && typeof usual.is !== "string")) return { file, at };
    return { text: String(usual.is || "").replace(/\/+$/, ""), by: usual.by, file, at };
  }
  /** What something is when no setting is there: `process.env.BASE || "/shop"`. Undefined when that is not known. */
  private usual(
    raw: ts.Expression,
    file: Parsed,
  ): { is: string | boolean | undefined; by?: string } | undefined {
    const n = plain(raw);
    const text = this.text(n, file);
    if (text !== undefined) return { is: text };
    if (/^(undefined|null|false)$/.test(n.getText())) return { is: undefined };
    if (n.kind === ts.SyntaxKind.TrueKeyword) return { is: true };
    const setting = /^(?:process\.)?env\.(\w+)$/.exec(n.getText())?.[1];
    if (setting) return { is: undefined, by: setting };
    if (ts.isIdentifier(n)) {
      const d = this.lookup(n.text, n)?.node;
      const from = d && ts.isVariableDeclaration(d) ? d.initializer : undefined;
      return from && this.once(from, () => this.usual(from, file));
    }
    if (ts.isConditionalExpression(n)) {
      const on = this.usual(n.condition, file);
      const then = on && this.usual(on.is ? n.whenTrue : n.whenFalse, file);
      return then && { is: then.is, by: on.by ?? then.by };
    }
    if (!ts.isBinaryExpression(n)) return undefined;
    const sign = n.operatorToken.getText();
    const [a, b] = [this.usual(n.left, file), this.usual(n.right, file)];
    if (!a || !b) return undefined;
    const by = a.by ?? b.by;
    if (sign === "||" || sign === "??") return { is: a.is || b.is, ...(by && { by }) };
    if (sign === "&&") return { is: a.is && b.is, ...(by && { by }) };
    return /^[!=]==?$/.test(sign)
      ? { is: (a.is === b.is) !== sign.startsWith("!"), ...(by && { by }) }
      : undefined;
  }

  // --- what runs before every route ---------------------------------------------------------------

  /** `middleware.ts`, or `proxy.ts` since version 16. It only counts beside the folder with the routes. */
  private middleware(p: Place, all: readonly EvidenceFile[], version: string | undefined) {
    const beside = posix.dirname(p.pages ?? p.app ?? p.dir);
    const isOld = Number(/\d+/.exec(version ?? "")?.[0] ?? 16) < 16;
    for (const name of isOld ? ["middleware"] : ["middleware", "proxy"]) {
      const f = all.find((x) => p.endings.some((e) => x.path === posix.join(beside, `${name}.${e}`)));
      if (!f) continue;
      if (f.text === undefined) {
        this.say(
          f.path,
          "This runs before the routes and could not be read, so nobody can see here what it checks.",
        );
        continue;
      }
      const file = parse(f);
      const own = this.exportOf(file, name) ?? this.exportOf(file, "default");
      const config = this.exportOf(file, "config");
      if (!own || own.isLost)
        p.missing.push({ name, why: MAY_CHECK, file, at: own?.at ?? file.sf.statements[0] ?? file.sf });
      if (!own) continue;
      const handlers = this.handlersOf(own);
      const code = [...own.lines, ...this.ownSteps(own, handlers)];
      const isAbout = code.some((s) => ABOUT_PERSON.test(s.call.getText()));
      const how = isAbout ? { isApart: true as const } : { isLast: true as const };
      const steps = code.map((s): Step => ({ ...s, ...how }));
      if (config)
        steps.push({ file: config.file, call: pieceOf(config.node), args: [], isAlone: true, ...how });
      this.trace(handlers);
      const { near } = this.course(handlers, this.saidIn(handlers), "");
      p.checks.push({ steps, to: config && this.matchers(config), near });
    }
  }
  private matchers(config: Export): Matchers {
    const whole = this.settle({ file: config.file, node: config.node, name: "config" });
    const to = whole && this.member(whole, "matcher");
    if (!to) return undefined;
    const one = (raw: ts.Expression, file: Parsed): string | undefined => {
      const v = this.value(raw, file);
      // { source: "/api/:path*", has: [...] }: it may be met, and that is all we need to know.
      return v && ts.isObjectLiteralExpression(v.node) ? this.textOf(v, "source") : this.text(raw, file);
    };
    const list = ts.isArrayLiteralExpression(to.node)
      ? to.node.elements
      : ts.isExpression(to.node)
        ? [to.node]
        : [];
    const out = list.map((e) => one(e, to.file));
    return out.includes(undefined) ? undefined : (out as string[]);
  }
  /** `next({ dev })` in the app's own server. What that does first is not in Next's files. */
  private ownServer(p: Place) {
    for (const file of this.files) {
      if (!isUnder(p.dir, file.path)) continue;
      const visit = (n: ts.Node): boolean | undefined => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
          if (this.origin(n.expression, file)?.from === "next") {
            p.missing.push({ name: posix.basename(file.path), why: OWN_SERVER, file, at: n });
            return true;
          }
        }
        return ts.forEachChild(n, visit);
      };
      visit(file.sf);
    }
  }

  // --- exports ------------------------------------------------------------------------------------

  /** Only what is really exported. Next does not see a `GET` that is only in the file. */
  private exportOf(file: Parsed, name: string, seen = new Set<Parsed>()): Export | undefined {
    if (seen.has(file)) return undefined;
    seen.add(file);
    let passed: Export | undefined;
    for (const st of file.sf.statements) {
      const marks = (ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined)?.map((m) => m.kind) ?? [];
      const isDefault = marks.includes(ts.SyntaxKind.DefaultKeyword);
      const isNamed =
        marks.includes(ts.SyntaxKind.ExportKeyword) && !isDefault && declared(st).includes(name);
      if (isNamed || (isDefault && name === "default")) return { file, node: st, name, at: st, lines: [] };
      const line: Step = { file, call: st, args: [] };
      if (name === "default" && ts.isExportAssignment(st))
        return { file, node: st.expression, at: st, lines: [line] };
      if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression)) {
        const { left, right } = st.expression;
        const to = left.getText().replace(/^module\.exports$/, "exports.default");
        if (to === `exports.${name}`) return { file, node: right, at: st, lines: [line] };
      }
      if (!ts.isExportDeclaration(st) || st.isTypeOnly) continue;
      const from =
        st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : undefined;
      if (!st.exportClause) {
        const there = from === undefined ? undefined : this.exportFrom(file, line, st, { from, name }, seen);
        if (name !== "default" && there && !there.isLost) passed ??= there;
      } else if (ts.isNamedExports(st.exportClause)) {
        const e = st.exportClause.elements.find((x) => x.name.text === name);
        if (!e) continue;
        const inner = (e.propertyName ?? e.name).text;
        const d = from === undefined ? this.lookup(inner, e) : { imported: { from, name: inner } };
        if (d?.imported) return this.exportFrom(file, line, e, d.imported, seen);
        return {
          file,
          node: d?.node ?? e,
          name: inner,
          at: e,
          lines: [line],
          ...(!d?.node && { isLost: true }),
        };
      }
    }
    return passed;
  }
  private exportFrom(file: Parsed, line: Step, at: ts.Node, of: Imported, seen: Set<Parsed>): Export {
    const target = this.modules.locate(file.path, of.from);
    const isRead = target?.text !== undefined && IS_CODE.test(target.path);
    const there = isRead ? this.exportOf(parse(target), of.name ?? "default", seen) : undefined;
    if (there) return { ...there, at, lines: [line, ...there.lines] };
    return { file, node: at, at, lines: [line], isLost: this.modules.isOwn(file.path, of.from) };
  }
  private handlersOf(e: Export): Handler[] {
    const { file, node, name } = e;
    const v = ts.isExpression(node) ? { file, node } : this.settle({ file, node, name });
    const found = v ? this.handlersIn(v.node, v.file) : [];
    if (found.length > 0) return found;
    // export const { POST } = serve(async (context) => ...)
    const d = ts.isVariableDeclaration(node)
      ? node
      : ts.isVariableStatement(node)
        ? node.declarationList.declarations[0]
        : undefined;
    return d?.initializer ? this.handlersIn(d.initializer, file) : [];
  }
  /** The code that an export stands for, and that of the functions that get the request in the end. */
  private ownSteps(e: Export, handlers: readonly Handler[]): Step[] {
    const out: Step[] = [];
    const isIn = (n: ts.Node) => [...e.lines, ...out].some((s) => contains(s.call, n));
    if (!e.isLost && !isIn(e.node)) out.push({ file: e.file, call: pieceOf(e.node), args: [] });
    for (const h of handlers) {
      if (!h.isAround && !isIn(h.fn)) out.push({ file: h.file, call: pieceOf(h.fn), args: [] });
    }
    return out;
  }

  // --- routes -------------------------------------------------------------------------------------

  /** `app/.../route.ts`: each method has a function of its own. */
  private newer(p: Place, f: File) {
    let isAny = false;
    for (const method of METHODS) {
      const e = this.exportOf(f.file, method);
      if (!e) continue;
      isAny = true;
      const handlers = this.handlersOf(e);
      this.trace(handlers);
      if (this.isHandedOn(e, handlers)) this.note(f.file, e.at, HANDED_ON);
      else this.route(p, f, e, handlers, this.saidIn(handlers), { method });
    }
    if (!isAny) this.note(f.file, f.file.sf.statements[0] ?? f.file.sf, NO_METHOD);
  }
  /** `pages/api/...`: one function for all methods. */
  private older(p: Place, f: File) {
    const e = this.exportOf(f.file, "default");
    if (!e) return this.note(f.file, f.file.sf.statements[0] ?? f.file.sf, NO_METHOD);
    const handlers = this.handlersOf(e);
    this.trace(handlers);
    const said = this.saidIn(handlers);
    if (this.isHandedOn(e, handlers)) return this.note(f.file, e.at, HANDED_ON);
    const { answers, unclear } = this.answersOf(handlers, said, this.listedIn(e.node, e.file, handlers));
    for (const a of answers) this.route(p, f, e, handlers, said, a);
    if (unclear) this.note(f.file, e.at, UNCLEAR[unclear]);
  }
  private route(
    p: Place,
    f: File,
    e: Export,
    handlers: Handler[],
    said: Said,
    { method, by = [], isGuess }: Answer,
  ) {
    const { file } = f;
    const { never, near } = this.course(handlers, said, method);
    // The first place where the code names the method, but for what is left out of the code that is sent for
    // it, as `if (req.method !== "POST") return no();` is.
    const cuts = cutsIn(file.sf, never);
    const isShown = (n: ts.Node) => !cuts.some(([from, to]) => from <= n.getStart() && n.end <= to);
    const at = by.find((w) => w.file === file && isShown(w.at))?.at ?? e.at;
    const mine = handlers.filter((h) => !h.verb || h.verb === method);
    const start = p.start.text ?? "";
    const asked = p.hasSlash ? withSlash(f.path) : f.path; // a matcher is about what is asked for, slash and all
    const path = start + asked;
    const same = this.found.find((r) => r.method === method && bare(r.path) === bare(path));
    if (same) {
      return this.note(
        file,
        at,
        `This has the same address as a route in ${same.file}, so only that one is listed.`,
      );
    }
    const checks = p.checks.filter(({ to }) => !to || to.some((m) => mayRunFor(m, asked)));
    const line = lineOf(file, at);
    this.found.push({
      method,
      path: path || "/",
      rawPath: f.raw,
      file: file.path,
      line,
      route: [...e.lines, ...this.ownSteps(e, mine)],
      before: checks.flatMap((c) => c.steps),
      missing: [...p.missing],
      never,
      near: new Map([...checks.flatMap((c) => [...c.near]), ...near]),
      said: isGuess
        ? [
            {
              file: file.path,
              line,
              message: `Your code does not say which method this is for, so we took ${method}.`,
            },
          ]
        : [],
      asks: this.asksFor(f, mine, method),
    });
  }
  private asksFor(f: File, handlers: readonly Handler[], method: string): Asks {
    return {
      isRequest: (n) => this.isRequest(n),
      isGiven: (n) => this.requests.has(n),
      valueOf: (n) => this.value(n, this.fileOf(n))?.node,
      namesIn: (n) => this.made(n, this.fileOf(n)),
      isMethod: (n) => this.isMethod(n),
      isMet: (n) => this.holds(n, this.fileOf(n), method),
      around: [...new Set(handlers.flatMap((h) => (h.isAround ? [] : (h.within ?? []))))],
      inQuery: f.isPages ? [...f.raw.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1] as string) : [],
    };
  }
  /** Whether a package gets the request and finds out by itself what is asked: tRPC, GraphQL, a router. */
  private isHandedOn(e: Export, handlers: readonly Handler[]): boolean {
    const isOne = (root: ts.Node, file: Parsed) => {
      const visit = (n: ts.Node): boolean | undefined =>
        (ts.isCallExpression(n) &&
          (HANDS_ON.test(this.origin(n.expression, file)?.from ?? "") ||
            // router.run(req). One that is not given the request may only be asked for something.
            (n.arguments.some((a) => this.isRequest(a)) && this.isRouter(n, file)))) ||
        ts.forEachChild(n, visit);
      return visit(root) ?? false;
    };
    return (
      (ts.isExpression(e.node) && this.isRouter(e.node, e.file)) ||
      isOne(pieceOf(e.node), e.file) ||
      handlers.some((h) => h.fn.body && isOne(h.fn.body, h.file))
    );
  }
  /** `router`, `router.handler()` and `wrap().use(list)`, where such a package makes the `router`. */
  private isRouter(raw: ts.Expression, file: Parsed): boolean {
    let n = plain(raw);
    while (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isPropertyAccessExpression(n))
      n = plain(n.expression);
    if (HANDS_ON.test(this.origin(n, file)?.from ?? "")) return true;
    const v = this.value(n, file);
    const from = v && isFunction(v.node) ? returned(v.node)[0] : v?.node;
    return (
      (v && from && ts.isExpression(from) && this.once(from, () => this.isRouter(from, v.file))) ?? false
    );
  }
}

const isUnder = (dir: string, path: string) => dir === "." || path.startsWith(`${dir}/`);
/** `/orders/{id}` and `/orders/{orderId}` are one address. */
const bare = (path: string) => path.replace(/\{[^}]*\}/g, "{}");

/** What version of Next a `package.json` asks for. Undefined when it does not. */
function versionIn(f: EvidenceFile): string | undefined {
  type Lists = Partial<Record<"dependencies" | "devDependencies", Record<string, unknown>>> | null;
  let read: Lists;
  try {
    read = JSON.parse(f.text ?? "") as Lists;
  } catch {
    return undefined;
  }
  const version = read?.dependencies?.next ?? read?.devDependencies?.next;
  return version === undefined ? undefined : String(version);
}

/** `basePath: "/shop"` of the whole app, and `config.basePath = "/shop"`. A redirect has one of its own. */
function setsOption(n: ts.Node): { name: string; to: ts.Expression } | undefined {
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return ts.isPropertyAccessExpression(n.left) ? { name: n.left.name.text, to: n.right } : undefined;
  }
  if (!ts.isPropertyAssignment(n) && !ts.isShorthandPropertyAssignment(n)) return undefined;
  const holder = holderOf(n.parent);
  if (ts.isPropertyAssignment(holder) || ts.isArrayLiteralExpression(holder)) return undefined;
  return { name: nameOf(n.name), to: ts.isPropertyAssignment(n) ? n.initializer : n.name };
}

/** What a function is written in and belongs to it: its statement, or only the member of a class or an object. */
function pieceOf(n: ts.Node): ts.Node {
  let at = n;
  for (; !ts.isSourceFile(at) && !ts.isSourceFile(at.parent); at = at.parent) {
    const { parent } = at;
    if (ts.isClassLike(parent)) return at;
    const isOne = (p: ts.Node) =>
      ts.isMethodDeclaration(p) || (ts.isPropertyAssignment(p) && isFunction(p.initializer));
    if (ts.isObjectLiteralExpression(parent) && parent.properties.filter(isOne).length > 1) return at;
  }
  return at;
}

const NO_START =
  "The start that all addresses share is worked out while the program runs, so the routes are missing.";
const NO_METHOD = "We could not see which methods this file answers, so its routes are missing.";
const NOT_JSX = "Gatehouse does not read .jsx files, so the routes in this one are missing.";
const UNSAFE = "This file could not be read safely, so its routes are missing.";
const HANDED_ON =
  "This hands every call on to a package that looks up what to do, such as tRPC, GraphQL or next-connect. Gatehouse cannot read that yet.";
const serverActions = (files: number) =>
  `${files === 1 ? "This file has" : `${files} files, such as this one, have`} Server Actions. Only your app's own pages can call those, so they are not listed. What a tool should do needs a route of its own.`;
const manyApps = (dirs: readonly string[]) =>
  `There are ${dirs.length} Next.js apps here (${dirs.join(", ")}), and a project in Gatehouse is for one. Choose the folder of one app, then analyze again.`;
const OWN_SERVER = "this app has a server of its own, which may hold a check or change the addresses";
const UNCLEAR = {
  unread: NO_METHOD,
  unsaid:
    "Your code does not say which method this is for, and it may change something. Check req.method in it, then analyze again.",
  others: "This also answers other methods, and your code does not say which, so they are not listed.",
};
const NO_ADDRESS: Record<NoAddress["why"], string | undefined> = {
  private: undefined,
  many: "This one file answers every address that starts like this, so it is not listed.",
  intercepts: "This address only counts inside the app's own pages, so it is not listed.",
  odd: "This address is a pattern that Gatehouse cannot call, so it is not listed.",
};

const NOTHING: NextApp = { routes: [], notes: [], isInside: () => false };
const known = new WeakMap<readonly EvidenceFile[], NextApp>();
export function nextApp(files: readonly EvidenceFile[]): NextApp {
  let app = known.get(files);
  if (!app) {
    const isNext = files.some(
      (f) =>
        /(^|\/)next\.config\.\w+$/.test(f.path) ||
        (/(^|\/)package\.json$/.test(f.path) && versionIn(f) !== undefined),
    );
    app = isNext ? new Reader(files).read(files) : NOTHING;
    known.set(files, app);
  }
  return app;
}
