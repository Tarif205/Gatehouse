/**
 * How Next.js makes an address out of folders and files, and for which addresses a `matcher` counts.
 *
 * The rules are the ones in Next's own code (`normalizeAppPath`, and `path-to-regexp` for a matcher).
 *
 * A matcher is a pattern out of somebody's repository, so JavaScript's own engine for patterns never gets
 * it: one that is written badly, or on purpose, would keep that busy for ever. It is followed here, in a
 * time that only grows with its length and that of the address.
 */

/** Why a file has no address that can be listed. `private` is none at all. */
export type NoAddress = { why: "private" | "many" | "intercepts" | "odd" };

/** `["api", "(shop)", "orders", "[id]"]` becomes `/api/orders/{id}`. */
export function appAddress(folders: readonly string[]): string | NoAddress {
  if (folders.some((f) => f.startsWith("_"))) return { why: "private" };
  const parts = folders.map((f) => f.replaceAll("%5F", "_"));
  if (parts.some((p) => /^\(\.{1,3}\)/.test(p))) return { why: "intercepts" };
  return address(parts.filter((p) => !/^(\(.*\)|@.*)$/.test(p)));
}
/** `["api", "orders", "index"]` becomes `/api/orders`. Of the file's name without its ending. */
export function pagesAddress(parts: readonly string[]): string | NoAddress {
  return address(parts.at(-1) === "index" ? parts.slice(0, -1) : parts);
}
function address(parts: readonly string[]): string | NoAddress {
  if (parts.some((p) => /^\[\[?\.\.\./.test(p))) return { why: "many" };
  const named = /^\[([^[\]]+)\]$/;
  if (parts.some((p) => /[*?+(){}[\]\\!:|%\s]/.test(p.replace(named, "$1")))) return { why: "odd" };
  return `/${parts.map((p) => p.replace(named, "{$1}")).join("/")}`;
}

/** With `trailingSlash: true` an address ends with a slash, unless a file could be called like that. */
export const withSlash = (path: string): string =>
  /\/[^/.]+$/.test(path) && !path.startsWith("/.well-known/") ? `${path}/` : path;

// --- matchers -------------------------------------------------------------------------------

/** A pattern as a tree. `one` asks about a single character, and `ahead` looks without going on. */
type Pattern =
  | { is: "one"; of: (c: string) => boolean }
  | { is: "row"; parts: Pattern[] }
  | { is: "either"; ways: Pattern[] }
  | { is: "times"; part: Pattern; min: number; max: number }
  | { is: "ahead"; part: Pattern; isNot: boolean }
  | { is: "edge"; at: "start" | "end" };

const char = (c: string): Pattern => ({ is: "one", of: (x) => x === c });
const row = (...parts: Pattern[]): Pattern => ({ is: "row", parts });
const times = (part: Pattern, min: number, max = Number.POSITIVE_INFINITY): Pattern => ({
  is: "times",
  part,
  min,
  max,
});
/** What path-to-regexp takes for `:name`. */
const A_PART = times({ is: "one", of: (c) => !/[/#?]/.test(c) }, 1);
const MOST_TIMES = 100;
const MOST_LETTERS = 2000;

/** Nothing of ours went wrong when this is thrown: the pattern says more than we follow. */
class NotFollowed extends Error {}

/** The pattern between the brackets of `/((?!api|_next).*)`. */
class Brackets {
  private at = 0;
  constructor(private readonly text: string) {}

  read(): Pattern {
    const out = this.either();
    if (this.at < this.text.length) throw new NotFollowed();
    return out;
  }
  private has(s: string): boolean {
    if (!this.text.startsWith(s, this.at)) return false;
    this.at += s.length;
    return true;
  }
  private next(): string {
    const c = this.text[this.at++];
    if (c === undefined) throw new NotFollowed();
    return c;
  }
  private either(): Pattern {
    const ways = [this.row()];
    while (this.has("|")) ways.push(this.row());
    return ways.length === 1 ? (ways[0] as Pattern) : { is: "either", ways };
  }
  private row(): Pattern {
    const parts: Pattern[] = [];
    while (this.at < this.text.length && !/[|)]/.test(this.text[this.at] as string)) {
      parts.push(this.often(this.single()));
    }
    return row(...parts);
  }
  private often(part: Pattern): Pattern {
    const many = /^(?:([*+?])|\{(\d+)(,?)(\d*)\})\??/.exec(this.text.slice(this.at));
    if (!many) return part;
    this.at += many[0].length;
    const [, sign, from, more, to] = many;
    if (sign) return times(part, sign === "+" ? 1 : 0, sign === "?" ? 1 : undefined);
    const min = Number(from);
    const max = to ? Number(to) : more ? undefined : min;
    if (min > MOST_TIMES || (max ?? 0) > MOST_TIMES) throw new NotFollowed();
    return times(part, min, max);
  }
  private single(): Pattern {
    const c = this.next();
    if (c === "^" || c === "$") return { is: "edge", at: c === "^" ? "start" : "end" };
    if (c === ".") return { is: "one", of: (x) => x !== "\n" };
    if (c === "[") return this.list();
    if (c === "(") {
      const isAhead = this.has("?!") ? "not" : this.has("?=") ? "yes" : undefined;
      if (!isAhead && !this.has("?:") && this.has("?")) throw new NotFollowed(); // looks back, or has a name
      const part = this.either();
      if (!this.has(")")) throw new NotFollowed();
      return isAhead ? { is: "ahead", part, isNot: isAhead === "not" } : part;
    }
    if (/[*+?{]/.test(c)) throw new NotFollowed();
    return { is: "one", of: c === "\\" ? this.escaped() : (x) => x === c };
  }
  /** `\d`, `\.` and the like. One we do not know may mean anything. */
  private escaped(): (c: string) => boolean {
    const c = this.next();
    const known: Record<string, RegExp> = { d: /\d/, w: /\w/, s: /\s/, D: /\D/, W: /\W/, S: /\S/ };
    const set = known[c];
    if (set) return (x) => set.test(x);
    if (/[A-Za-z0-9]/.test(c)) throw new NotFollowed();
    return (x) => x === c;
  }
  /** `[^/.]` and `[a-z0-9_]` */
  private list(): Pattern {
    const isNot = this.has("^");
    const all: ((c: string) => boolean)[] = [];
    while (!this.has("]")) {
      const from = this.next();
      if (from === "\\") all.push(this.escaped());
      else if (/^-[^\]\\]/.test(this.text.slice(this.at))) {
        this.at++;
        const to = this.next();
        all.push((x) => from <= x && x <= to);
      } else all.push((x) => x === from);
    }
    return { is: "one", of: (x) => all.some((of) => of(x)) !== isNot };
  }
}

/** A whole matcher, in the writing of path-to-regexp: `/orders/:path*`, `/:lang(en|fr)/x`, `/a{/:b}?`. */
function patternOf(matcher: string): Pattern {
  const parts: Pattern[] = [];
  let at = 0;
  const sign = (): string => (/[*+?]/.test(matcher[at] ?? "") ? (matcher[at++] as string) : "");
  const name = (): boolean => {
    const found = matcher[at] === ":" && /^:\w+/.exec(matcher.slice(at));
    if (!found) return false;
    at += found[0].length;
    return true;
  };
  const brackets = (): Pattern | undefined => {
    if (matcher[at] !== "(") return undefined;
    const from = at + 1;
    for (let open = 0; ; at++) {
      const c = matcher[at];
      if (c === undefined) throw new NotFollowed();
      if (c === "\\") at++;
      else if (c === "(") open++;
      else if (c === ")" && --open === 0) break;
    }
    return new Brackets(matcher.slice(from, at++)).read();
  };
  const letters = (): Pattern[] => {
    const out: Pattern[] = [];
    while (at < matcher.length && !/[*+?{}(:]/.test(matcher[at] as string)) {
      if (matcher[at] === "\\") at++;
      out.push(char(matcher[at++] ?? ""));
    }
    return out;
  };
  /** `before` and `after` are repeated with it: `/orders/:path*` is any number of `/part`. */
  const often = (before: Pattern[], part: Pattern | undefined, after: Pattern[]): Pattern => {
    const how = sign();
    if (part === undefined)
      return how ? times(row(...before, ...after), ...range(how)) : row(...before, ...after);
    if (!/[*+]/.test(how)) return times(row(...before, part, ...after), how ? 0 : 1, 1);
    const more = times(row(...after, ...before, part), 0);
    return times(row(...before, part, more, ...after), how === "*" ? 0 : 1, 1);
  };
  while (at < matcher.length) {
    if (matcher[at] === "{") {
      at++;
      const before = letters();
      const part = name() ? (brackets() ?? A_PART) : brackets();
      const after = letters();
      if (matcher[at++] !== "}") throw new NotFollowed();
      parts.push(often(before, part, after));
      continue;
    }
    // The slash or the dot in front of a name belongs to it.
    const before = /^[/.][:(]/.test(matcher.slice(at, at + 2)) ? [char(matcher[at++] as string)] : [];
    const part = name() ? (brackets() ?? A_PART) : brackets();
    if (part) parts.push(often(before, part, []));
    else {
      const [first] = [matcher[at] === "\\" ? matcher[++at] : matcher[at]];
      if (first === undefined || (/[*+?{}:]/.test(first) && matcher[at - 1] !== "\\"))
        throw new NotFollowed();
      at++;
      parts.push(...before, char(first));
    }
  }
  return row(...parts);
}
const range = (how: string): [min: number, max?: number] => (how === "?" ? [0, 1] : how === "+" ? [1] : [0]);

/** One place in an address. Of `{id}` nobody knows more than that it is at least one character. */
type Place = string | "ANY" | "MORE";
const placesOf = (path: string): Place[] =>
  path.split(/(\{[^}]*\})/).flatMap((p) => (p.startsWith("{") ? ["ANY", "MORE"] : [...p]));
/** What a part of an address can be made of: all that a keyboard has, but for what ends it. */
const LETTERS = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter(
  (c) => !/[/#?]/.test(c),
);

/** `may`: for some value of `{id}`. `must`: for every one, which `(?!...)` takes to keep an address out. */
type How = "may" | "must";

class Walk {
  private readonly known = { may: new Map<Pattern, Places[]>(), must: new Map<Pattern, Places[]>() };
  constructor(private readonly text: readonly Place[]) {}

  /** Where the pattern can end when it starts at one of these places. */
  after(p: Pattern, from: Iterable<number>, how: How): Set<number> {
    const out = new Set<number>();
    for (const i of from) for (const x of this.afterOne(p, i, how)) out.add(x);
    return out;
  }
  /** Found once for each place, so that a pattern made of itself many times takes no longer. */
  private afterOne(p: Pattern, i: number, how: How): Places {
    const known = this.known[how].get(p) ?? [];
    this.known[how].set(p, known);
    known[i] ??= this.find(p, i, how);
    return known[i];
  }
  private find(p: Pattern, i: number, how: How): Places {
    switch (p.is) {
      case "one":
        return this.step(p.of, i, how);
      case "row":
        return p.parts.reduce<Places>((at, part) => this.after(part, at, how), new Set([i]));
      case "either":
        return new Set(p.ways.flatMap((way) => [...this.afterOne(way, i, how)]));
      case "times":
        return this.often(p, i, how);
      case "ahead": {
        const other = how === "may" ? "must" : "may";
        const isFound = this.afterOne(p.part, i, p.isNot ? other : how).size > 0;
        return new Set(isFound === p.isNot ? [] : [i]);
      }
      case "edge":
        return new Set(i === (p.at === "start" ? 0 : this.text.length) ? [i] : []);
    }
  }
  private step(of: (c: string) => boolean, i: number, how: How): Places {
    const place = this.text[i];
    if (place === undefined) return new Set();
    if (place !== "ANY" && place !== "MORE") return new Set(of(place) ? [i + 1] : []);
    if (!(how === "may" ? LETTERS.some(of) : LETTERS.every(of))) return new Set();
    const at = place === "ANY" ? i + 1 : i;
    return new Set(how === "may" ? [at, at + 1] : [at]); // it may be over here. For every value, it is not.
  }
  private often({ part, min, max }: Pattern & { is: "times" }, from: number, how: How): Places {
    let at: Places = new Set([from]);
    for (let n = 0; n < min; n++) at = this.after(part, at, how);
    const out = new Set(at);
    for (let n = min; n < max && at.size > 0; n++) {
      const next = this.after(part, at, how);
      // What takes any number of any letters takes the whole of `{id}`, however long that is.
      const isAny = (i: number) => this.text[i] === "MORE" && max === Number.POSITIVE_INFINITY;
      for (const i of at) if (how === "must" && isAny(i) && next.has(i)) next.add(i + 1);
      at = new Set([...next].filter((i) => !out.has(i)));
      for (const i of at) out.add(i);
    }
    return out;
  }
}
type Places = ReadonlySet<number>;

/** Whether what has this matcher may run for an address. When it is not certain that it does not, it may. */
export function mayRunFor(matcher: string, address: string): boolean {
  if (matcher.length + address.length > MOST_LETTERS) return true;
  let pattern: Pattern;
  try {
    pattern = patternOf(matcher);
  } catch (err) {
    if (err instanceof NotFollowed) return true;
    throw err;
  }
  const text = placesOf(address);
  const whole = row(pattern, times(char("/"), 0, 1));
  return new Walk(text).after(whole, [0], "may").has(text.length);
}
