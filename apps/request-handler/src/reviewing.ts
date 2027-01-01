/**
 * The developer's decision on each proposed tool: approve, edit and approve, or reject.
 *
 * The agent's answer stays in `proposal` as it was written. What the developer approved is the
 * capability record, and every decision is written down beside it, so "what did the AI say?"
 * and "what did a person decide?" never become one answer.
 *
 * A blocking finding locks approval, and no edit unlocks it: the problem is in the app, so the
 * way out is to fix the app and analyze again (blueprint 8.5).
 *
 * Nothing here publishes. An approved tool is still in a draft version (publish-ticked.ts).
 */
import { randomUUID } from "node:crypto";
import {
  customerInAddress,
  identityInputs,
  type InputPlace,
  inputSchemaProblems,
  missingInputs,
  type NeededInput,
  notSuitable,
  pathParameters,
  placeOf,
  type Risk,
  resolveIdentityMechanism,
  riskOf,
  usualPlace,
} from "@packages/shared";
import type { TransactionSql } from "postgres";
import { z } from "zod";
import {
  counterpart,
  type Difference,
  differences,
  type Fate,
  fateOf,
  keepable,
  readReading,
  type Wording,
  type WithCode,
} from "./changes.js";
import { accessRelevantChange, type ComparedTool } from "./comparing.js";
import type { Sql } from "./db.js";

const decidedBy = z.string().trim().min(1).max(100);

export const decisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("approve"),
    decidedBy,
    /** The whole tool, as the developer read it. Nothing is filled in for them. */
    tool: z.strictObject({
      toolName: z.string().regex(/^[a-z][a-z0-9_]{2,48}$/, "use lower case letters, numbers and underscores"),
      description: z.string().trim().min(1).max(300),
      effect: z.string().trim().min(1).max(300),
      inputSchema: z.record(z.string(), z.unknown()),
      needsConfirmation: z.boolean(),
      safeToRepeat: z.boolean(),
    }),
    /** Asked for an address with a part to fill in: the app keeps customers to their own data. */
    ownershipChecked: z.boolean().optional(),
    /** Asked for an address that says who the customer is: fill that in from the pass, where the ID is the same. */
    fillFromPass: z.boolean().optional(),
  }),
  z.object({
    decision: z.literal("reject"),
    decidedBy,
    reason: z.string().trim().max(500).optional(),
  }),
]);
export type Decision = z.infer<typeof decisionSchema>;

/** Hand-written seed rows hold JSON as a string, and the worker's hold it as JSON. */
const stored = (value: unknown) => {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined; // unreadable, so every check that follows refuses it
  }
};

type Outcome<T = object> = ({ ok: true } & T) | { ok: false; reason: string };

/** What the developer cannot fix by editing. Empty when approval is possible. */
function locks(p: {
  apiPath: string;
  otherAddresses: unknown;
  blocking: string[];
  /** False when nobody looked at which inputs the code reads. Null for a tool written by hand. */
  inputsChecked: boolean | null;
}): string[] {
  const reasons = p.blocking.map((m) => `fix this first: ${m}`);
  if (p.inputsChecked === false) {
    reasons.push(
      "this was analyzed before Gatehouse checked which inputs your code needs, so it has to be analyzed again",
    );
  }
  // Without them, a value could turn this address into one the customer may not use.
  if (pathParameters(p.apiPath).length > 0 && !Array.isArray(p.otherAddresses)) {
    reasons.push(
      `this was analyzed before Gatehouse could fill in an address such as ${p.apiPath}, so it has to be analyzed again`,
    );
  }
  return reasons;
}

/** A filled-in address is not proof of ownership, and Gatehouse cannot see whose record it is. */
function ownershipOpen(apiPath: string, checked: unknown): string[] {
  const names = pathParameters(apiPath);
  if (names.length === 0 || checked === true) return [];
  return [
    `confirm that your app itself checks who "${names.join('", "')}" belongs to, because Gatehouse cannot`,
  ];
}

