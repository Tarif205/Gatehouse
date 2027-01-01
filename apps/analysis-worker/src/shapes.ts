/**
 * The names in what describes some data: a JSON schema, a Zod object or a TypeBox object. Shared by the
 * readers of the web frameworks that use one, by parsing only.
 */
import ts from "typescript";
import type { Found, Parsed } from "./modules.js";
import { calledMember, isFunction, nameOf, plain, returned, Values } from "./values.js";

/**
 * One input that a description names. `needed`: a call without it is refused. `expected`: it is there
 * as far as the code says, and nothing refuses a call without it.
 */
export type Named = {
  name: string;
  need: "needed" | "expected" | "optional";
  /** Where in the request it is looked for, when that is known. */
  from?: readonly From[];
  file: string;
  line: number;
};
export type From = "body" | "query";
/** `hasBody`: every name in the body is known. `hidden`: something about this part could not be read. */
export type Schema = {
  inputs: Named[];
  hasBody: boolean;
  hidden?: { file: string; line: number };
};
type Part = Found & { name: string };

export const sentIn = (from: From, inputs: readonly Named[]): Named[] =>
  inputs.map((i) => ({ ...i, from: [from] }));
export const spot = ({ node }: Found) => {
  const sf = node.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
};

/** What can be done with a Zod object, and it asks for the same names. */
const KEEPS =
  /^(strict|passthrough|loose|strip|describe|meta|openapi|refine|superRefine|check|overwrite|transform|pipe|brand|readonly|catchall|nullable|register|label|unknown|noUnknown)$/;
/** In these a part may be left out unless it says `required()`. */
const ALL_OPTIONAL = /^(yup|joi|@hapi\/joi)$/;
const MAY_BE_MISSING = /^(optional|nullish|default|prefault|catch)$/i;
/** Zod takes anything for these, also nothing. */
const TAKES_ANY = /^(any|unknown|undefined|void|preprocess)$/;

export class Shapes extends Values {
  /** What `made` found before. An app's schemas are made of each other, over and over. */
  private readonly names = new Map<ts.Node, Named[] | undefined>();

