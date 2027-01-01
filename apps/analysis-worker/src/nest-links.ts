/**
 * What a piece of a NestJS app uses without naming where it is.
 *
 * Nest puts an app together while it starts, so the code of a check is often not named where it is
 * used: a class asks for `ORDERS` and a module says what that is, a guard is only called "jwt", and a
 * command is carried out by whichever class says that it handles it. Each of these is looked up here in
 * the whole app. One that nothing answers to is missing, and the AI and the developer are told.
 *
 * It also says which class a member belongs to, in `this.orders.close(id)`. Every class of an app has a
 * `create` or a `find`, and by its name alone each of them would be sent.
 *
 * Known limits: what an event sets off (`@OnEvent`, a queue) is not followed.
 */
import ts from "typescript";
import type { Parsed } from "./modules.js";
import { type Class, extendedBy, Parts } from "./nest-parts.js";
import {
  constructorOf,
  isFunction,
  type Linked,
  type Missing,
  nameOf,
  plain,
  returned,
  type Step,
} from "./values.js";

/** What Nest calls by itself on a guard, a pipe, an interceptor or middleware. */
export const CALLED_BY_NEST = [
  "canActivate",
  "use",
  "intercept",
  "transform",
  "handleRequest",
  "getRequest",
  "getAuthenticateOptions",
];
/** Packages that every NestJS app uses. A line that imports from them says nothing about this one. */
export const KNOWN_TO_ALL =
  /^(@nestjs\/(common|core|config|cqrs|mapped-types|platform-\w+|swagger|typeorm|mongoose)(\/.*)?|rxjs(\/.*)?|class-(transformer|validator)|express|fastify)$/;

/** What a class asks for: another class, or a name that a module gives a meaning. */
type Token = { raw: ts.Expression; file: Parsed };
type Provider = { file: Parsed; node: ts.ObjectLiteralExpression; token: Token };
type Gathered = {
  steps: Step[];
  missing: Missing[];
  of: Map<ts.Node, readonly ts.Node[]>;
  docs: Set<ts.Node>;
};
/** Which classes a member with this name can be of, for something of which it is known what it is. */
type Classes = (name: string) => readonly ts.Node[];
const NONE: Classes = () => [];

export class NestLinks extends Parts {
  private allProviders: Provider[] | undefined;
  private allClasses: Class[] | undefined;
  /** Classes above and below each other. `unknown`: something else stands in for it, and we cannot say what. */
  private kin:
    | { above: Map<ts.Node, ts.Node[]>; below: Map<ts.Node, ts.Node[]>; unknown: Set<ts.Node> }
    | undefined;
  private readonly known = new WeakMap<ts.Node, Linked>();

  protected linksOf(file: Parsed, code: ts.Node): Linked {
    const known = this.known.get(code);
    if (known) return known;
    const out: Gathered = { steps: [], missing: [], of: new Map(), docs: new Set() };
    const visit = (n: ts.Node) => {
      this.docsOn(n, file, out);
      if ((ts.isParameter(n) && ts.isConstructorDeclaration(n.parent)) || ts.isPropertyDeclaration(n)) {
        this.injected(n, file, out);
      } else if (ts.isNewExpression(n)) this.handledBy(n, file, out);
      else if (ts.isCallExpression(n)) this.strategyOf(n, file, out);
      else if (ts.isPropertyAccessExpression(n)) {
        const of = this.classesOf(n.expression, file);
        if (of) out.of.set(n, of(n.name.text));
      }
      n.forEachChild(visit);
    };
    visit(code);
    this.known.set(code, out);
    return out;
  }

  /** `@ApiResponse({ type: Order })`, also when one of the app's own decorators is made of nothing else. */
  private docsOn(on: ts.Node, file: Parsed, out: Gathered) {
    const others = new Set<ts.Node>();
    this.eachDecorator(on, file, ({ name, from, isFollowed }, at) => {
      if (from === "@nestjs/swagger") out.docs.add(at);
      // `list.push(...)` and `applyDecorators(...)` in one of the app's own do nothing by themselves.
      else if (name !== "applyDecorators" && !isFollowed && !/^(?!Reflect\b)\w+\??\.\w+$/.test(name))
        others.add(at);
    });
    for (const at of others) out.docs.delete(at);
  }

