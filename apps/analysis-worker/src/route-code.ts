/**
 * Picks the code one operation uses, so that nothing else is sent to the AI.
 *
 * What is picked: the route itself, what runs before it in the same function (that is where a
 * sign-in check usually is), and every helper it calls, followed through imports into other
 * files. An ownership check in a helper is the difference between a safe tool and a leak, so a
 * helper that cannot be followed is never left out silently: it is named in `notShown`, the AI is
 * told, and so is the developer.
 *
 * The code is parsed, never run. When in doubt this picks too much rather than too little: it goes
 * by names, so two things with one name both come along.
 *
 * Known limits: a call through a value made while the program runs (`container.get("x").check()`)
 * cannot be followed or named, and code behind a path alias that no tsconfig explains is only named.
 */
import { createHash } from "node:crypto";
import ts from "typescript";
import type { EvidenceFile } from "./analyse.js";
import { expressApp } from "./express.js";
import { type FastifyRoute, fastifyApp } from "./fastify.js";
import { declared, type Parsed, parse, unwrap } from "./modules.js";
import { type NestRoute, nestApp } from "./nest.js";
import { CALLED_BY_NEST, KNOWN_TO_ALL } from "./nest-links.js";
import { type NextRoute, nextApp } from "./next.js";
import { lineOf, type NotShown, Picker, type Range, startOf } from "./picker.js";
import { pathsIn } from "./reader.js";
import { type AppRoute, contains, type Links } from "./values.js";
import type { Candidate } from "./work-list.js";

/**
 * The most code one question may carry, in characters as they are sent, with the line numbers. A free
 * plan's minute holds one question of about this size with its answer: a longer one would be refused.
 * Helpers furthest from the route are left out first, by name.
 */
export const MAX_CODE = 10_500;

export type RouteCode =
  | {
      ok: true;
      /** The files as the AI is shown them: numbered lines, and a mark where something is left out. */
      files: { path: string; text: string }[];
      /** Which lines those are. The AI may cite no other. */
      shown: ReadonlyMap<string, ReadonlySet<number>>;
      notShown: NotShown[];
      /** The same code as syntax trees, for our own checks, and what is known about it. Never sent. */
      picked: { file: Parsed; ranges: readonly Range[] }[];
      links: Links;
      /** What is in there and was left out, because it is never done for this operation. */
      never: ReadonlySet<ts.Node>;
    }
  | { ok: false; reason: string };

/** The outermost statement that begins on a line, which is where the reader said the route is. */
function statementAt(sf: ts.SourceFile, line: number): ts.Statement | undefined {
  let found: ts.Statement | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (wanted(n) && lineOf(sf, n.getStart(sf)) === line) found = n as ts.Statement;
    else n.forEachChild(visit);
  };
  // The reader points at an `if`. It may share its line with the statement it is inside of.
  let wanted: (n: ts.Node) => boolean = ts.isIfStatement;
  visit(sf);
  wanted = (n) => ts.isStatement(n) && !ts.isBlock(n);
  visit(sf);
  return found;
}

export const stops = (n: ts.Statement): boolean =>
  ts.isReturnStatement(n) ||
  ts.isThrowStatement(n) ||
  (ts.isBlock(n) && n.statements.length > 0 && stops(n.statements.at(-1) as ts.Statement));