  /** The names in a JSON schema, a Zod object or a TypeBox object. Undefined when it is none of them. */
  protected shape(v: Found): Named[] | undefined {
    if (ts.isCallExpression(v.node)) return this.made(v.node, v.file);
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
      ...parts.map(
        (p): Named => ({
          name: p.name,
          need: names.includes(p.name) ? "needed" : "optional",
          ...spot(p),
        }),
      ),
      ...others.map((name): Named => ({ name, need: "needed", ...spot(r as Found) })),
    ];
  }

  // --- schemas that are made by calls: Zod and TypeBox -------------------------------------------

  /** The names in `z.object({ ... })` or `Type.Object({ ... })`, and in what is made of one. */
  protected made(raw: ts.Expression | undefined, file: Parsed): Named[] | undefined {
    const v = raw && this.value(raw, file);
    const n = v?.node;
    if (!n || !ts.isCallExpression(n)) return undefined;
    // Inside a function it depends on what that is given.
    const isFixed = this.round.size === 0;
    if (isFixed && this.names.has(n)) return this.names.get(n);
    const names = this.once(n, () => this.ofCall(n, v.file));
    if (isFixed) this.names.set(n, names);
    return names;
  }
  /** Looks at what one of the app's own functions gives back, when that is one thing: `paged({ id: z.string() })`. */
  private givenBack<T>(n: ts.CallExpression, file: Parsed, look: (back: Found) => T): T | undefined {
    const fn = this.value(n.expression, file);
    if (!fn || !isFunction(fn.node)) return undefined;
    const [back, more] = returned(fn.node);
    if (!back || more) return undefined;
    const params = fn.node.parameters.map((p) => [p, this.round.get(p)] as const);
    params.forEach(([p], i) => {
      const item = n.arguments[i];
      if (item) this.round.set(p, { file, item });
    });
    const v = this.value(back, fn.file);
    const out = v && look(v);
    for (const [p, before] of params) {
      if (before) this.round.set(p, before);
      else this.round.delete(p);
    }
    return out;
  }
  private ofCall(n: ts.CallExpression, file: Parsed): Named[] | undefined {
    const name = calledMember(n)?.text ?? "";
    const [first, second] = n.arguments;
    const isLoose = this.isLoose(n, file);
    if (/^(strict|loose)?object$/i.test(name)) return first ? this.fields(first, file, isLoose) : [];
    // newOrder.partial(), and the same the other way around: Type.Partial(NewOrder)
    const e = n.expression;
    const own = ts.isPropertyAccessExpression(e) ? this.made(e.expression, file) : undefined;
    const given = own ? undefined : this.made(first, file);
    const of = own ?? given;
    const more = given ? second : first;
    if (KEEPS.test(name) || (isLoose && name === "required")) return own;
    if (MAY_BE_MISSING.test(name)) return of?.map(asOptional);
    if (name === "preprocess") return this.made(second, file)?.map(asOptional);
    if (/^(extend|safeExtend|augment|shape|keys)$/.test(name))
      return more && all([of, this.fields(more, file, isLoose)]);
    if (name === "merge") return all([own, this.made(first, file)]);
    if (/^(pick|omit|partial|deepPartial|required)$/i.test(name)) {
      // One that we cannot read has at least the names that are picked from it.
      const names = given && /^(partial|required)$/i.test(name) ? [] : this.mask(more, file);
      const picked = more && /^pick$/i.test(name) ? names : undefined;
      const from =
        of ?? picked?.map((x): Named => ({ name: x ?? "", need: "optional", ...spot({ file, node: n }) }));
      return from && cut(name.toLowerCase(), from, names);
    }
    const lists = n.arguments.map((a) => this.value(a, file));
    const list = lists.find((v) => v && ts.isArrayLiteralExpression(v.node));
    const options =
      list && (list.node as ts.ArrayLiteralExpression).elements.map((x) => this.made(x, list.file));
    if (name === "or") return joined([own, given ?? this.made(first, file)], false);
    if (/^(union|discriminatedUnion)$/i.test(name)) return options && joined(options, false);
    if (name === "and") return joined([own, this.made(first, file)], true);
    if (/^(intersection|intersect|composite)$/i.test(name))
      return joined(options ?? [given, this.made(second, file)], true);
    return this.givenBack(n, file, (v) =>
      ts.isCallExpression(v.node) ? this.made(v.node, v.file) : undefined,
    );
  }
  /** `{ id: z.string(), ...another.shape }`. Undefined when a part of it cannot be followed. */
  private fields(raw: ts.Expression, file: Parsed, isLoose: boolean): Named[] | undefined {
    const n = plain(raw);
    if (ts.isPropertyAccessExpression(n) && n.name.text === "shape") return this.made(n.expression, file);
    const v = this.value(n, file);
    const o = v?.node;
    // ...paging({ most: 50 })
    if (v && o && ts.isCallExpression(o))
      return this.givenBack(o, v.file, (back) =>
        ts.isObjectLiteralExpression(back.node) ? this.fields(back.node, back.file, isLoose) : undefined,
      );
    if (!v || !o || !ts.isObjectLiteralExpression(o)) return undefined;
    return this.once(o, () =>
      all(
        o.properties.map((p) => {
          if (ts.isSpreadAssignment(p)) return this.fields(p.expression, v.file, isLoose);
          if (!p.name || ts.isComputedPropertyName(p.name)) return undefined;
          const at = { file: v.file, node: p };
          const mayBeMissing = isLoose
            ? !/\.required\(/.test(p.getText())
            : this.mayBeLeftOut(this.settle(at));
          return [{ name: nameOf(p.name), need: mayBeMissing ? "optional" : "needed", ...spot(at) }];
        }),
      ),
    );
  }
  /** `{ id: true }` and `["id"]` */
  private mask(raw: ts.Expression | undefined, file: Parsed): (string | undefined)[] {
    const v = raw && this.value(raw, file);
    if (!raw) return [];
    if (v && ts.isArrayLiteralExpression(v.node)) return v.node.elements.map((e) => this.text(e, v.file));
    return (v && this.parts(v)?.map((p) => p.name)) ?? [undefined];
  }
  private isLoose(n: ts.CallExpression, file: Parsed): boolean {
    let at: ts.Expression = n;
    while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at)) at = plain(at.expression);
    return ts.isIdentifier(at) && ALL_OPTIONAL.test(this.origin(at, file)?.from ?? "");
  }
  /** Zod and TypeBox: `z.string().optional()` and `Type.Optional(...)`. What is inside it does not count. */
  protected mayBeLeftOut(v: Found | undefined): boolean {
    if (!v || !ts.isCallExpression(v.node)) return false;
    const { file, node } = v;
    const e = node.expression;
    const name = (ts.isPropertyAccessExpression(e) ? e.name : e).getText();
    if (MAY_BE_MISSING.test(name) || TAKES_ANY.test(name)) return true;
    const is = (raw: ts.Expression) => this.mayBeLeftOut(this.value(raw, file));
    if (!ts.isPropertyAccessExpression(e))
      return this.givenBack(node, file, (back) => this.mayBeLeftOut(back)) ?? false;
    if (name === "boolean" && /\.coerce$/.test(e.expression.getText())) return true;
    const options = /^(or|union)$/.test(name) ? node.arguments.flatMap((a) => listed(plain(a))) : [];
    return options.some(is) || is(e.expression);
  }

  // --- the parts of an object ----------------------------------------------------------------

  /** Whether it has this part, also through `...another`. */
  protected has({ file, node }: Found, name: string): boolean {
    if (!ts.isObjectLiteralExpression(node)) return false;
    return node.properties.some((p) => {
      if (!ts.isSpreadAssignment(p)) return p.name !== undefined && nameOf(p.name) === name;
      const rest = this.value(p.expression, file);
      return rest !== undefined && (this.once(p, () => this.has(rest, name)) ?? false);
    });
  }
  /** All of them, also those from `...another`. Undefined when one of them cannot be followed. */
  protected parts({ file, node }: Found): Part[] | undefined {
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

  /** The text of one part of an object. */
  protected textOf(of: Found, name: string): string | undefined {
    const m = this.member(of, name);
    return m && ts.isExpression(m.node) ? this.text(m.node, m.file) : undefined;
  }
}

