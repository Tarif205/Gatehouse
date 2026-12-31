/**
 * What a NestJS app is made of: classes, the decorators on them, and the lists in its modules.
 *
 * By parsing only, like everything it is built on. What cannot be followed is said to be so.
 */
import ts from "typescript";
import type { Parsed } from "./modules.js";
import { Shapes } from "./shapes.js";
import { type AnyFunction, calledMember, isFunction, plain, returned } from "./values.js";

/** `made`: the call of the function that makes this class, as in `extends crudFor(Order, "orders")`. */
export type Class = {
  file: Parsed;
  node: ts.ClassLikeDeclaration;
  made?: { fn: AnyFunction; file: Parsed; call: ts.CallExpression; from: Parsed };
};
/** `@Get("open")`, also when one of the app's own decorators is made of it. */
export type Decorator = {
  /** `Get`. One of the app's own is called what the code calls it. */
  name: string;
  /** The package it comes from. Undefined for the app's own. */
  from?: string;
  args: readonly ts.Expression[];
  file: Parsed;
  /** It is inside one of the app's own, so a condition may decide whether it counts. */
  isInner: boolean;
  /** One of the app's own of which the code was found. What it is made of comes next. */
  isFollowed?: boolean;
};
export type Item = { raw: ts.Expression; file: Parsed };
/** `unread`: a part of the list that could not be followed. */
export type Items = { list: Item[]; unread: Item[] };

export class Parts extends Shapes {
  // --- decorators ---------------------------------------------------------------------------

  /** What Nest calls this, when it comes from Nest: `Controller`, `NestFactory`. */
  protected nest(raw: ts.Expression, file: Parsed): string | undefined {
    const o = this.origin(raw, file);
    return o && /^@nestjs\/(common|core|config)$/.test(o.from) ? o.name : undefined;
  }

  /**
   * Every decorator on something, and those that the app's own ones are made of. What a decorator is
   * given can only be read while `visit` runs: later the parameters of an own one stand for nothing.
   */
  protected eachDecorator(on: ts.Node, file: Parsed, visit: (d: Decorator, at: ts.Decorator) => void) {
    for (const at of (ts.canHaveDecorators(on) && ts.getDecorators(on)) || []) {
      this.takeApart(at.expression, file, (d) => visit(d, at), false);
    }
  }
  private takeApart(raw: ts.Expression, file: Parsed, visit: (d: Decorator) => void, isInner: boolean) {
    const n = plain(raw);
    const [callee, args] = ts.isCallExpression(n) ? [n.expression, [...n.arguments]] : [n, []];
    const of = this.origin(callee, file);
    if (of && !this.modules.isOwn(file.path, of.from)) {
      return visit({ name: of.name ?? callee.getText(file.sf), from: of.from, args, file, isInner });
    }
    const fn = this.value(callee, file);
    const isFollowed = fn !== undefined && isFunction(fn.node) && fn.node.body !== undefined;
    visit({ name: callee.getText(file.sf), args, file, isInner, isFollowed });
    if (!fn || !isFunction(fn.node) || !fn.node.body) return;
    const { body } = fn.node;
    this.bound(fn.node, fn.file, args, file, () => {
      const look = (x: ts.Node) => {
        if (ts.isCallExpression(x)) this.takeApart(x, fn.file, visit, true);
        x.forEachChild(look);
      };
      look(body);
    });
  }

  /** Reads inside a function while its parameters stand for what one call of it gives them. */
  protected bound<T>(
    fn: AnyFunction,
    file: Parsed,
    args: readonly ts.Expression[],
    from: Parsed,
    read: () => T,
  ): T | undefined {
    return this.once(fn, () => {
      fn.parameters.forEach((p, i) => {
        const given = args[i];
        const item = given ?? p.initializer;
        if (item && !p.dotDotDotToken) this.round.set(p, { file: given ? from : file, item });
      });
      try {
        return read();
      } finally {
        for (const p of fn.parameters) this.round.delete(p);
      }
    });
  }

  // --- classes ------------------------------------------------------------------------------

  /** The class an expression stands for, also `forwardRef(() => OrdersModule)`, and one that is made. */
  protected classOf(raw: ts.Expression, file: Parsed): Class | undefined {
    const v = this.value(raw, file);
    if (!v) return undefined;
    if (ts.isClassLike(v.node)) return { file: v.file, node: v.node };
    if (!ts.isCallExpression(v.node)) return undefined;
    const call = v.node;
    const [first] = call.arguments;
    const isLater = first && this.nest(call.expression, v.file) === "forwardRef";
    const fn = this.value(isLater ? first : call.expression, v.file);
    if (!fn || !isFunction(fn.node)) return undefined;
    const { node } = fn;
    return this.once(node, () => {
      for (const e of returned(node)) {
        const c = this.classOf(e, fn.file);
        if (c) return isLater ? c : { ...c, made: { fn: node, file: fn.file, call, from: v.file } };
      }
      return undefined;
    });
  }
  /** Reads inside a class. When a function makes it, with what that function was given. */
  protected inside<T>(c: Class, read: () => T): T | undefined {
    if (!c.made) return read();
    const { fn, file, call, from } = c.made;
    return this.bound(fn, file, [...call.arguments], from, read);
  }
  /** The class and those it extends, as far as they are the app's own. The class itself is first. */
  protected withBases(c: Class): Class[] {
    const out = [c];
    for (let at: Class | undefined = c; at; ) {
      const e: ts.Expression | undefined = extendedBy(at.node);
      const from: Class = at;
      at = e && this.inside(from, () => this.classOf(e, from.file));
      if (!at || out.some((o) => o.node === at?.node)) break;
      out.push(at);
    }
    return out;
  }