/** Could one address answer to both? `/tickets/{id}` and `/tickets/close` could. */
function mayOverlap(a: string, b: string): boolean {
  const [x, y] = [a.split("/"), b.split("/")];
  return x.length === y.length && x.every((s, i) => s === y[i] || /^\{/.test(s) || /^\{/.test(y[i] ?? ""));
}

/**
 * Whether a condition can only be true for another operation. Only a plain `===` joined with `&&`
 * counts. `path !== "/health" && !customer` names another address and is a sign-in check for this
 * one, so anything less than certain is kept.
 */
function isOnlyForAnother(condition: ts.Expression, file: Parsed, candidate: Candidate): boolean {
  const c = unwrap(condition);
  if (ts.isBinaryExpression(c)) {
    if (c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isOnlyForAnother(c.left, file, candidate) || isOnlyForAnother(c.right, file, candidate);
    }
    if (c.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false;
    const [value, asked] = ts.isStringLiteral(c.left) ? [c.left, c.right] : [c.right, c.left];
    if (!ts.isStringLiteral(value)) return false;
    const name = asked.getText(file.sf);
    if (/method$/i.test(name)) return value.text.toUpperCase() !== candidate.method.toUpperCase();
    return /(path|pathname|url)$/i.test(name) && !mayOverlap(value.text, candidate.path);
  }
  if (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression)) {
    const [arg] = c.arguments;
    if (c.expression.name.text !== "startsWith" || !arg || !ts.isStringLiteral(arg)) return false;
    if (!/(path|pathname|url)$/i.test(c.expression.expression.getText(file.sf))) return false;
    const known = candidate.path.split("{")[0] ?? "";
    return !known.startsWith(arg.text) && !(known !== candidate.path && arg.text.startsWith(known));
  }
  // `const m = path.match(/^...$/)`, then `if (m && ...)`.
  if (ts.isIdentifier(c)) {
    const paths = pathsIn(c, file.sf);
    return file.anchored.has(c.text) && paths.length === 1 && !mayOverlap(paths[0] as string, candidate.path);
  }
  return false;
}

/** A branch for some other address: not run for this one, so not this one's code. */
function isForAnother(st: ts.Statement, file: Parsed, candidate: Candidate): boolean {
  if (!ts.isIfStatement(st) || !isOnlyForAnother(st.expression, file, candidate)) return false;
  return !st.elseStatement || isForAnother(st.elseStatement, file, candidate);
}

function pickRoute(picker: Picker, file: Parsed, route: ts.Statement, candidate: Candidate) {
  const { sf } = file;
  const takeBranch = (n: ts.IfStatement) => {
    // Without its `else`: that is what happens for everybody else.
    picker.take(file, startOf(sf, n), n.thenStatement.end);
    picker.follow(file, n.expression);
    picker.follow(file, n.thenStatement);
  };
  if (ts.isIfStatement(route)) takeBranch(route);
  else picker.takeNode(file, route);

  let falls = ts.isIfStatement(route) && !stops(route.thenStatement);
  let inside: ts.Node = route;
  let sameCall = true; // until the function the route is in has been left
  for (let n: ts.Node | undefined = route.parent; n && !ts.isSourceFile(n); n = n.parent) {
    if (sameCall && ts.isBlock(n)) {
      const at = n.statements.indexOf(inside as ts.Statement);
      n.statements.forEach((st, i) => {
        // A function or type written here runs only if something asks for it by name.
        const isDeclaration = declared(st).length > 0 && !ts.isVariableStatement(st);
        if (i === at || (i > at && !falls) || isDeclaration || isForAnother(st, file, candidate)) return;
        picker.takeNode(file, st);
      });
    }
    if (sameCall && ts.isIfStatement(n)) {
      if (n.elseStatement && contains(n.elseStatement, inside)) {
        if (!isOnlyForAnother(n.expression, file, candidate)) takeBranch(n);
      } else {
        picker.take(file, n.getStart(sf), n.thenStatement.getStart(sf) + 1);
        picker.follow(file, n.expression);
      }
    }
    // `this.check()` in a class, or `guards.check()` in the object the route is written in.
    if (ts.isClassLike(n) || ts.isObjectLiteralExpression(n)) {
      picker.within(file, ts.isClassLike(n) ? n.members : n.properties, inside);
      if (ts.isClassLike(n)) for (const h of n.heritageClauses ?? []) picker.follow(file, h);
    }
    if (ts.isFunctionLike(n) && "body" in n && n.body) {
      if (sameCall) picker.take(file, n.getStart(sf), (n.body as ts.Node).getStart(sf) + 1);
      sameCall = false;
      falls = false;
    }
    inside = n;
  }
}

type Route = AppRoute | FastifyRoute | NestRoute | NextRoute;
/** Packages that nearly every Next.js app uses. A line that imports from them says nothing about this one. */
const KNOWN_TO_NEXT = /^(next(\/.*)?|react(\/.*)?|zod)$/;
/** What a function is called that says who may do something. Next.js has no place of its own for one. */
const LIKE_CHECK =
  /^(can|may|check|verify|assert|ensure|require|authori[sz]e|authenticate|protect|guard|enforce|deny|forbid|throwIf)(?![a-z])|^(is|has)[A-Z]\w*(Admin|Member|Role|Team|User|Right|Scope)|[Aa]uth(?!or)|[Ss]ession|[Pp]ermission|[Aa]ccess|[Aa]llowed|[Oo]wner|[Cc]urrentUser/;

/** The route, and every check on the way to it from the app. */
function pickFromApp(picker: Picker, route: Route) {
  for (const step of route.route) picker.takeStep(step);
  for (const step of route.before) {
    if (step.isLast) picker.takeLater(step);
    else picker.takeCheck(step);
  }
}

/** One operation of an OpenAPI description, with the shared pieces it points at. */
function pickOperation(picker: Picker, file: EvidenceFile, candidate: Candidate): boolean {
  const sf = ts.parseJsonText(file.path, file.text ?? "");
  const p: Parsed = { path: file.path, sf: sf as unknown as ts.SourceFile, anchored: new Set() };
  const member = (n: ts.Node | undefined, name: string) => {
    if (!n || !ts.isObjectLiteralExpression(n)) return undefined;
    return n.properties.find(
      (x): x is ts.PropertyAssignment =>
        ts.isPropertyAssignment(x) &&
        ts.isStringLiteral(x.name) &&
        x.name.text.toLowerCase() === name.toLowerCase(),
    );
  };
  const root = sf.statements[0]?.expression;
  const path = member(member(root, "paths")?.initializer, candidate.openApiPath ?? candidate.path);
  const operation = member(path?.initializer, candidate.method);
  if (!path || !operation) return false;
  const seen = new Set<ts.Node>();
  const add = (n: ts.Node | undefined) => {
    if (!n || seen.has(n)) return;
    seen.add(n);
    picker.take(p, n.getStart(p.sf), n.end);
    const refs = (x: ts.Node) => {
      if (
        ts.isPropertyAssignment(x) &&
        /^"\$ref"$/.test(x.name.getText(p.sf)) &&
        ts.isStringLiteral(x.initializer)
      ) {
        const steps = x.initializer.text.replace(/^#\//, "").split("/");
        let at: ts.Node | undefined = root;
        let last: ts.PropertyAssignment | undefined;
        for (const s of steps) {
          last = member(at, s);
          at = last?.initializer;
        }
        add(last);
      }
      x.forEachChild(refs);
    };
    refs(n);
  };
  picker.take(p, path.getStart(p.sf), path.initializer.getStart(p.sf) + 1);
  add(member(path.initializer, "parameters"));
  add(operation);
  return true;
}

/** Code that this operation does not use. The question says so once (`SYSTEM_PROMPT`). */
const GAP = " ... |";
/** The picked code with its real line numbers, and a mark for every gap. */
function render(text: string, ranges: Range[]): { text: string; lines: Set<number>; kept: string[] } {
  const keep = new Uint8Array(text.length);
  for (const [from, to] of ranges) keep.fill(1, from, to);
  const out: string[] = [];
  const lines = new Set<number>();
  const all: string[] = [];
  let at = 0;
  let gap = false;
  text.split("\n").forEach((line, i) => {
    const end = at + line.length;
    // By character, not by line: a line may hold two things, and minified code is all one line.
    const kept = maskLine(line, keep.subarray(at, end));
    const blankInside = line.trim() === "" && keep[at] === 1;
    if (kept.trim() !== "" || blankInside) {
      if (gap) out.push(GAP);
      gap = false;
      out.push(`${i + 1} | ${kept}`);
      lines.add(i + 1);
      if (kept.trim() !== "") all.push(kept);
    } else if (line.trim() !== "") gap = true;
    at = end + 1;
  });
  if (gap && out.length > 0) out.push(GAP);
  return { text: out.join("\n"), lines, kept: all };
}
/** What is left out in front leaves the indent of the line, and in the middle one space. */
function maskLine(line: string, keep: Uint8Array): string {
  const first = keep.indexOf(1);
  if (first < 0) return "";
  let out = line.slice(0, Math.min(first, line.search(/\S|$/)));
  for (let i = first; i < line.length; i++) {
    if (keep[i]) out += line[i];
    else if (keep[i - 1]) out += " ";
  }
  return out.trimEnd();
}

/** The route in the code, when it is one of an app whose framework we know. */
export function appRoute(candidate: Candidate, files: EvidenceFile[]): Route | undefined {
  const { evidence, method } = candidate;
  if (!evidence) return undefined;
  const apps = [expressApp(files), fastifyApp(files), nestApp(files), nextApp(files)];
  const here = apps
    .flatMap((a): readonly Route[] => a.routes)
    .filter((r) => r.file === evidence.file && r.line === evidence.line && r.method === method);
  // One line may be two routes: a router or a plugin that is used in two places.
  const bare = (path: string) => path.replace(/\{[^}]*\}/g, "{}");
  return here.find((r) => bare(r.path) === bare(candidate.path)) ?? here[0];
}

/** Everything one operation uses, up to `most` characters of it. */
function pick(
  candidate: Candidate,
  files: EvidenceFile[],
  most: number,
): { ok: true; picker: Picker } | { ok: false; reason: string } {
  const source = candidate.evidence?.file ?? candidate.openApiFile;
  const file = files.find((f) => f.path === source);
  if (!file || file.text === undefined)
    return { ok: false, reason: "the code of this operation was not found" };

  const picker = new Picker(files, most);
  const route = appRoute(candidate, files);
  const missing = route && "missing" in route ? route.missing : undefined;
  const [fastify, nest] = [fastifyApp(files), nestApp(files)];
  picker.kept = fastify.decorators;
  picker.handed = [expressApp(files).handed, fastify.handed, nest.handed];
  if (nest.routes.some((r) => r === route)) {
    picker.links = nest.links;
    picker.isExact = true;
    picker.isKnown = (name) => KNOWN_TO_ALL.test(name);
    for (const name of CALLED_BY_NEST) picker.asks(name);
  } else if (route && "never" in route) {
    picker.never = route.never;
    picker.near = route.near;
    picker.isCheck = (name) => LIKE_CHECK.test(name);
    picker.isKnown = (name) => KNOWN_TO_NEXT.test(name);
  } else if (missing) picker.links = fastify.links;
  if (route) pickFromApp(picker, route);
  else if (candidate.evidence) {
    const p = parse(file);
    const statement = statementAt(p.sf, candidate.evidence.line);
    if (!statement)
      return { ok: false, reason: "the code of this operation could not be picked out of its file" };
    pickRoute(picker, p, statement, candidate);
  } else if (!pickOperation(picker, file, candidate)) {
    return { ok: false, reason: "this operation was not found in the API description" };
  }
  if (picker.tooBig)
    return { ok: false, reason: "the code of this operation is too long to send in one question" };
  picker.finish();
  // Last, because what was found on the way says more about why.
  for (const m of missing ?? []) picker.miss(m.name, m.why, m.file, m.at);
  return { ok: true, picker };
}

/**
 * A hash of the operation's code, to tell later whether it changed. Null when a part of it could not
 * be followed: a change in there would go unseen. It is made without the limit on what is sent, so a
 * helper that did not fit counts too. Line numbers do not, because code above it moves them.
 */
export function codeHash(candidate: Candidate, files: EvidenceFile[]): string | null {
  const picked = pick(candidate, files, Number.POSITIVE_INFINITY);
  if (!picked.ok || picked.picker.notShown.length > 0) return null;
  const code = [...picked.picker.ranges]
    .map(([p, ranges]) => [p.path, render(p.sf.text, ranges).kept] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(code)).digest("hex");
}

export function routeCode(candidate: Candidate, files: EvidenceFile[]): RouteCode {
  const got = pick(candidate, files, MAX_CODE);
  if (!got.ok) return got;
  const { picker } = got;
  const shown = new Map<string, Set<number>>();
  const out = [...picker.ranges].map(([p, ranges]) => {
    const r = render(p.sf.text, ranges);
    shown.set(p.path, r.lines);
    return { path: p.path, text: r.text };
  });
  const picked = [...picker.whole].map(([file, ranges]) => ({ file, ranges }));
  const { notShown, links, never } = picker;
  return { ok: true, files: out, shown, notShown, picked, links, never };
}
