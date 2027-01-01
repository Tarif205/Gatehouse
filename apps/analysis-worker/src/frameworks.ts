/**
 * Which web framework an app uses, and what to tell the developer when no route was understood.
 *
 * Only names in `package.json` and file endings are looked at. It decides nothing: it is there so
 * that "we found nothing" says why, before any AI is asked.
 */
import type { EvidenceFile } from "./analyse.js";
import type { RouteNote } from "./values.js";

/** Packages that say it, most telling first: a NestJS app has Express in it too. */
const PACKAGES: [name: string, framework: string][] = [
  ["@nestjs/core", "NestJS"],
  ["next", "Next.js"],
  ["fastify", "Fastify"],
  ["koa", "Koa"],
  ["hono", "Hono"],
  ["@hapi/hapi", "hapi"],
  ["restify", "Restify"],
  ["@adonisjs/core", "AdonisJS"],
  ["@trpc/server", "tRPC"],
  ["@apollo/server", "GraphQL"],
  ["@nestjs/graphql", "GraphQL"],
  ["graphql-yoga", "GraphQL"],
  ["nuxt", "Nuxt"],
  ["@sveltejs/kit", "SvelteKit"],
  ["elysia", "Elysia"],
  ["express", "Express"],
];
const LANGUAGES: Record<string, string> = {
  py: "Python",
  rb: "Ruby",
  php: "PHP",
  java: "Java",
  kt: "Kotlin",
  go: "Go",
  cs: "C#",
  rs: "Rust",
};

export type Seen = { framework: string; file: string; line: number };
export function frameworksSeen(files: readonly EvidenceFile[]): Seen[] {
  const seen: Seen[] = [];
  for (const [name, framework] of PACKAGES) {
    for (const f of files) {
      if (!/(^|\/)package\.json$/.test(f.path) || !f.text) continue;
      let packages: Record<string, unknown>;
      try {
        const read = JSON.parse(f.text) as { dependencies?: Record<string, unknown> } | null;
        packages = read?.dependencies ?? {};
      } catch {
        continue;
      }
      if (!Object.hasOwn(packages, name) || seen.some((s) => s.framework === framework)) continue;
      const at = f.text.split("\n").findIndex((l) => l.includes(`"${name}"`));
      seen.push({ framework, file: f.path, line: at + 1 });
    }
  }
  return seen;
}

/** The language most files are in, when it is one we cannot read. */
function otherLanguage(files: readonly EvidenceFile[]): string | undefined {
  const count = new Map<string, number>();
  for (const f of files) {
    const ending = f.path.split(".").pop() ?? "";
    const language = /^(ts|tsx|js|mjs|cjs)$/.test(ending) ? "ours" : LANGUAGES[ending];
    if (language) count.set(language, (count.get(language) ?? 0) + 1);
  }
  const [most] = [...count].sort((a, b) => b[1] - a[1]);
  return most && most[0] !== "ours" ? most[0] : undefined;
}

const CAN_READ = ["Express", "Fastify", "NestJS", "Next.js"];

/** Said beside the tools that were found: a framework whose routes are not among them. */
export function unreadFrameworks(files: readonly EvidenceFile[]): RouteNote[] {
  return frameworksSeen(files)
    .filter((s) => !CAN_READ.includes(s.framework))
    .map((s) => ({
      file: s.file,
      line: s.line,
      message: `This code uses ${s.framework}, whose routes Gatehouse cannot read yet. Only those that an openapi.json describes are here.`,
    }));
}

export function whyNoRoutes(args: {
  files: readonly EvidenceFile[];
  notes: readonly RouteNote[];
  openapiProblem?: string;
}): { status: "not_supported" | "no_routes"; reason: string } {
  const seen = frameworksSeen(args.files).map((s) => s.framework);
  const others = seen.filter((f) => !CAN_READ.includes(f));
  const language = otherLanguage(args.files);
  const [note] = args.notes;
  const ours = seen.filter((f) => CAN_READ.includes(f)).join(" and ") || "a web framework";
  /** Known, and not read yet. Nothing broke, so it is not called a failure. */
  const unsupported = others.length > 0 ? others.join(" and ") : language;
  const why = unsupported
    ? `Not supported yet – this looks like ${/^[AEIOU]/.test(unsupported) ? "an" : "a"} ${unsupported} app.` +
      (others.length > 0 ? "" : " Gatehouse reads TypeScript and JavaScript.")
    : note
      ? `No routes found. This code uses ${ours}, but its routes could not be followed. ${note.file} line ${note.line}: ${note.message}`
      : seen.length > 0
        ? `No routes found. This code uses ${ours}, but no route is in it.`
        : "No routes found. No web framework that Gatehouse knows is in this code.";
  const has = args.files.some((f) => /(^|\/)openapi\.json$/i.test(f.path));
  const next = !has
    ? "You can add a file named openapi.json that describes your API, commit it, and analyze again."
    : args.openapiProblem
      ? `Your openapi.json did not help: ${args.openapiProblem}.`
      : "Your openapi.json has no operations in it.";
  return {
    status: unsupported ? "not_supported" : "no_routes",
    reason: `${why} Nothing was sent to the AI. ${next}`,
  };
}
