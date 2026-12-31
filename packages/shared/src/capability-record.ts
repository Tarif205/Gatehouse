/**
 * The capability record: one tool.
 *
 * Blueprint section 11 ("Capability record (one tool)") defines the fields; section 16.4
 * adds `connectionType`. This is the ONLY place the shape is defined, so the tool runtime
 * and any seed or test agree about it.
 *
 * Nothing here is specific to any app or industry. What differs per app is the DATA in a
 * record, never the code that reads it (blueprint section 3.1, the flexibility rule).
 */
import { z } from "zod";

/**
 * How the customer's identity reaches the developer's app. Per app, decided 19 Dec
 * (03 section 13). Three modes, and the runtime treats them as a closed set:
 *
 *  A `signed_token`    - DEFAULT. We mint a short-lived token naming the customer and
 *                        send it in a header. The app verifies it against our published
 *                        public key, so the app trusts the signature, not the network.
 *  B `forwarded_token` - Where the app already issues its own user tokens, we relay the
 *                        customer's own token so the app's existing checks apply unchanged.
 *  C `header`          - A plain header carrying the customer id. LOCAL FIXTURES ONLY.
 *                        Anything on the path can forge it, so production must refuse it.
 */
export const identityMechanismSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("signed_token"),
    /** Header the token is sent in, e.g. `x-platform-identity`. */
    header: z.string().min(1),
    /** What the app expects to see in the token's `aud`, so a token for app X is useless at app Y. */
    audience: z.string().min(1),
    /** How long the token is valid. Short on purpose; a stolen token expires quickly. */
    ttlSeconds: z.number().int().positive().max(300).default(60),
  }),
  z.object({
    type: z.literal("forwarded_token"),
    header: z.string().min(1),
    /** Prefix the app expects, e.g. `Bearer`. Empty means send the token bare. */
    scheme: z.string().default("Bearer"),
  }),
  z.object({
    type: z.literal("header"),
    name: z.string().min(1),
  }),
]);
export type IdentityMechanism = z.infer<typeof identityMechanismSchema>;

/** Mode C is forgeable by anything on the path, so it is for local fixtures only. */
export const DEV_ONLY_IDENTITY_TYPES = ["header"] as const;

/** Who signs the pass that an app checks. The runtime writes it in, and the website shows it. */
export const passIssuer = () => process.env.PLATFORM_ISSUER ?? "https://platform.local";

/**
 * Reads a stored identity mechanism and decides whether it may be used.
 *
 * Fails CLOSED. In production a record whose mechanism is missing, unreadable, or mode C
 * is refused - it never falls back to a plain header (03 section 13). The refusal happens
 * before any call is built, so a refused record means the app is never reached at all.
 */
export function resolveIdentityMechanism(
  raw: unknown,
  opts: { production: boolean },
): { ok: true; mechanism: IdentityMechanism } | { ok: false; reason: string } {
  const parsed = identityMechanismSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: "This tool has no usable identity setting, so it cannot be called safely.",
    };
  }
  const isDevOnly = (DEV_ONLY_IDENTITY_TYPES as readonly string[]).includes(parsed.data.type);
  if (isDevOnly && opts.production) {
    return {
      ok: false,
      reason: "This tool uses a development-only identity setting, which is not allowed here.",
    };
  }
  return { ok: true, mechanism: parsed.data };
}

/**
 * How the app is reached. `http` is version 1 (blueprint section 14, API-first).
 * `adapter` is Phase 2 (blueprint section 16) and is NOT implemented.
 * A record stored without the field is read as `http`, so existing records stay valid.
 */
export const connectionTypeSchema = z.enum(["http", "adapter"]).default("http");
export type ConnectionType = z.infer<typeof connectionTypeSchema>;

