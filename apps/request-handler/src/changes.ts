/**
 * What is different from the version that is live now, after the code was analyzed again.
 *
 * A live tool that this analysis does not propose is only called gone when the code was read in
 * full, is newer, comes from the same place, and has no such route. In every other case the page
 * says what is known instead: a tool that an unfinished analysis missed is still in the app.
 *
 * The list of routes comes from ordinary code, never from the AI.
 */
import { isDeepStrictEqual } from "node:util";
import { type InputPlaces, pathParameters, placeOf } from "@packages/shared";
import type { TransactionSql } from "postgres";
import type { Sql } from "./db.js";

/** One tool, live or proposed, as both sides are compared. */
export type Side = {
  toolName: string;
  method: string;
  path: string;
  description: string;
  effect: string;
  inputSchema: unknown;
  needsConfirmation: boolean;
  safeToRepeat: boolean;
  /** Where inputs are sent that the app does not look for in the usual place. */
  inputPlaces?: InputPlaces | null;
};
export type Difference = { what: string; before: string; after: string };
export type Fate =
  /** Proposed again, under its own name or another one. */
  | { kind: "proposed"; as: string }
  /** Its route is there, and the AI has not finished with it. */
  | { kind: "not_done" }
  /** Its route is there, and no tool came of it this time. */
  | { kind: "no_tool"; why: string }
  | { kind: "gone" }
  /** Not found, and this analysis cannot tell whether it is still there. */
  | { kind: "unsure"; why: string };

/** The same route, whatever the parts to fill in are called. */
const route = (method: string, path: string) => `${method.toUpperCase()} ${path.replace(/\{[^}]*\}/g, "{}")}`;
export const sameRoute = (a: Pick<Side, "method" | "path">, b: Pick<Side, "method" | "path">) =>
  route(a.method, a.path) === route(b.method, b.path);

const yesNo = (v: boolean) => (v ? "Yes" : "No");
function inputsInWords(schema: unknown): string {
  const s = (schema ?? {}) as { properties?: Record<string, { type?: unknown }>; required?: string[] };
  const names = Object.entries(s.properties ?? {}).map(
    ([name, v]) => `${name} (${v?.type ?? "any"}${s.required?.includes(name) ? ", required" : ""})`,
  );
  return names.sort().join(", ") || "none";
}

/** Where each input is sent that is not a part of the path. */
function placesOf({ method, path, inputSchema, inputPlaces }: Side): Map<string, string> {
  const names = Object.keys((inputSchema as { properties?: object } | null)?.properties ?? {});
  const inPath = pathParameters(path);
  return new Map(
    names
      .filter((name) => !inPath.includes(name))
      .map((name) => [
        name,
        placeOf(name, method, inputPlaces) === "query" ? "in the address" : "in the request’s body",
      ]),
  );
}
/** The inputs of both tools that are sent in another place now. */
function movedInputs(live: Side, now: Side): { name: string; before: string; after: string }[] {
  const is = placesOf(now);
  return [...placesOf(live)].flatMap(([name, before]) => {
    const after = is.get(name);
    return after && after !== before ? [{ name, before, after }] : [];
  });
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** Below these a key is a name that somebody chose, also when it is "description". */
const NAMES = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** And below these is another schema, or a list of them. Anything else is a value, and stays as it is. */
const SCHEMAS = new Set([
  "items",
  "prefixItems",
  "contains",
  "additionalProperties",
  "propertyNames",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
]);
/**
 * Takes the words about a tool's inputs apart from what those are: their names, types and limits, and
 * which are required. In which order the required ones are listed makes no difference. `words` has
 * each text by the input it is about, such as `address.city`.
 */
function apart(
  schema: unknown,
  at = "",
  words = new Map<string, string>(),
): { takes: unknown; words: typeof words } {
  const inner = (v: unknown, where: string) => apart(v, where, words).takes;
  if (Array.isArray(schema)) return { takes: schema.map((v, i) => inner(v, `${at}[${i + 1}]`)), words };
  if (!isObject(schema)) return { takes: schema, words };
  const takes: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(schema)) {
    if (v === undefined) continue;
    if (key === "description" && typeof v === "string") words.set(at || "all inputs", v);
    else if (key === "required" && Array.isArray(v)) {
      if (v.length > 0) takes.required = [...v].sort();
    } else if (NAMES.has(key) && isObject(v)) {
      const start = `${at && `${at}.`}${key === "properties" ? "" : `${key}.`}`;
      takes[key] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, inner(s, start + name)]));
    } else takes[key] = SCHEMAS.has(key) ? inner(v, `${at}[${key}]`) : v;
  }
  return { takes, words };
}