/** Never turned on by itself: only the developer knows whether both are the same ID. */
function fromPassOpen(apiPath: string, turnedOn: boolean): string[] {
  const { name } = customerInAddress(apiPath);
  if (!name || turnedOn) return [];
  return [
    `turn on filling in "${name}" from the customer's pass, after making sure that your app uses the same ID there`,
  ];
}

/** What is wrong with the tool itself. Asked at approval and again when the version goes live. */
export function toolProblems(tool: {
  apiPath: string;
  inputSchema: unknown;
  /** What the app's code reads, as the worker found it. An edit may not take one of those away. */
  needed?: NeededInput[] | null;
}): string[] {
  const problems = [
    ...inputSchemaProblems(tool.inputSchema, tool.apiPath),
    ...missingInputs(tool.inputSchema, tool.needed ?? []),
  ].map((why) => `the inputs cannot be used: ${why}`);
  for (const name of identityInputs(tool.inputSchema)) {
    problems.push(`the input "${name}" asks the caller who they are; that comes from the customer's pass`);
  }
  return problems;
}

/** Always by production's rules: a setting that only works on a developer's machine is not one to publish. */
function identityProblems(identity: unknown): string[] {
  const read = resolveIdentityMechanism(identity, { production: true });
  return read.ok ? [] : [read.reason];
}

/** Everything that keeps an approved record from being served. The last look before it is live. */
export async function whyNotServable(
  sql: TransactionSql<{ utc: Date }>,
  versionId: string,
): Promise<string[]> {
  const tools = await sql`
    select r.tool_name, r.api_method, r.api_path, r.other_addresses, r.customer_in_address, r.input_schema,
      r.identity_mechanism, p.needed_inputs, p.inputs_checked, p.input_schema as drafted_inputs,
      (select d.approved_tool->'ownershipChecked' from review_decision d where d.proposal_id = p.id
        order by d.created_at desc limit 1) as ownership_checked,
      coalesce(array_agg(f.message) filter (where f.level = 'blocking'), '{}') as blocking
    from capability_record r
      left join proposal p on p.capability_record_id = r.id
      left join finding f on f.proposal_id = p.id
    where r.version_id = ${versionId} and r.status = 'approved'
    group by r.id, p.id order by r.tool_name`;
  if (tools.length === 0) return ["no tool in this version is approved"];
  return tools.flatMap((t) =>
    [
      ...unsuitable(t, stored(t.input_schema)),
      ...locks({
        apiPath: t.api_path,
        otherAddresses: t.other_addresses,
        blocking: t.blocking,
        inputsChecked: t.inputs_checked,
      }),
      ...ownershipOpen(t.api_path, t.ownership_checked),
      ...fromPassOpen(t.api_path, t.customer_in_address === customerInAddress(t.api_path).name),
      ...toolProblems({
        apiPath: t.api_path,
        inputSchema: stored(t.input_schema),
        needed: t.needed_inputs,
      }),
      ...identityProblems(stored(t.identity_mechanism)),
    ].map((why) => `${t.tool_name}: ${why}`),
  );
}

/** A sign-in or password route. The AI's own first inputs count too, so an edit cannot hide a password. */
const unsuitable = (
  row: { api_method?: string; api_path?: string; drafted_inputs?: unknown; needed_inputs?: NeededInput[] },
  inputSchema: unknown,
): string[] => {
  const why = notSuitable({
    method: row.api_method ?? "",
    path: row.api_path ?? "",
    schemas: [inputSchema, stored(row.drafted_inputs)],
    needed: row.needed_inputs,
  });
  return why ? [`not suitable as a tool: ${why}`] : [];
};

export async function decide(
  sql: Sql,
  projectSlug: string,
  proposalId: string,
  d: Decision,
): Promise<Outcome<{ versionId: string }>> {
  return await sql.begin((tx) => decideIn(tx, projectSlug, proposalId, d));
}