  // --- lists --------------------------------------------------------------------------------

  /**
   * What is in a list that is written out, also through names, `...another` and conditions. What may be
   * in it counts as being in it: `if (withShop) modules.push(ShopModule)`.
   */
  protected items(raw: ts.Expression, file: Parsed, out: Items = { list: [], unread: [] }): Items {
    const name = plain(raw);
    if (ts.isIdentifier(name)) this.once(name, () => this.addedTo(name, file, out));
    const v = this.value(raw, file);
    if (!v || !ts.isExpression(v.node)) {
      out.unread.push({ raw, file });
      return out;
    }
    const n = v.node;
    const more = (e: ts.Expression) => this.items(e, v.file, out);
    const either = eitherOf(n);
    if (ts.isArrayLiteralExpression(n)) for (const e of n.elements) this.item(e, v.file, out);
    else if (either) either.forEach(more);
    else if (ts.isCallExpression(n)) this.itemsOfCall(n, v.file, out);
    else if (!isNothing(n)) out.unread.push({ raw, file });
    return out;
  }
  /** What a list gets after it was made: `modules = [...]` and `modules.push(...)`. */
  private addedTo(name: ts.Identifier, file: Parsed, out: Items) {
    const d = this.lookup(name.text, name)?.node;
    const scope = d && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.findAncestor(d, isScope);
    if (!scope) return;
    const visit = (n: ts.Node) => {
      const isIt = (e: ts.Expression) => ts.isIdentifier(e) && e.text === name.text;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && isIt(n.left)) {
        this.items(n.right, file, out);
      }
      if (ts.isCallExpression(n) && /^(push|unshift)$/.test(calledMember(n)?.text ?? "")) {
        if (isIt((n.expression as ts.PropertyAccessExpression).expression)) {
          for (const a of n.arguments) this.item(a, file, out);
        }
      }
      n.forEachChild(visit);
    };
    visit(scope);
  }
  private item(raw: ts.Expression, file: Parsed, out: Items) {
    if (ts.isSpreadElement(raw)) {
      this.items(raw.expression, file, out);
      return;
    }
    const either = eitherOf(plain(raw));
    if (either) for (const e of either) this.item(e, file, out);
    else if (!isNothing(plain(raw))) out.list.push({ raw: plain(raw), file });
  }
  private itemsOfCall(call: ts.CallExpression, file: Parsed, out: Items) {
    const name = calledMember(call)?.text ?? "";
    if (/^(concat|filter|flat|reverse|sort|slice)$/.test(name)) {
      this.items((call.expression as ts.PropertyAccessExpression).expression, file, out);
      if (name !== "concat") return;
      for (const a of call.arguments) {
        const v = this.value(a, file);
        if (v && ts.isArrayLiteralExpression(v.node)) this.items(a, file, out);
        else this.item(a, file, out);
      }
      return;
    }
    const fn = this.value(call.expression, file);
    const made = fn && isFunction(fn.node) ? this.once(fn.node, () => returned(fn.node as AnyFunction)) : [];
    if (!fn || !made?.length) out.unread.push({ raw: call, file });
    else for (const e of made) this.items(e, fn.file, out);
  }

  /**
   * One text or a list of them, also `CODES.map((code) => `/${code}`)`. Undefined for each that is
   * only known while the program runs.
   */
  protected texts(raw: ts.Expression, file: Parsed): (string | undefined)[] {
    const v = this.value(raw, file);
    if (!v || !ts.isExpression(v.node)) return [undefined];
    if (ts.isArrayLiteralExpression(v.node)) {
      return v.node.elements.flatMap((e) =>
        ts.isSpreadElement(e) ? this.texts(e.expression, v.file) : [this.text(e, v.file)],
      );
    }
    const mapped = calledMember(v.node)?.text === "map" ? (v.node as ts.CallExpression) : undefined;
    const [fn] = mapped?.arguments ?? [];
    if (!mapped || !fn || !isFunction(fn)) return [this.text(raw, file)];
    const { list, unread } = this.items(
      (mapped.expression as ts.PropertyAccessExpression).expression,
      v.file,
    );
    const each = list.map((i) =>
      this.bound(fn, v.file, [i.raw], i.file, () => {
        const [e] = returned(fn);
        return e && this.text(e, v.file);
      }),
    );
    return [...each, ...unread.map(() => undefined)];
  }
}

export const extendedBy = (c: ts.ClassLikeDeclaration): ts.Expression | undefined =>
  c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
const isScope = (n: ts.Node) => ts.isBlock(n) || ts.isSourceFile(n);
/** Both sides of `a ? b : c` and `a ?? b`, and what `a && b` may give. */
export function eitherOf(n: ts.Expression): ts.Expression[] | undefined {
  if (ts.isConditionalExpression(n)) return [n.whenTrue, n.whenFalse];
  if (!ts.isBinaryExpression(n)) return undefined;
  const op = n.operatorToken.kind;
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) return [n.right];
  const isEither = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken;
  return isEither ? [n.left, n.right] : undefined;
}
const isNothing = (n: ts.Expression) => /^(undefined|null|false)$/.test(n.getText());
