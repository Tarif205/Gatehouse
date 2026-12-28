/**
 * The inputs of a tool that ask the caller who they are.
 *
 * Asked twice, so written once: by the worker's validator, and again when a developer approves
 * a tool, because an edit can add what the validator refused.
 */

/**
 * Input names that mean "who is asking".
 *
 * The blueprint's rule is that the customer's identity is never an input: it comes from the
 * pass the platform verified, and a tool that accepts it as an argument is a tool an
 * assistant can lie to. The list is deliberately about the *caller*, not about people
 * mentioned in the data - `assignee_id` and `reporter_id` are fields of a ticket and are
 * fine, so they are not here. Anything matching is a blocking problem, not a warning.
 */
const IDENTITY_INPUT = [
  /^(customer|user|account|tenant|org|organisation|organization|workspace|member|owner)[-_]?id$/i,
  /^(customer|user|account|tenant|org|member)$/i,
  /^(caller|requester|requestor|principal|actor|subject|identity|whoami|me|my)([-_]?id)?$/i,
  /^(auth|bearer|access|api|id|refresh)[-_]?(token|key)$/i,
  /^(token|jwt|sub|uid|userid|username|user[-_]?name|login)$/i,
  /^(email|user[-_]?email|customer[-_]?email|email[-_]?address)$/i,
  /^(on[-_]?behalf[-_]?of|impersonate|as[-_]?user|run[-_]?as|act[-_]?as)$/i,
  /^(session|session[-_]?id|pass|credential|credentials)$/i,
];

/**
 * Names deliberately NOT treated as identity, with the reason, so nobody adds them in a hurry.
 *
 *   key           - a cache key, a config key, an idempotency key. Too often legitimate.
 *   assignee_id, reporter_id, author_id - facts about the record, not about who is asking.
 *   customer_name - a field of a ticket, not a claim about the caller.
 *
 * A validator that fails honest drafts is one developers learn to route around, and that
 * costs more than the handful of cases these would have caught.
 */

/**
 * The name with its decoration removed, so a match does not depend on spelling habits.
 *
 * Strips a leading `x_`, `x-` or `_`, and the anchors of a regular expression: a
 * `patternProperties` key is a pattern, not a name, and `^customer_id$` names exactly the
 * field we are trying to refuse.
 */
function bareName(name: string): string {
  return name
    .replace(/^\^/, "")
    .replace(/\$$/, "")
    .replace(/^(x[-_]|_)+/i, "");
}

/**
 * Every name in the schema that could be an input, whatever shape the schema is in.
 *
 * Reading only the keys under `properties` was not enough, and the review that found this is
 * the reason for the comment: `inputSchema` is `z.record(z.string(), z.unknown())`, so a bare
 * `{ "customer_id": { "type": "string" } }` with no `properties` wrapper is a VALID draft, and
 * that is the shape a model reaches for most readily. Nine shapes got through the old version,
 * including bare records, `patternProperties` and a `required` list naming a field the
 * properties block omitted.
 *
 * So this collects every key of every object, plus every string inside a `required` array, and
 * does not care which JSON Schema keyword it sits under. Schema keywords ("type", "items") get
 * collected too; that costs nothing, because no keyword looks like an identity field.
 */
function candidateNames(node: unknown, found: string[] = [], depth = 0, underRequired = false): string[] {
  if (depth > 12 || node === null || typeof node !== "object") {
    if (underRequired && typeof node === "string") found.push(node);
    return found;
  }
  if (Array.isArray(node)) {
    for (const item of node) candidateNames(item, found, depth + 1, underRequired);
    return found;
  }
  for (const [name, value] of Object.entries(node as Record<string, unknown>)) {
    found.push(name);
    candidateNames(value, found, depth + 1, name === "required");
  }
  return found;
}

/** The names in this schema that ask who is calling. Each once. Empty when there are none. */
export function identityInputs(schema: unknown): string[] {
  const names = new Set(candidateNames(schema));
  return [...names].filter((name) => IDENTITY_INPUT.some((pattern) => pattern.test(bareName(name))));
}