/** The same inside a larger change, which has to undo everything when this refuses. */
export async function decideIn(
  tx: TransactionSql<{ utc: Date }>,
  projectSlug: string,
  proposalId: string,
  d: Decision,
): Promise<Outcome<{ versionId: string }>> {
  const [p] = await tx`
      select p.api_method, p.api_path, p.needed_inputs, p.inputs_checked, p.input_schema as drafted_inputs,
        r.id as record_id, r.version_id, r.other_addresses
      from proposal p left join capability_record r on r.id = p.capability_record_id
      where p.id = ${proposalId} and p.project_slug = ${projectSlug}`;
  if (!p) return { ok: false, reason: "no such proposal for this app" };
  if (!p.record_id) {
    return { ok: false, reason: "this proposal did not become a tool, so there is nothing to decide" };
  }
  // Locked, so a decision and a publish of the same version cannot pass each other.
  const [version] = await tx`select status from version where id = ${p.version_id} for update`;
  if (version?.status !== "draft") {
    return { ok: false, reason: "that version has been published, so its tools can no longer be changed" };
  }

  if (d.decision === "approve") {
    const blocking = await tx`
        select message from finding where proposal_id = ${proposalId} and level = 'blocking'`;
    const problems = [
      ...unsuitable(p, d.tool.inputSchema),
      ...locks({
        apiPath: p.api_path,
        otherAddresses: p.other_addresses,
        blocking: blocking.map((f) => f.message),
        inputsChecked: p.inputs_checked,
      }),
      ...ownershipOpen(p.api_path, d.ownershipChecked),
      ...fromPassOpen(p.api_path, d.fillFromPass === true),
      ...toolProblems({
        apiPath: p.api_path,
        inputSchema: d.tool.inputSchema,
        needed: p.needed_inputs,
      }),
    ];
    const [taken] = await tx`
        select 1 from capability_record
        where version_id = ${p.version_id} and tool_name = ${d.tool.toolName} and id <> ${p.record_id}`;
    if (taken) problems.push(`another tool in this version is already called "${d.tool.toolName}"`);
    if (problems.length > 0) return { ok: false, reason: `cannot approve: ${problems.join("; ")}` };

    await tx`
        update capability_record set status = 'approved', access_review = 'not_required',
          tool_name = ${d.tool.toolName}, description = ${d.tool.description}, effect = ${d.tool.effect},
          input_schema = ${tx.json(d.tool.inputSchema as Record<string, never>)},
          needs_confirmation = ${d.tool.needsConfirmation}, safe_to_repeat = ${d.tool.safeToRepeat},
          customer_in_address = ${customerInAddress(p.api_path).name}
        where id = ${p.record_id}`;
  } else {
    await tx`
        update capability_record set status = 'rejected', access_review = 'not_required'
        where id = ${p.record_id}`;
  }
  // The comparison with the live version was made for a different set of tools.
  await tx`update version set access_prepared = false where id = ${p.version_id}`;
  await tx`
      insert into review_decision (id, proposal_id, decision, decided_by, reason, approved_tool)
      values (${randomUUID()}, ${proposalId}, ${d.decision}, ${d.decidedBy},
        ${d.decision === "reject" ? (d.reason ?? null) : null},
        ${
          d.decision === "approve"
            ? tx.json({
                ...d.tool,
                ...(pathParameters(p.api_path).length > 0 && { ownershipChecked: d.ownershipChecked }),
                ...(customerInAddress(p.api_path).name && { fillFromPass: d.fillFromPass }),
              } as never)
            : null
        })`;
  return { ok: true, versionId: p.version_id };
}

