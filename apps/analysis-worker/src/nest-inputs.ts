/**
 * What a NestJS route asks for: read from its parameters, their types and the pipes that check them.
 *
 * `@Body() order: NewOrder` says it all in the class `NewOrder`. Nest refuses a call without what that
 * class requires, but only when a pipe checks it. Without one the types are a promise that nobody keeps,
 * and then an input is `expected` and not `needed`.
 *
 * Known limits: a type that is made by a package, such as Prisma's, has no names we can read. The
 * developer is told to compare the inputs.
 */
import ts from "typescript";
import type { Parsed } from "./modules.js";
import { NestLinks } from "./nest-links.js";
import { type Class, type Decorator, extendedBy } from "./nest-parts.js";
import { type Named, type Schema, spot } from "./shapes.js";
import { nameOf, plain } from "./values.js";

/** A parameter of a route that is given the body or the query: all of it, or the part with this name. */
export type Given = { param: ts.ParameterDeclaration; from: "body" | "query"; name?: string };
/** `isChecked`: a pipe looks at the data before the route gets it. */
type Read = { isChecked: boolean };

/** Decorators that say an input may be left out, whatever its type says. */
const MAY_BE_MISSING = /^(IsOptional|ValidateIf)$/;

export class NestInputs extends NestLinks {
  protected asked(method: ts.MethodDeclaration, file: Parsed, pipes: Decorator[], isChecked: boolean) {
    const schema: Schema = { inputs: [], hasBody: false };
    const given: Given[] = [];
    for (const param of method.parameters) {
      this.eachDecorator(param, file, (d) => {
        const from = d.name === "Body" ? "body" : d.name === "Query" ? "query" : undefined;
        if (!from || d.from !== "@nestjs/common") return;
        const [first, ...rest] = d.args;
        const name = first && this.text(first, d.file);
        given.push({ param, from, ...(name !== undefined && { name }) });
        if (name !== undefined) {
          schema.inputs.push({
            name,
            need: this.needOfOne(param, from, rest),
            ...spot({ file, node: param }),
          });
          return;
        }
        const how = { isChecked: isChecked || [d, ...pipes].some((p) => this.isChecking(p)) };
        const read = this.fromPipes([d, ...pipes]) ?? (param.type && this.ofType(param.type, file, how));
        if (read) schema.inputs.push(...read.map((i) => (from === "query" ? asQuery(i) : i)));
        else if (param.type && !isOpen(param.type)) schema.hidden ??= spot({ file, node: param });
        if (read && from === "body") schema.hasBody = true;
      });
    }
    return { given, ...(given.length > 0 && { schema }) };
  }

  /** `@Query("page", new DefaultValuePipe(1), ParseIntPipe) page: number` */
  private needOfOne(p: ts.ParameterDeclaration, from: Given["from"], pipes: ts.Expression[]): Named["need"] {
    const text = pipes.map((x) => x.getText()).join();
    if (/\bDefaultValuePipe\b/.test(text)) return "optional";
    if (/\bParse\w*Pipe\b/.test(text) && !/\boptional\s*:\s*true/.test(text)) return "needed";
    return from === "query" || p.questionToken || p.initializer ? "optional" : "expected";
  }

  /** Whether one of these is a pipe that refuses data of the wrong kind: Nest's own, or one like it. */
  protected isChecking({ args, file }: Pick<Decorator, "args" | "file">): boolean {
    return args.some((a) => {
      if (/valid/i.test(a.getText(file.sf))) return true;
      const v = this.value(a, file);
      const c =
        v && ts.isNewExpression(v.node) ? this.classOf(v.node.expression, v.file) : this.classOf(a, file);
      return (
        c !== undefined && this.withBases(c).some((b) => /valid/i.test(extendedBy(b.node)?.getText() ?? ""))
      );
    });
  }
  /** `new ZodValidationPipe(newOrder)`, and `@Body({ schema: newOrder })`. */
  private fromPipes(all: Pick<Decorator, "args" | "file">[]): Named[] | undefined {
    for (const { args, file } of all) {
      for (const a of args) {
        const v = this.value(a, file);
        const [first] = v && ts.isNewExpression(v.node) ? (v.node.arguments ?? []) : [];
        const schema = first && v ? this.value(first, v.file) : v && this.member(v, "schema");
        const read = schema && ts.isCallExpression(schema.node) ? this.shape(schema) : undefined;
        if (read) return read;
      }
    }
    return undefined;
  }

  // --- the names in a type ------------------------------------------------------------------

