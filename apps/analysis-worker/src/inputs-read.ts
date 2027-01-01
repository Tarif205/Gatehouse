/**
 * Which inputs an operation's own code reads from the request, found by parsing and without AI.
 *
 * The AI once left `ticketId` out of a tool that closes a ticket, and every check passed: the
 * number is read from the request's body, and only the address was looked at. Such a tool can
 * never work, and nobody sees why. So the AI's list of inputs is compared with the code.
 *
 * Three answers for each input:
 *   needed   - the code refuses without it, or finds a record by it: it must be there and required
 *   expected - the body's code uses it as it comes: it must be there, required or not
 *   optional - the code manages without it: the developer is told when it was left out
 *
 * Known limits: a body read by a library that the route only configures, or taken apart in a loop,
 * shows no names. That is `unclear`, and the developer is told rather than the draft refused.
 */
import { pathParameters } from "@packages/shared";
import type { EvidenceFile } from "./analyse.js";
import { type InputRead, InputsReader, type InputsRead, isIdentity } from "./inputs-reader.js";
import { NextInputs } from "./next-inputs.js";
import { appRoute, routeCode } from "./route-code.js";
import type { Schema } from "./shapes.js";
import type { Candidate } from "./work-list.js";

/** For an operation that is only in the API description: what the description says it needs. */
function inDescription(candidate: Candidate, file: EvidenceFile | undefined): InputRead[] {
  type Any = Record<string, unknown> | undefined;
  let root: Any;
  try {
    root = JSON.parse(file?.text ?? "") as Any;
  } catch {
    return [];
  }
  const follow = (v: unknown): Any => {
    let at = v as Any;
    for (let i = 0; i < 5 && typeof at?.$ref === "string"; i++) {
      at = (at.$ref as string)
        .replace(/^#\//, "")
        .split("/")
        .reduce<Any>((o, k) => o?.[k] as Any, root);
    }
    return at;
  };
  const path = (root?.paths as Any)?.[candidate.openApiPath ?? candidate.path] as Any;
  const operation = path?.[candidate.method.toLowerCase()] as Any;
  const out: InputRead[] = [];
  const add = (name: unknown, required: boolean) =>
    typeof name === "string" &&
    out.push({ name, need: required ? "needed" : "optional", file: candidate.openApiFile ?? "", line: 1 });
  for (const list of [path?.parameters, operation?.parameters]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const p = follow(raw);
      if (p?.in === "query") add(p.name, p.required === true);
    }
  }
  const content = follow(operation?.requestBody)?.content as Any;
  const schema = follow((content?.["application/json"] as Any)?.schema);
  const required = Array.isArray(schema?.required) ? schema.required : [];
  for (const name of Object.keys((schema?.properties as Any) ?? {})) add(name, required.includes(name));
  return out;
}

/** What the developer is told about a tool's inputs that is no reason to refuse it. */
export function inputNotes(
  read: InputsRead,
  schema: unknown,
  address: string,
): { message: string; file: string; line: number }[] {
  const offered = (schema as { properties?: object } | null)?.properties ?? {};
  const missed = read.inputs
    .filter((i) => i.need === "optional" && !Object.hasOwn(offered, i.name))
    .map((i) => ({
      message: `The code can also use "${i.name}", which this tool does not ask for. Add it to the inputs if customers need it.`,
      file: i.file,
      line: i.line,
    }));
  const notes = [...(read.told ?? []), ...missed];
  const inAddress = pathParameters(address);
  for (const i of read.inputs.filter((x) => inAddress.includes(x.name))) {
    notes.push({
      message: `Your code reads "${i.name}" from the address and also here. The tool sends it only in the address.`,
      file: i.file,
      line: i.line,
    });
  }
  if (read.unclear) {
    notes.push({
      message:
        "The request's data is handed on whole here, so we could not see every input the code reads. Compare the tool's inputs with your code.",
      ...read.unclear,
    });
  }
  return notes;
}

/** What the framework itself is told about the inputs. It may refuse a call before the route's code runs. */
function withSchema(read: InputsRead, schema: Schema): InputsRead {
  const inputs = new Map(read.inputs.map((i) => [i.name, i]));
  for (const i of schema.inputs) if (i.need === "needed" || !inputs.has(i.name)) inputs.set(i.name, i);
  // Handed on whole, but the schema has the names. One we could not read is unclear by itself.
  const unclear = schema.hidden ?? (schema.hasBody ? undefined : read.unclear);
  return { ...read, inputs: [...inputs.values()], unclear };
}

export function inputsRead(candidate: Candidate, files: EvidenceFile[]): InputsRead {
  let out: InputsRead = { inputs: [] };
  if (candidate.evidence) {
    const code = routeCode(candidate, files);
    const route = appRoute(candidate, files);
    const given = route && "given" in route ? route.given : [];
    if (code.ok && route && "asks" in route) out = new NextInputs(code, route).read();
    else if (code.ok) out = new InputsReader(code, given, candidate.method).read();
    if (route && "schema" in route && route.schema) out = withSchema(out, route.schema);
  }
  // The code is the truth, and the app's own description of itself is the next best thing.
  if (!candidate.evidence || out.unclear) {
    const file = files.find((f) => f.path === candidate.openApiFile);
    const known = new Set(out.inputs.map((i) => i.name));
    out.inputs.push(...inDescription(candidate, file).filter((i) => !known.has(i.name)));
  }
  // Who the customer is never becomes an input, even when the code reads it from one.
  return { ...out, inputs: out.inputs.filter((i) => !isIdentity(i.name)) };
}