export type ReviewedTool = {
  proposalId: string;
  status: "proposed" | "approved" | "rejected";
  /** Why this can never be a tool, such as a sign-in route. It is also the first of `locks`. */
  notSuitable: string | null;
  /** Why approval is locked, whatever the developer edits. */
  locks: string[];
  /** What the developer still has to answer in the form. Empty when a tick alone is enough. */
  open: string[];
  /** From a fixed rule, never from the AI. */
  risk: Risk;
  /** Beside the version that is live now. Only an unchanged tool keeps its customers. */
  comparison: Comparison;
  /** The live tool on the same route when that has another name. For its customers this is a new tool. */
  insteadOf: string | null;
  /** What is different from that live tool, for a person to read. Empty for a tool that is really new. */
  differences: Difference[];
  /** The live tool's words, when nothing else is different. The developer may put them back (keep-wording.ts). */
  liveWording: Wording | null;
  /** Who did that last. Null when nobody did. */
  wordingKept: { by: string; at: string } | null;
  /** Its inputs that the app does not look for in the usual place, and where each is sent instead. */
  sentElsewhere: { name: string; place: InputPlace }[];
  /** The parts of its address that are filled in for each call. */
  addressInputs: string[];
  /** The one of those that says who the customer is, so that only the pass can fill it in. */
  customerInAddress: string | null;
  tool: Extract<Decision, { decision: "approve" }>["tool"];
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
};
export type Review = {
  version: { id: string; number: number; status: string } | null;
  /** Whether somebody chose how the app learns who the customer is. Nothing is published before. */
  identityChosen: boolean;
  /** What publishing replaces. Null when nothing is live. */
  live: {
    id: string;
    number: number;
    toolNames: string[];
    /** Each live tool, and what this analysis knows about it (changes.ts). */
    tools: { toolName: string; fate: Fate }[];
    /** The same code as the live version was made from, so what differs is how it was put into words. */
    sameCode: boolean;
  } | null;
  tools: ReviewedTool[];
};
type Comparison = "new" | "changed" | "unchanged";

// biome-ignore lint/suspicious/noExplicitAny: a row of the query below
type Row = any;
function lockedFor(r: Row): Pick<ReviewedTool, "notSuitable" | "locks"> {
  const [never = null] = unsuitable(r, stored(r.input_schema));
  const others = locks({
    apiPath: r.api_path,
    otherAddresses: r.other_addresses,
    blocking: r.blocking,
    inputsChecked: r.inputs_checked,
  });
  return { notSuitable: never, locks: never ? [never, ...others] : others };
}
/** Only inputs that the tool asks for. Those in the path are filled in there and go nowhere else. */
function elsewhere(r: Row): ReviewedTool["sentElsewhere"] {
  const names = Object.keys((stored(r.input_schema) as { properties?: object } | null)?.properties ?? {});
  const inPath = pathParameters(r.api_path);
  return names
    .filter((name) => !inPath.includes(name))
    .map((name) => ({ name, place: placeOf(name, r.api_method, r.input_places) }))
    .filter(({ place }) => place !== usualPlace(r.api_method));
}
/** What approval would refuse until somebody opens the form. */
const openQuestions = (r: Row): string[] => [
  ...(r.unsettled ? ["answer what the code did not settle"] : []),
  ...ownershipOpen(r.api_path, false),
  ...fromPassOpen(r.api_path, false),
  ...toolProblems({ apiPath: r.api_path, inputSchema: stored(r.input_schema), needed: r.needed_inputs }),
];