const asOptional = (i: Named): Named => ({ ...i, need: "optional" });
const listed = (n: ts.Expression): readonly ts.Expression[] =>
  ts.isArrayLiteralExpression(n) ? n.elements : [n];

/** All names of several parts. The last one wins. Undefined when one part could not be read. */
export function all(parts: readonly (Named[] | undefined)[]): Named[] | undefined {
  const out = new Map<string, Named>();
  for (const p of parts) {
    if (!p) return undefined;
    for (const i of p) out.set(i.name, i);
  }
  return [...out.values()];
}
/** All names of schemas that count at once, or of which one is enough. */
function joined(parts: (Named[] | undefined)[], isAtOnce: boolean): Named[] | undefined {
  const needs = (of: Named[] | undefined, name: string) =>
    of?.some((i) => i.name === name && i.need === "needed") ?? false;
  return all(parts)?.map((i) => {
    const isNeeded = isAtOnce ? parts.some((p) => needs(p, i.name)) : parts.every((p) => needs(p, i.name));
    return { ...i, need: isNeeded ? "needed" : "optional" };
  });
}
/**
 * What is left of some names: `Partial<NewOrder>`, `newOrder.pick({ id: true })`. Without `names`, all of them.
 * `Required<NewOrder>` is only a word to TypeScript and refuses nobody, and `newOrder.required()` does.
 */
export function cut(kind: string, of: Named[], names: (string | undefined)[]): Named[] | undefined {
  if (names.includes(undefined)) return undefined;
  const isIn = (i: Named) => names.length === 0 || names.includes(i.name);
  if (/^(deep)?partial$/i.test(kind)) return of.map((i) => (isIn(i) ? asOptional(i) : i));
  if (kind === "required") return of.map((i) => (isIn(i) ? { ...i, need: "needed" } : i));
  if (!/^(pick|omit)$/i.test(kind)) return of;
  return of.filter((i) => names.includes(i.name) === /^pick$/i.test(kind));
}