  // --- what a class asks Nest for -----------------------------------------------------------

  /** `@Inject()`, and `@Inject("ORDERS")` with what it asks for. */
  private askedAt(at: ts.Node, file: Parsed): { token?: Token } | undefined {
    let out: { token?: Token } | undefined;
    this.eachDecorator(at, file, (d) => {
      const [first] = d.args;
      if (d.name === "Inject") out = first ? { token: { raw: first, file: d.file } } : {};
    });
    return out;
  }
  private injected(at: ts.ParameterDeclaration | ts.PropertyDeclaration, file: Parsed, out: Gathered) {
    const asked = this.askedAt(at, file);
    const token = asked?.token;
    // Nest only makes a class that has a decorator. Of any other the app calls the constructor itself.
    const own = at.parent.kind === ts.SyntaxKind.Constructor ? at.parent.parent : at.parent;
    const isAsked =
      asked || (ts.isParameter(at) && ts.canHaveDecorators(own) && ts.getDecorators(own) !== undefined);
    const type = at.type && nameIn(at.type);
    const of = token ?? (type && { raw: type, file });
    if (!isAsked || !of) return;
    const found = this.providersOf(of);
    out.steps.push(...found.map((p): Step => ({ file: p.file, call: p.node, args: [], isAlone: true })));
    if (found.length > 0) return;
    const c = this.classOf(of.raw, of.file);
    // A class stands for itself, but one that is only half written needs another to stand in for it.
    const isHalf = c?.node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AbstractKeyword);
    const isName = token && !c && !/\.KEY$/.test(token.raw.getText()) && this.isOwn(token.raw, token.file);
    // `@Inject("QUEUE") queue: ClientProxy`: whatever puts it there, it is made by that package.
    if (!isHalf && (!isName || (type && !this.isOwn(type, file)))) return;
    out.missing.push({ name: nameOf(at.name as ts.PropertyName), why: NOT_GIVEN, file, at });
  }

  /** `{ provide: ORDERS, useClass: SqlOrders }`, anywhere in the app. */
  protected provided(): Provider[] {
    this.allProviders ??= this.files.flatMap((file) => {
      const out: Provider[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          const p = n.properties.find((x) => x.name !== undefined && nameOf(x.name) === "provide");
          const raw = p && (ts.isPropertyAssignment(p) ? p.initializer : p.name);
          if (raw && ts.isExpression(raw)) out.push({ file, node: n, token: { raw, file } });
        }
        n.forEachChild(visit);
      };
      visit(file.sf);
      return out;
    });
    return this.allProviders;
  }
  private providersOf(token: Token): Provider[] {
    const wanted = this.value(token.raw, token.file);
    const text = this.text(token.raw, token.file);
    return this.provided().filter((p) => {
      const of = this.value(p.token.raw, p.token.file);
      if (of && of.node === wanted?.node) return true;
      return text !== undefined && text === this.text(p.token.raw, p.token.file);
    });
  }

  // --- what is only called by a name --------------------------------------------------------

  private classes(): Class[] {
    this.allClasses ??= this.files.flatMap((file) => {
      const out: Class[] = [];
      const visit = (n: ts.Node) => {
        if (ts.isClassLike(n)) out.push({ file, node: n });
        n.forEachChild(visit);
      };
      visit(file.sf);
      return out;
    });
    return this.allClasses;
  }

  /** `this.commandBus.execute(new CloseOrder(id))`: the class with `@CommandHandler(CloseOrder)`. */
  private handledBy(made: ts.NewExpression, file: Parsed, out: Gathered) {
    const message = this.classOf(made.expression, file);
    if (!message) return;
    const handlers = this.classes().filter((c) => {
      let isIt = false;
      this.eachDecorator(c.node, c.file, (d) => {
        // CommandHandler, QueryHandler and EventsHandler
        isIt ||=
          d.name.endsWith("Handler") && d.args.some((a) => this.classOf(a, d.file)?.node === message.node);
      });
      return isIt;
    });
    const asks = ["execute", "handle"];
    out.steps.push(...handlers.map((c): Step => ({ file: c.file, call: c.node, args: [], asks })));
    const sent = ts.isCallExpression(made.parent) ? made.parent.expression : undefined;
    if (handlers.length > 0 || !sent || !/bus\.execute$/i.test(sent.getText(file.sf))) return;
    out.missing.push({ name: made.expression.getText(file.sf), why: NOT_HANDLED, file, at: made });
  }

  /** `AuthGuard("jwt")`: the class that `extends PassportStrategy(Strategy, "jwt")`. */
  private strategyOf(call: ts.CallExpression, file: Parsed, out: Gathered) {
    if (!this.isPassport(call.expression, file, "AuthGuard")) return;
    const [first] = call.arguments;
    const all = this.classes().flatMap((c) => {
      const raw = extendedBy(c.node);
      const from = raw && plain(raw);
      if (!from || !ts.isCallExpression(from)) return [];
      if (!this.isPassport(from.expression, c.file, "PassportStrategy")) return [];
      const [of, name] = from.arguments;
      const own = name && this.text(name, c.file);
      // Without a name of its own it has the one its package gives it: `passport-http-bearer` says "bearer".
      return { c, own, from: name ? undefined : of && this.origin(of, c.file)?.from };
    });
    const asks = ["validate"];
    let isMissing = false;
    for (const wanted of first ? this.texts(first, file) : [undefined]) {
      const sure = all.filter((s) => wanted === undefined || s.own === wanted || s.from?.includes(wanted));
      // An app that works has the one it asks for, so it can be one of which we cannot read the name.
      const found = sure.length > 0 ? sure : all.filter((s) => s.own === undefined);
      out.steps.push(...found.map(({ c }): Step => ({ file: c.file, call: c.node, args: [], asks })));
      isMissing ||= found.length === 0;
    }
    if (!isMissing) return;
    out.missing.push({ name: call.getText(file.sf).slice(0, 60), why: NO_STRATEGY, file, at: call });
  }
  private isPassport(raw: ts.Expression, file: Parsed, name: string): boolean {
    const o = this.origin(raw, file);
    return o?.from === "@nestjs/passport" && o.name === name;
  }

  // --- which class a member is of -----------------------------------------------------------

  /** The classes that something can be of. None for one of a package, undefined when nobody can say. */
  private classesOf(raw: ts.Expression, file: Parsed): Classes | undefined {
    const n = plain(raw);
    const around = ts.findAncestor(n, ts.isClassLike);
    if (n.kind === ts.SyntaxKind.ThisKeyword) return around && this.kinOf(around);
    if (n.kind === ts.SyntaxKind.SuperKeyword) return around && this.kinOf(around, "above");
    if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword && around) {
      for (const { node, file: f } of this.withBases({ file, node: around })) {
        const its = [...node.members.filter(ts.isPropertyDeclaration), ...keptBy(node)];
        const p = its.find((x) => x.name.getText() === n.name.text);
        if (p) return this.classesAt(p, f);
      }
      return undefined;
    }
    if (!ts.isIdentifier(n)) return undefined;
    const d = this.lookup(n.text, n);
    // Orders.find()
    if (d?.imported || (d?.node && ts.isClassLike(d.node))) return this.classesNamed(n, file, "itself");
    const at = d?.node;
    return at && (ts.isVariableDeclaration(at) || ts.isParameter(at)) && ts.isIdentifier(at.name)
      ? this.classesAt(at, file)
      : undefined;
  }
  /** By what a module puts there, by the type that is written there, or by the class it is made of. */
  private classesAt(
    at: ts.ParameterDeclaration | ts.PropertyDeclaration | ts.VariableDeclaration,
    file: Parsed,
  ): Classes | undefined {
    const { type, initializer } = at;
    const token = this.askedAt(at, file)?.token;
    const given = token ? this.providersOf(token).map((p) => this.givenBy(p)) : [];
    if (given.length > 0) {
      const all = given.map((c) => c && this.kinOf(c));
      return all.every((c) => c !== undefined) ? (name) => all.flatMap((c) => c(name)) : undefined;
    }
    const made = initializer && plain(initializer);
    if (!type) return made && ts.isNewExpression(made) ? this.classesNamed(made.expression, file) : undefined;
    if (ts.isTypeReferenceNode(type)) {
      const name = nameIn(type);
      // Prisma.OrderDelegate
      return name
        ? this.classesNamed(name, file)
        : this.isOwn(leftOf(type.typeName), file)
          ? undefined
          : NONE;
    }
    return /^(string|number|boolean|bigint|void)(\[\])?$/.test(type.getText()) ? NONE : undefined;
  }
  private classesNamed(name: ts.Expression, file: Parsed, how?: "itself"): Classes | undefined {
    const c = this.classOf(name, file);
    return c ? this.kinOf(c.node, how) : this.isOwn(name, file) ? undefined : NONE;
  }

  /**
   * The class, those it extends, and those that stand in for it. Undefined when one of those is not known.
   * Of what several have, the nearest one counts: `create` of `Orders` hides that of what it extends.
   */
  private kinOf(node: ts.Node, how?: "itself" | "above"): Classes | undefined {
    if (!this.kin) {
      const kin: NestLinks["kin"] = { above: new Map(), below: new Map(), unknown: new Set() };
      const add = (to: Map<ts.Node, ts.Node[]>, a: ts.Node, b: ts.Node) =>
        to.set(a, [...(to.get(a) ?? []), b]);
      for (const c of this.classes()) {
        for (const t of c.node.heritageClauses?.flatMap((h) => [...h.types]) ?? []) {
          const of = this.classOf(t.expression, c.file)?.node;
          if (!of) continue;
          add(kin.above, c.node, of);
          add(kin.below, of, c.node);
        }
      }
      for (const p of this.provided()) {
        const of = this.classOf(p.token.raw, p.token.file)?.node;
        const by = of && this.givenBy(p);
        if (of && by) add(kin.below, of, by);
        else if (of) kin.unknown.add(of);
      }
      this.kin = kin;
    }
    const all = (next: Map<ts.Node, ts.Node[]>) => {
      const out = new Set([node]);
      for (const n of out) for (const x of next.get(n) ?? []) out.add(x);
      return out;
    };
    const { above, below, unknown } = this.kin;
    const up = [...all(above)].filter((n) => how !== "above" || n !== node);
    const down = how ? [] : [...all(below)].filter((n) => n !== node);
    if ([...up, ...down].some((n) => unknown.has(n))) return undefined;
    return (name) => {
      const has = (c: ts.Node) => hasMember(c, name, how === "itself");
      const nearest = up.find(has);
      return [...(nearest ? [nearest] : []), ...down.filter(has)];
    };
  }
  /** The class that `{ provide: Orders, useClass: SqlOrders }` puts there, also when a function makes it. */
  private givenBy({ node, file }: Provider): ts.Node | undefined {
    const [v] = ["useClass", "useExisting", "useValue", "useFactory"].flatMap(
      (name) => this.member({ file, node }, name) ?? [],
    );
    if (!v) return undefined;
    for (const x of isFunction(v.node) ? returned(v.node).map((e) => this.value(e, v.file)) : [v]) {
      if (x && ts.isClassLike(x.node)) return x.node;
      if (x && ts.isNewExpression(x.node)) return this.classOf(x.node.expression, x.file)?.node;
    }
    return undefined;
  }
}

/** What its constructor keeps: `constructor(private orders: OrdersService)`. */
const keptBy = (c: ts.ClassLikeDeclaration) =>
  constructorOf(c)?.parameters.filter((p) => p.modifiers?.length) ?? [];
function hasMember(c: ts.Node, name: string, isStatic: boolean): boolean {
  if (!ts.isClassLike(c)) return false;
  const isOne = (m: ts.ClassElement) =>
    isStatic ===
    !!(ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword));
  return [...c.members.filter(isOne), ...(isStatic ? [] : keptBy(c))].some((m) => m.name?.getText() === name);
}
/** The name in `orders: OrdersService`, as something that can be looked up. */
const nameIn = (type: ts.TypeNode): ts.Expression | undefined =>
  ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName : undefined;
const leftOf = (n: ts.EntityName): ts.Identifier => (ts.isIdentifier(n) ? n : leftOf(n.left));

const NOT_GIVEN = "we could not find what the app puts here";
const NOT_HANDLED = "we could not find what carries it out";
const NO_STRATEGY = "we could not find the strategy that does this check";