  private ofType(type: ts.TypeNode, file: Parsed, how: Read): Named[] | undefined {
    if (ts.isParenthesizedTypeNode(type)) return this.ofType(type.type, file, how);
    if (ts.isIntersectionTypeNode(type)) return all(type.types.map((t) => this.ofType(t, file, how)));
    if (ts.isTypeLiteralNode(type)) return this.ofMembers(type.members, file);
    if (!ts.isTypeReferenceNode(type)) return undefined;
    const [first, second] = type.typeArguments ?? [];
    const name = type.typeName.getText(file.sf);
    // z.infer<typeof newOrder>, and Static<typeof NewOrder> of TypeBox
    if (first && ts.isTypeQueryNode(first) && /(^|\.)(infer|input|output|Static)$/.test(name)) {
      const v = ts.isIdentifier(first.exprName) ? this.value(first.exprName, file) : undefined;
      return v && this.shape(v)?.map((i) => (how.isChecked ? i : promised(i)));
    }
    const v = ts.isIdentifier(type.typeName) ? this.value(type.typeName, file) : undefined;
    if (!v || v.node === type.typeName) {
      const of =
        first && /^(Partial|Required|Readonly|Pick|Omit)$/.test(name)
          ? this.ofType(first, file, how)
          : undefined;
      return of && cut(name, of, second ? this.namesIn(second) : []);
    }
    return this.once(v.node, () => {
      if (ts.isClassLike(v.node)) return this.ofClass({ file: v.file, node: v.node }, how);
      if (ts.isTypeAliasDeclaration(v.node)) return this.ofType(v.node.type, v.file, how);
      if (!ts.isInterfaceDeclaration(v.node)) return undefined;
      const above = v.node.heritageClauses?.flatMap((h) => [...h.types]) ?? [];
      const from = above.map((t) => {
        const base = this.value(t.expression, v.file);
        return base && ts.isInterfaceDeclaration(base.node)
          ? this.ofMembers(base.node.members, base.file)
          : undefined;
      });
      return all([...from, this.ofMembers(v.node.members, v.file)]);
    });
  }
  /** `"id" | "status"` */
  private namesIn(type: ts.TypeNode): (string | undefined)[] {
    if (ts.isUnionTypeNode(type)) return type.types.flatMap((t) => this.namesIn(t));
    return [ts.isLiteralTypeNode(type) && ts.isStringLiteral(type.literal) ? type.literal.text : undefined];
  }
  private ofMembers(members: readonly ts.TypeElement[], file: Parsed): Named[] | undefined {
    if (members.some((m) => ts.isIndexSignatureDeclaration(m))) return undefined;
    return members.filter(ts.isPropertySignature).map((m) => ({
      name: nameOf(m.name),
      need: m.questionToken ? "optional" : "expected",
      ...spot({ file, node: m }),
    }));
  }

  private ofClass(c: Class, how: Read): Named[] | undefined {
    const base = extendedBy(c.node);
    const above = base ? this.ofBase(base, c.file, how) : [];
    const own = c.node.members.filter(ts.isPropertyDeclaration).flatMap((p): Named[] => {
      if (p.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) return [];
      return [
        { name: nameOf(p.name), need: this.needOf(p, c.file, how), ...spot({ file: c.file, node: p }) },
      ];
    });
    return all([above, own]);
  }
  /** `extends PartialType(NewOrder)` and its like, or another class. */
  private ofBase(raw: ts.Expression, file: Parsed, how: Read): Named[] | undefined {
    const n = plain(raw);
    if (ts.isCallExpression(n)) {
      const [first, second] = n.arguments;
      const name = this.origin(n.expression, file)?.name ?? "";
      if (name === "IntersectionType") return all(n.arguments.map((a) => this.ofBase(a, file, how)));
      if (name === "createZodDto") {
        const v = first && this.value(first, file);
        return v && this.shape(v)?.map((i) => (how.isChecked ? i : promised(i)));
      }
      const kind = /^(Partial|Pick|Omit)Type$/.exec(name)?.[1];
      if (kind) {
        const of = first && this.ofBase(first, file, how);
        return of && cut(kind, of, second ? this.texts(second, file) : []);
      }
    }
    const c = this.classOf(raw, file);
    return c && this.once(c.node, () => this.ofClass(c, how));
  }

  /** What the decorators on one property say. Nest looks at them only when a pipe does. */
  private needOf(p: ts.PropertyDeclaration, file: Parsed, { isChecked }: Read): Named["need"] {
    let isOptional = p.questionToken !== undefined || p.initializer !== undefined;
    let isLookedAt = false;
    let isUnsure = false;
    let mayBeMissing = false;
    this.eachDecorator(p, file, (d) => {
      if (/^Api|^Transform$|^Type$|^Expose$|^Exclude$/.test(d.name)) return;
      if (MAY_BE_MISSING.test(d.name) && !d.isInner) mayBeMissing = true;
      // One of the app's own may say so only when it is asked to: `@Text({ optional: true })`.
      else if (MAY_BE_MISSING.test(d.name) || /optional/i.test(d.name)) isUnsure = true;
      else isLookedAt = true;
    });
    // class-validator refuses a value that is not there, also when its type has a question mark.
    if (isChecked && isLookedAt && !isUnsure) isOptional = p.initializer !== undefined;
    if (mayBeMissing || isOptional) return "optional";
    return isChecked && isLookedAt && !isUnsure ? "needed" : "expected";
  }
}

/** Data that nobody looks at before the route: the type says it is there, and nothing refuses without it. */
const promised = (i: Named): Named => (i.need === "needed" ? { ...i, need: "expected" } : i);
/** Left out of an address, a filter changes nothing. Only what is refused without it is needed. */
const asQuery = (i: Named): Named => (i.need === "expected" ? { ...i, need: "optional" } : i);
/** All names of several parts. The last one wins. Undefined when one part could not be read. */
function all(parts: (Named[] | undefined)[]): Named[] | undefined {
  const out = new Map<string, Named>();
  for (const p of parts) {
    if (!p) return undefined;
    for (const i of p) out.set(i.name, i);
  }
  return [...out.values()];
}
function cut(kind: string, of: Named[], names: (string | undefined)[]): Named[] | undefined {
  if (kind === "Partial") return of.map((i) => ({ ...i, need: "optional" }));
  if (kind !== "Pick" && kind !== "Omit") return of;
  if (names.includes(undefined)) return undefined;
  return of.filter((i) => names.includes(i.name) === (kind === "Pick"));
}
/** `any` and its like say nothing, so what the code reads is all there is to go by. */
const isOpen = (t: ts.TypeNode) => /^(any|unknown|object|Record<string, (any|unknown)>)$/.test(t.getText());
