/**
 * Can the product use this input schema?
 *
 * A tool's inputs are a JSON Schema that the runtime compiles and an assistant reads. A model
 * often writes something that only looks like one: `{ "title": { "type": "string" } }`, with no
 * `properties`, says nothing to a JSON Schema reader and accepts any input at all. One that does
 * not compile is worse, because the runtime registers all of a project's tools together.
 *
 * Asked twice, so written once: by the worker's validator, and again at approval.
 */
import { Ajv } from "ajv";

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Any of these says what a value may be. A property with none of them accepts everything. */
const SAYS_WHAT_IT_IS = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "$ref"];

/** The names a path such as `/things/{id}` needs filled in. */
export function pathParameters(apiPath: string): string[] {
  return [...apiPath.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);
}

/** What is wrong, in sentences somebody can act on. Empty when it can be used. */
export function inputSchemaProblems(schema: unknown, apiPath = ""): string[] {
  if (!isObject(schema) || schema.type !== "object" || !isObject(schema.properties)) {
    return [
      'its top level must be {"type": "object", "properties": {...}}, with every input inside "properties". ' +
        'For an operation that takes no inputs, use {"type": "object", "properties": {}}',
    ];
  }
  const problems: string[] = [];
  const properties = schema.properties;

  for (const [name, value] of Object.entries(properties)) {
    if (!isObject(value) || !SAYS_WHAT_IT_IS.some((key) => key in value)) {
      problems.push(`the input "${name}" does not say what it is; give it a "type", such as "string"`);
    }
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const name of required) {
    if (!Object.hasOwn(properties, String(name))) {
      problems.push(`"required" names "${name}", which is not in "properties"`);
    }
  }
  for (const name of pathParameters(apiPath)) {
    if (!Object.hasOwn(properties, name) || !required.includes(name)) {
      problems.push(`the path ${apiPath} needs "${name}", so it must be in "properties" and in "required"`);
    }
  }

  if (problems.length === 0) {
    try {
      // The same settings the runtime compiles with. A new one each time: Ajv remembers `$id`s.
      new Ajv({ allErrors: true, strict: false, logger: false }).compile(schema);
    } catch (err) {
      problems.push(`it is not valid JSON Schema: ${(err as Error).message}`);
    }
  }
  return problems;
}
