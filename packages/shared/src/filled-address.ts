/**
 * Filling in the open parts of an address: `/orders/{orderId}` becomes `/orders/42`.
 *
 * The value comes from an assistant, so it is only ever a value. It cannot add a part to the
 * address, step out of it, or turn it into the address of another operation, which this customer
 * may not be allowed to use.
 *
 * The part that says who the customer is comes from the checked pass, and from nowhere else.
 *
 * A filled-in address is never proof that the thing belongs to the customer. The app checks that.
 */
import { customerInAddress, pathParameters } from "./input-schema.js";

const isOpen = (part: string) => part.includes("{");
const partsOf = (address: string) => address.replace(/\/+$/, "").toLowerCase().split("/");

/**
 * The app's other addresses that this one could be turned into: `/orders/export` for
 * `/orders/{orderId}`. Kept with the tool, because the runtime knows only the tools that are live.
 */
export function addressesToAvoid(address: string, others: readonly string[]): string[] {
  const mine = partsOf(address);
  return [...new Set(others)].filter((other) => {
    const theirs = partsOf(other);
    return (
      theirs.length === mine.length &&
      mine.some((part, i) => isOpen(part) && !isOpen(theirs[i] ?? "")) &&
      mine.every((part, i) => isOpen(part) || isOpen(theirs[i] ?? "") || part === theirs[i])
    );
  });
}

/** The value as text, or what is wrong with it. Never quotes it: this ends up in the action record. */
function asText(value: unknown): { text: string } | { wrong: string } {
  if (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    return { wrong: "is a number too large to be exact" }; // it would name another record
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return { wrong: "must be a text or a number" };
  }
  const text = String(value);
  if (text.trim() === "") return { wrong: "is empty" };
  if (text.length > 200) return { wrong: "is too long" };
  // Encoded, these would be safe in most apps. Some servers in between decode them first.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: those are what is refused
  if (/[/\\%\u0000-\u001f\u007f]/.test(text)) return { wrong: "has a character that is not allowed here" };
  if (/\p{Surrogate}/u.test(text)) return { wrong: "is not valid text" };
  return { text };
}

export type FilledAddress =
  /** `rest` is what still has to be sent another way. */
  { ok: true; address: string; rest: Record<string, unknown> } | { ok: false; reason: string };

export function fillAddress(
  address: string,
  inputs: Record<string, unknown>,
  /** From `addressesToAvoid`. Null when nobody worked it out, and then nothing is filled in. */
  avoid: readonly string[] | null | undefined,
  /** The customer of the checked pass, and the part a developer said it may fill in. */
  fromPass: { name: string | null | undefined; customerId: string },
): FilledAddress {
  const names = [...new Set(pathParameters(address))];
  if (names.length === 0) return { ok: true, address, rest: inputs };
  if (!avoid) return { ok: false, reason: "the app's other addresses are not known for this tool" };

  const values = new Map<string, string>();
  const who = customerInAddress(address);
  if (who.refused) return { ok: false, reason: who.refused };
  for (const name of names) {
    if (name === who.name) {
      if (fromPass.name !== name) {
        return {
          ok: false,
          reason: `"${name}" can only come from the customer's pass, which is not turned on`,
        };
      }
      const id = asText(fromPass.customerId);
      if ("wrong" in id) return { ok: false, reason: `"${name}", from the customer's pass, ${id.wrong}` };
      values.set(name, id.text);
      continue;
    }
    const value = Object.hasOwn(inputs, name) ? asText(inputs[name]) : { wrong: "is missing" };
    if ("wrong" in value) return { ok: false, reason: `"${name}" ${value.wrong}` };
    values.set(name, value.text);
  }
  const fill = (encode: (text: string) => string) =>
    address.replace(/\{([^}]+)\}/g, (_all, name: string) => encode(values.get(name) as string));
  const what = `"${names.join('", "')}"`;
  const plain = partsOf(fill((text) => text));
  if (plain.some((part) => part === "." || part === "..")) {
    return { ok: false, reason: `${what} would change the address` };
  }
  // `export.json` is answered by `/orders/export` in some frameworks.
  const isSame = (part: string, other: string) => part === other || part.split(".")[0] === other;
  const other = avoid.some((a) => {
    const theirs = partsOf(a);
    return theirs.length === plain.length && theirs.every((t, i) => isOpen(t) || isSame(plain[i] ?? "", t));
  });
  if (other) return { ok: false, reason: `${what} would make it the address of another operation` };

  const rest = Object.fromEntries(Object.entries(inputs).filter(([name]) => !values.has(name)));
  return { ok: true, address: fill(encodeURIComponent), rest };
}
