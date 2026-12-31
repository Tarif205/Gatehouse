/**
 * How NestJS puts an address together out of its pieces, and which address a pattern means.
 *
 * The rules are the ones in Nest's own code (`route-path-factory.ts` in its core): the start that all
 * addresses share, then the version, the module, the controller and the method. An address that is left
 * out of the shared start is compared without its version.
 */

/** A version in the address. Null for a route that has none (`VERSION_NEUTRAL`). */
export type Version = string | null;
/** One address of a list, such as those that are left out of the shared start. No method means every one. */
export type Listed = { path: string; method?: string };

const withSlash = (p: string) => (p === "" || p.startsWith("/") || p.startsWith("{/") ? p : `/${p}`);
const join = (a: string, b: string) => (b === "" ? a : a.replace(/\/$/, "") + withSlash(b));

export function nestAddress(of: {
  /** `setGlobalPrefix("api")`, or "" without one. */
  start: string;
  leftOut: readonly Listed[];
  version: Version;
  /** The pieces after it: of the module, the controller and the method. */
  pieces: readonly string[];
  method: string;
}): { path: string; short: string } {
  const short = of.pieces.reduce(join, "").replace(/\/$/, "") || "/";
  const isLeftOut = of.leftOut.some((l) => isListed(l, short, of.method));
  const path = [isLeftOut ? "" : of.start, of.version ?? "", short].reduce(join, "");
  return { path: path.length > 1 ? path.replace(/\/$/, "") : path, short };
}

/** Whether an address is one of those that this pattern means. */
export const isListed = ({ path, method }: Listed, address: string, of: string): boolean =>
  (!method || method === of) && (asPattern(path)?.test(address) ?? false);

/**
 * Nest's patterns, in the old writing and the new one: `:id`, `:id?`, `(.*)`, `*rest`, `{/*rest}`. Undefined
 * for one that says more than that, as `:id(\\d+)` does.
 */
export function asPattern(path: string): RegExp | undefined {
  const text = withSlash(path.length > 1 ? path.replace(/\/+$/, "") : path) || "/";
  let out = "";
  let open = 0; // text that may be anything: more than a few of them would make a slow pattern
  let at = 0;
  for (const [t] of text.matchAll(/\/:\w+\?|\(\.\*\)|\*\w*|:\w+|[{}]|((?!\/:\w+\?)[^(){}*:?+[\]\\])+/g)) {
    at += t.length;
    if (t === "{") out += "(?:";
    else if (t === "}") out += ")?";
    else if (t.startsWith("/:")) out += "(?:\\/[^/]+)?";
    else if (t.startsWith(":")) out += "[^/]+";
    else if (t === "(.*)" || t.startsWith("*")) {
      out += t.length > 1 && t !== "(.*)" ? ".+" : ".*";
      open++;
    } else out += t.replace(/[.^$|/]/g, "\\$&");
  }
  if (at !== text.length || open > 3) return undefined;
  try {
    return new RegExp(`^${out}\\/?$`, "i");
  } catch {
    return undefined; // brackets that do not match
  }
}

/**
 * Whether something that runs for `pattern` and all below it may run for this address. When it is not
 * certain that it does not, it may.
 */
export function mayRunFor(pattern: string, address: string): boolean {
  const pieces = (p: string) => p.split("/").filter((s) => s !== "");
  const its = pieces(address);
  for (const [i, s] of pieces(pattern).entries()) {
    if (/[*({?+[]/.test(s)) return true;
    const x = its[i];
    if (x === undefined) return false;
    if (!s.startsWith(":") && !x.startsWith(":") && s.toLowerCase() !== x.toLowerCase()) return false;
  }
  return true;
}
