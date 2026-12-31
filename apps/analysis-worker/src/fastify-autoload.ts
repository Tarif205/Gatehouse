/**
 * Which files `@fastify/autoload` would load from a folder, and with what prefix. By its own rules:
 * a folder's name is a part of the address, and a file named `index` stands for its whole folder.
 *
 * Only paths are looked at. Nothing is loaded.
 */
export type AutoloadOptions = {
  /** `routes/orders/list.js` is under `/orders`. */
  usesNames: boolean;
  autoHooks: boolean;
  cascadeHooks: boolean;
  overwriteHooks: boolean;
  /** `routes/_id` is `/:id`. */
  routeParams: boolean;
  maxDepth?: number;
};
/** `folder` is what the files of one folder share: its hooks. */
export type Autoloaded = { path: string; prefix: string; folder: string; hooks: string[] };

const SCRIPT = /\.[cm]?[tj]s$/i;
const TYPES_ONLY = /\.d\.[cm]?ts$/i;
const INDEX = /^index\.[cm]?[tj]s$/i;
const HOOKS = /^[_.]?auto_?hooks\.[cm]?[tj]s$/i;

export function autoloaded(paths: readonly string[], dir: string, o: AutoloadOptions): Autoloaded[] {
  const out: Autoloaded[] = [];
  const visit = (folder: string, prefix: string, depth: number, above: string[]) => {
    const start = folder === "" ? "" : `${folder}/`;
    const files: string[] = [];
    const folders = new Set<string>();
    for (const p of paths) {
      if (!p.startsWith(start)) continue;
      const [name = "", ...rest] = p.slice(start.length).split("/");
      if (rest.length > 0) folders.add(name);
      else if (SCRIPT.test(name) && !TYPES_ONLY.test(name)) files.push(name);
    }
    let hooks: string[] = [];
    if (o.autoHooks) {
      const own = files.find((f) => HOOKS.test(f));
      hooks = own && o.overwriteHooks ? [] : [...above];
      if (own) hooks.push(start + own);
    }
    const index = files.find((f) => INDEX.test(f));
    for (const f of index ? [index] : files.filter((x) => !HOOKS.test(x))) {
      out.push({ path: start + f, prefix: o.routeParams ? withParts(prefix) : prefix, folder, hooks });
    }
    if (o.maxDepth !== undefined && o.maxDepth <= depth) return;
    for (const name of folders) {
      const next = `${prefix === "" ? "/" : `${prefix}/`}${o.usesNames ? name : ""}`;
      visit(start + name, next.replace(/\/+/g, "/"), depth + 1, o.cascadeHooks ? hooks : []);
    }
  };
  visit(dir, "", 0, []);
  // Without names, only slashes are left of the folders, and they are no part of an address.
  return out.map((x) => (/^\/*$/.test(x.prefix) ? { ...x, prefix: "" } : x));
}
const withParts = (prefix: string) =>
  prefix.includes("__") ? prefix.replaceAll("__", ":") : prefix.replaceAll("/_", "/:");

/** The file that `fastify start` runs, in the scripts of a package.json, and the prefix it is given. */
export function startedByCli(packageJson: string): { file: string; prefix: string } | undefined {
  let scripts: Record<string, unknown>;
  try {
    scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> } | null)?.scripts ?? {};
  } catch {
    return undefined;
  }
  for (const s of Object.values(scripts)) {
    const command = typeof s === "string" ? s.match(/\bfastify start\b([^&|;]*)/)?.[1] : undefined;
    const file = command?.split(/\s+/).findLast((w) => SCRIPT.test(w));
    if (!command || !file) continue;
    return { file, prefix: command.match(/(?:--prefix|-x)[= ]\s*(\S+)/)?.[1] ?? "" };
  }
  return undefined;
}
