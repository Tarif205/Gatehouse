/**
 * The names in what describes some data: a JSON schema, a Zod object or a TypeBox object. Shared by the
 * readers of the web frameworks that use one, by parsing only.
 */
import ts from "typescript";
import type { Found } from "./modules.js";
import { calledMember, nameOf, Values } from "./values.js";

/**
 * One input that a description names. `needed`: a call without it is refused. `expected`: it is there
 * as far as the code says, and nothing refuses a call without it.
 */
export type Named = {
  name: string;
  need: "needed" | "expected" | "optional";
  file: string;
  line: number;
};
/** `hasBody`: every name in the body is known. `hidden`: something about this part could not be read. */
export type Schema = {
  inputs: Named[];
  hasBody: boolean;
  hidden?: { file: string; line: number };
};
type Part = Found & { name: string };

export const spot = ({ node }: Found) => {
  const sf = node.getSourceFile();
  return { file: sf.fileName, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 };
};

export class Shapes extends Values {
  /** The names in a JSON schema, a Zod object or a TypeBox object. Undefined when it is none of them. */
  protected shape(v: Found): Named[] | undefined {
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
        this.parts(o)?.map(
          (p): Named => ({
            name: p.name,
            need: this.mayBeLeftOut(this.settle(p)) ? "optional" : "needed",
            ...spot(p),
          }),
        )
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
  /** Zod and TypeBox: `z.string().optional()` and `Type.Optional(...)`. What is inside it does not count. */
  protected mayBeLeftOut(v: Found | undefined): boolean {
    if (!v || !ts.isCallExpression(v.node)) return false;
    const e = v.node.expression;
    const name = (ts.isPropertyAccessExpression(e) ? e.name : e).getText();
    if (/^(optional|nullish|default|catch)$/i.test(name)) return true;
    return ts.isPropertyAccessExpression(e) && this.mayBeLeftOut(this.value(e.expression, v.file));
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