/** One analysis as the developer reviews it. Undefined when there is no such analysis. */
export async function readReview(
  sql: Sql | TransactionSql<{ utc: Date }>,
  projectSlug: string,
  number: number,
): Promise<Review | undefined> {
  const [job] = await sql`select id from job where project_slug = ${projectSlug} and number = ${number}`;
  if (!job) return undefined;
  const rows = await sql`
    select p.id as proposal_id, p.api_path, p.needed_inputs, p.inputs_checked, p.input_schema as drafted_inputs,
      p.needs_confirmation = 'unknown' or p.safe_to_repeat = 'unknown' as unsettled, r.*, v.number as version_number, v.status as version_status,
      d.decided_by, d.created_at as decided_at, d.reason,
      p.code_hash, k.kept_by, k.created_at as kept_at,
      array(select message from finding f where f.proposal_id = p.id and f.level = 'blocking') as blocking
    from proposal p
      join capability_record r on r.id = p.capability_record_id
      join version v on v.id = r.version_id
      left join lateral (select * from review_decision where proposal_id = p.id
        order by created_at desc limit 1) d on true
      left join lateral (select * from kept_wording where proposal_id = p.id
        order by created_at desc limit 1) k on true
    where p.job_id = ${job.id} order by p.api_path, p.api_method`;
  const [project] = await sql`select identity_mechanism from project where slug = ${projectSlug}`;
  const live = await sql`
    select v.id as version_id, v.number, r.*, p.code_hash from version v
      left join capability_record r on r.version_id = v.id and r.status = 'approved'
      left join proposal p on p.capability_record_id = r.id
    where v.project_slug = ${projectSlug} and v.status = 'live' order by r.tool_name`;
  const compare = (r: { tool_name?: string }): Comparison => {
    const before = live.find((t) => t.tool_name === r.tool_name);
    if (!before) return "new";
    return accessRelevantChange(before as unknown as ComparedTool, r as unknown as ComparedTool)
      ? "changed"
      : "unchanged";
  };
  const side = (r: Row): WithCode => ({
    toolName: r.tool_name,
    method: r.api_method,
    path: r.api_path,
    description: r.description,
    effect: r.effect,
    inputSchema: stored(r.input_schema),
    needsConfirmation: r.needs_confirmation,
    safeToRepeat: r.safe_to_repeat,
    inputPlaces: r.input_places,
    codeHash: r.code_hash ?? null,
    connectionType: r.connection_type,
  });
  const isDraft = rows[0]?.version_status === "draft";
  const liveSides = live.filter((t) => t.tool_name).map(side);
  const proposed = rows.map(side);
  const reading = live[0] && (await readReading(sql, job.id, live[0].version_id));
  const beside = (r: Row) => {
    const now = side(r);
    const before = counterpart(now, liveSides, proposed);
    return {
      insteadOf: before && before.toolName !== now.toolName ? before.toolName : null,
      differences: before ? differences(before, now) : [],
      // Not once somebody decided about it: what was approved is on record in its own words.
      liveWording: before && isDraft && r.status === "proposed" ? keepable(before, now) : null,
      wordingKept: r.kept_by ? { by: r.kept_by, at: r.kept_at.toISOString() } : null,
    };
  };
  const first = rows[0];
  return {
    version: first
      ? { id: first.version_id, number: first.version_number, status: first.version_status }
      : null,
    identityChosen: project?.identity_mechanism != null,
    live: live[0]
      ? {
          id: live[0].version_id,
          number: live[0].number,
          toolNames: liveSides.map((t) => t.toolName),
          tools: liveSides.map((t) => ({
            toolName: t.toolName,
            fate: reading
              ? fateOf(t, proposed, reading)
              : { kind: "unsure" as const, why: "nothing was read" },
          })),
          sameCode: reading?.sameCode ?? false,
        }
      : null,
    tools: rows.map((r) => ({
      proposalId: r.proposal_id,
      status: r.status,
      ...lockedFor(r),
      open: r.status === "approved" ? [] : openQuestions(r),
      risk: riskOf({
        method: r.api_method,
        path: r.api_path,
        toolName: r.tool_name,
        safeToRepeat: r.safe_to_repeat,
      }),
      comparison: compare(r),
      ...beside(r),
      sentElsewhere: elsewhere(r),
      addressInputs: pathParameters(r.api_path),
      customerInAddress: customerInAddress(r.api_path).name,
      tool: {
        toolName: r.tool_name,
        description: r.description,
        effect: r.effect,
        inputSchema: stored(r.input_schema) as Record<string, unknown>,
        needsConfirmation: r.needs_confirmation,
        safeToRepeat: r.safe_to_repeat,
      },
      decidedBy: r.decided_by,
      decidedAt: r.decided_at?.toISOString() ?? null,
      reason: r.reason,
    })),
  };
}