/** What a person has to read to see what changed, in the order of how much it matters. */
export function differences(live: Side, now: Side): Difference[] {
  const all: Difference[] = [
    { what: "Name", before: live.toolName, after: now.toolName },
    { what: "Address", before: `${live.method} ${live.path}`, after: `${now.method} ${now.path}` },
    { what: "What it does", before: live.effect, after: now.effect },
    {
      what: "Asks the customer first",
      before: yesNo(live.needsConfirmation),
      after: yesNo(now.needsConfirmation),
    },
    { what: "Safe to repeat", before: yesNo(live.safeToRepeat), after: yesNo(now.safeToRepeat) },
    { what: "Inputs", before: inputsInWords(live.inputSchema), after: inputsInWords(now.inputSchema) },
    { what: "Description", before: live.description, after: now.description },
  ];
  const found = all.filter((d) => d.before !== d.after);
  const [was, is] = [apart(live.inputSchema), apart(now.inputSchema)];
  if (!found.some((d) => d.what === "Inputs") && !isDeepStrictEqual(was.takes, is.takes)) {
    found.push({ what: "Inputs", before: "the same names", after: "other limits" });
  }
  const moved = movedInputs(live, now);
  if (moved.length > 0) {
    const say = (side: "before" | "after") => moved.map((m) => `${m.name}: ${m[side]}`).join(", ");
    found.push({ what: "Where inputs are sent", before: say("before"), after: say("after") });
  }
  const names = [...new Set([...was.words.keys(), ...is.words.keys()])].sort();
  const reworded = names.filter((n) => was.words.get(n) !== is.words.get(n));
  const list = ({ words }: typeof was) =>
    reworded.map((n) => `${n}: ${words.get(n) || "nothing"}`).join("; ");
  if (reworded.length > 0) found.push({ what: "Input descriptions", before: list(was), after: list(is) });
  return found;
}

/**
 * The words a person reads. For the customers' access, another name or effect is another tool. The
 * inputs are here for the words about them: everything else in them is the same.
 */
export type Wording = Pick<Side, "toolName" | "effect" | "description" | "inputSchema">;
/** `codeHash`: of the route and its helpers. Null when nobody can say whether they are the same. */
export type WithCode = Side & { codeHash: string | null; connectionType: string };

/** The live tool's words, when nothing but those is different. Null in every other case. */
export function keepable(live: WithCode, now: WithCode): Wording | null {
  const [was, is] = [apart(live.inputSchema), apart(now.inputSchema)];
  const isSame =
    live.codeHash !== null &&
    live.codeHash === now.codeHash &&
    live.method === now.method &&
    live.path === now.path &&
    live.connectionType === now.connectionType &&
    live.needsConfirmation === now.needsConfirmation &&
    live.safeToRepeat === now.safeToRepeat &&
    isDeepStrictEqual(was.takes, is.takes) &&
    movedInputs(live, now).length === 0;
  const isReworded =
    live.toolName !== now.toolName ||
    live.effect !== now.effect ||
    live.description !== now.description ||
    !isDeepStrictEqual(was.words, is.words);
  const { toolName, effect, description, inputSchema } = live;
  return isSame && isReworded ? { toolName, effect, description, inputSchema } : null;
}

