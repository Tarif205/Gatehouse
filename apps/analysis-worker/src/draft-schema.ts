/**
 * The form the discovery agent fills in, and nothing more.
 *
 * This schema is the whole of the AI's authority. It cannot publish, cannot set access,
 * cannot mark itself approved, and cannot invent a field. Every answer it gives is either a
 * value this shape allows or the word "unknown" - the blueprint's rule that an unproven
 * field is marked, never guessed.
 *
 * Note what is NOT here: `status`, `versionId`, anything about who may use the tool. Those
 * belong to the developer and the request handler. A draft is a proposal.
 */

import { jsonSchema, zodSchema } from "ai";
import { z } from "zod";

/** Anything the evidence does not settle. Spelled out so the model has somewhere to put it. */
export const UNKNOWN = "unknown" as const;

const unknownOr = <T extends z.ZodTypeAny>(inner: T) => z.union([inner, z.literal(UNKNOWN)]);

export const findingSchema = z.object({
  level: z.enum(["blocking", "warning"]),
  message: z.string().min(1).max(500),
  /** Where in the code this was seen. A finding with no evidence is an opinion. */
  file: z.string().min(1),
  line: z.number().int().positive(),
});

export const evidenceLinkSchema = z.object({
  file: z.string().min(1),
  line: z.number().int().positive(),
  /** Why this line supports the claim. */
  supports: z.string().min(1).max(300),
});

export const draftRecordSchema = z.object({
  /** A short machine name, e.g. create_ticket. Lower case, words joined by underscores. */
  toolName: z.string().regex(/^[a-z][a-z0-9_]{2,48}$/),
  description: z.string().min(1).max(300),

  /** What the operation does to the customer's data, in plain words. */
  effect: z.string().min(1).max(300),

  /**
   * The two risk questions. "unknown" is a legitimate answer and must be preferred to a
   * guess: the developer sees it in review and decides.
   */
  needsConfirmation: unknownOr(z.boolean()),
  safeToRepeat: unknownOr(z.boolean()),

  /** JSON Schema for the tool's inputs. Identity is never among them - see the prompt. */
  inputSchema: z.record(z.string(), z.unknown()),

  /** Every claim above has to be traceable to code the reader actually found. */
  evidence: z.array(evidenceLinkSchema).min(1).max(20),

  /**
   * Problems with the operation itself: a missing ownership check, an admin-only action
   * exposed to customers, an instruction planted in a comment.
   */
  findings: z.array(findingSchema).max(20),

  /**
   * Set when the candidate should not become a tool at all - an internal endpoint, a health
   * check, something with no customer meaning. The record is still written, with the reason,
   * so the developer can see what was considered and dismissed.
   */
  notACustomerAction: z.boolean().default(false),
  /** Null means the same as left out. A sound answer was once thrown away for writing it. */
  reasonNotACustomerAction: z.string().max(300).nullish(),
});

const inputsShown = z
  .object({
    type: z.literal("object"),
    properties: z
      .record(
        z.string(),
        z.looseObject({
          type: z.enum(["string", "number", "integer", "boolean", "array", "object"]),
          description: z.string().describe("What the customer has to give, in a few plain words."),
        }),
      )
      .describe("One entry for each input, under the exact name the code reads. {} when there are none."),
    required: z
      .array(z.string())
      .describe("The inputs the code cannot work without. [] when there are none."),
  })
  .describe(
    "Every input the code reads from the address, the query and the request body, except who the customer is.",
  );

/**
 * The form as the model is shown it. The inputs are spelled out here, because "an object" was all it
 * used to say, and nearly every first answer had to be sent back for that.
 *
 * What comes back is still held against `draftRecordSchema`. An answer that gets only the inputs
 * wrong is then a draft with a named problem, which the validator can send back with the reason,
 * and not an answer that is thrown away whole.
 */
export const draftForm = jsonSchema<z.infer<typeof draftRecordSchema>>(
  async () => await zodSchema(draftRecordSchema.extend({ inputSchema: inputsShown })).jsonSchema,
  {
    validate: (value) => {
      const out = draftRecordSchema.safeParse(value);
      return out.success ? { success: true, value: out.data } : { success: false, error: out.error };
    },
  },
);

/**
 * Why an answer does not fit the form: which field, and what is wrong with it. The values are left
 * out, because an answer may quote the repository and a reason gets printed.
 */
export function whyUnusable(text: string): string {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return text.trim() === "" ? "the answer was empty" : "the answer was not complete JSON";
  }
  const { error } = draftRecordSchema.safeParse(answer);
  if (!error) return "the form fits, so something else was wrong";
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length > 0 ? i.path.join(".") : "the form"} (${i.code})`)
    .join("; ");
}

export type DraftRecord = z.infer<typeof draftRecordSchema>;
export type Finding = z.infer<typeof findingSchema>;