export const capabilityRecordSchema = z.object({
  id: z.string(),
  projectSlug: z.string(),
  versionId: z.string(),

  /** The tool as the assistant sees it. */
  toolName: z.string().min(1),
  description: z.string().min(1),
  /** JSON Schema, copied from the app's OpenAPI description. */
  inputSchema: z.record(z.string(), z.unknown()),

  /** The app operation this tool performs. */
  connectionType: connectionTypeSchema,
  apiMethod: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]),
  apiPath: z.string().startsWith("/"),

  /** Identity comes from the pass and is passed on this way. Never a tool input. */
  identityMechanism: identityMechanismSchema,

  /** Risk handling (blueprint section 3.1). */
  effect: z.string(),
  needsConfirmation: z.boolean(),
  /**
   * Whether running this tool twice with the same inputs is harmless. Reading is; creating
   * a ticket or cancelling an order is not. Blueprint 13.1 makes this the field that decides
   * repeat protection, so `false` turns it on and `true` turns it off.
   */
  safeToRepeat: z.boolean(),
  /**
   * How long two identical calls count as a likely repeat (blueprint 13.1, layer 2).
   * Only consulted when `safeToRepeat` is false. The blueprint leaves the length to be
   * decided per tool, which is what this field is.
   */
  repeatWindowSeconds: z.number().int().nonnegative().max(86_400).default(60),
  /**
   * Whether the app itself honours the request ID we send as `Idempotency-Key`
   * (blueprint 13.1, layer 3). This is the ONLY thing that makes it safe to re-send a
   * request whose outcome we never learned: if the app dedupes, re-sending cannot double
   * the effect. When it is false an unknown outcome is reported, never guessed at.
   *
   * On its own it is not enough: `idempotencyWindowSeconds` must be stated too.
   */
  appHonoursRequestId: z.boolean().default(false),
  /**
   * How long the app DOCUMENTS that it remembers an Idempotency-Key, counted from the first
   * send. There is no default: apps forget keys, and a re-send after that acts twice. When
   * it is not stated, a person decides.
   */
  idempotencyWindowSeconds: z.number().int().positive().nullable().default(null),
  /**
   * Every 5xx is treated as "it may have happened". Set this only when the app documents
   * that its 503 means nothing was processed. It affects 503 and nothing else.
   */
  unavailableMeansNotProcessed: z.boolean().default(false),

  status: z.enum(["draft", "approved"]),
});
export type CapabilityRecord = z.infer<typeof capabilityRecordSchema>;

/**
 * Field names a tool's inputs may never contain. Identity is never a tool input
 * (CLAUDE.md, "Rules that must never be broken"); it comes only from the pass.
 */
export const FORBIDDEN_INPUT_FIELDS = [
  "customer_id",
  "customerId",
  "user_id",
  "userId",
  "owner",
  "subject",
  "sub",
  "on_behalf_of",
  "onBehalfOf",
] as const;

/** The five checks, in the order blueprint section 12 fixes them. */
export const CHECK_ORDER = [
  "pass_valid",
  "tool_live",
  "customer_allowed",
  "inputs_correct",
  "confirmation",
] as const;
export type CheckName = (typeof CHECK_ORDER)[number];

export type CheckOutcome = { check: CheckName; passed: boolean; reason?: string };

/**
 * The namespaced `_meta` key an agent app uses to say "this is the same request as before"
 * (blueprint 13.1, layer 1). Namespaced because `_meta` is shared with the protocol's own
 * reserved keys. When a client does not send one the runtime makes one up, which still
 * gives every action a request ID - it just cannot match a repeat the client did not mark.
 */
export const REQUEST_ID_META_KEY = "com.gatehouse/request-id";

/**
 * A call's inputs as one stable string. Keys are sorted so that `{a,b}` and `{b,a}` are the
 * same call.
 *
 * This is the inputs THEMSELVES, in plain text: never store it, log it or send it anywhere.
 * It exists to be fed to the keyed hash in the runtime's `record-protection.ts`. It used to
 * be called `fingerprintInputs`, which is how raw inputs came to be stored as a "fingerprint".
 */
export function canonicalInputs(inputs: Record<string, unknown>): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, val]) => [k, stable(val)]),
      );
    }
    return v;
  };
  return JSON.stringify(stable(inputs));
}