/** Which live tool a proposed one takes the place of: the one with its name, or else with its route. */
export function counterpart<T extends Side>(now: Side, live: T[], proposed: Side[]): T | undefined {
  return (
    live.find((t) => t.toolName === now.toolName) ??
    live.find((t) => sameRoute(t, now) && !proposed.some((p) => p.toolName === t.toolName))
  );
}

/** What this analysis knows about the app's routes. */
export type Reading = {
  /** Why a route that is not in the list could still be in the app. Null when there is no reason. */
  doubt: string | null;
  routes: { method: string; path: string }[];
  proposals: { method: string; path: string; outcome: string; canRetry: boolean }[];
};
const NO_TOOL: Record<string, string> = {
  rejected: "the AI’s draft failed our checks",
  dismissed: "the AI did not see it as something a customer does",
  undrafted: "the AI gave no usable answer",
};

export function fateOf(live: Side, proposed: Side[], r: Reading): Fate {
  const again =
    proposed.find((p) => p.toolName === live.toolName) ?? proposed.find((p) => sameRoute(p, live));
  if (again) return { kind: "proposed", as: again.toolName };
  const answer = r.proposals.find((p) => sameRoute(p, live));
  if (answer?.canRetry) return { kind: "not_done" };
  if (answer) return { kind: "no_tool", why: NO_TOOL[answer.outcome] ?? "no tool came of it" };
  if (r.routes.some((x) => sameRoute(x, live))) return { kind: "not_done" };
  return r.doubt ? { kind: "unsure", why: r.doubt } : { kind: "gone" };
}

/** Reads what the analysis saw, and whether that is enough to say that something is gone. */
export async function readReading(
  sql: Sql | TransactionSql<{ utc: Date }>,
  jobId: string,
  liveVersionId: string,
): Promise<Reading & { sameCode: boolean }> {
  const [job] = await sql`
    select j.*, i.job_id is not null as was_read, i.work_list, i.route_notes, i.excluded_files,
      i.openapi_operations from job j left join source_index i on i.job_id = j.id where j.id = ${jobId}`;
  // The analysis the live version came from. A version that was written by hand has none.
  const [before] = await sql`
    select j.*, i.openapi_operations from capability_record r
      join proposal p on p.capability_record_id = r.id join job j on j.id = p.job_id
      left join source_index i on i.job_id = j.id
    where r.version_id = ${liveVersionId} limit 1`;
  const [live] = await sql`select published_at from version where id = ${liveVersionId}`;
  const proposals = await sql`
    select api_method as method, api_path as path, outcome, can_retry from proposal where job_id = ${jobId}`;

  const place = (j: typeof job) => [j?.source_repo ?? null, j?.source_subpath ?? null, j?.source_ref];
  const unread = (job?.route_notes?.length ?? 0) + (job?.excluded_files?.length ?? 0);
  const older = before
    ? job?.number < before.number
    : live?.published_at && job?.created_at < live.published_at;
  const doubts: [unknown, string][] = [
    [!["ready_for_review", "incomplete"].includes(job?.status), "this analysis did not finish"],
    [!job?.was_read, "there is no list of what this analysis read"],
    [older, "this analysis is older than the live version"],
    [
      before && !isDeepStrictEqual(place(job), place(before)),
      "the live version came from another folder, branch or repository",
    ],
    [unread > 0, "some routes or files could not be read"],
    [
      before?.openapi_operations?.length > 0 && !job?.openapi_operations?.length,
      "no openapi.json could be read this time",
    ],
  ];
  return {
    doubt: doubts.find(([yes]) => yes)?.[1] ?? null,
    routes: job?.work_list ?? [],
    proposals: proposals.map((p) => ({
      method: p.method,
      path: p.path,
      outcome: p.outcome,
      canRetry: p.can_retry,
    })),
    sameCode:
      !!before?.commit_sha &&
      before.id !== jobId &&
      before.commit_sha === job?.commit_sha &&
      isDeepStrictEqual(place(job).slice(0, 2), place(before).slice(0, 2)),
  };
}
