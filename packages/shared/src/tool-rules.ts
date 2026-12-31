/**
 * What a fixed rule says about a tool, whatever the AI wrote about it: how much can go wrong, and
 * whether it should be a tool at all. Both look at the address and the inputs, never at a description,
 * because a description is what a model or a comment in the code can get wrong.
 */
import { type NeededInput, pathParameters } from "./input-schema.js";

export type Risk = { level: "low" | "medium" | "high"; why: string };

/** `/users/{id}/signOut` becomes ["users", "{}", "sign-out"]. */
const segments = (path: string) =>
  path
    .split("/")
    .filter(Boolean)
    .map((s) => (s.includes("{") ? "{}" : dashed(s)));
/** One spelling for `signOut`, `sign_out` and `sign-out`. */
const dashed = (name: string) =>
  name
    .replace(/([a-z\d])([A-Z])/g, "$1-$2")
    .replace(/[^a-zA-Z\d]+/g, "-")
    .toLowerCase();

const ENDS =
  /(^|-)(delete|remove|destroy|erase|purge|wipe|cancel|close|terminate|deactivate|disable|revoke|unsubscribe)(-|$)/;
const MONEY =
  /(^|-)(pay|payments?|payouts?|charges?|checkout|purchases?|buy|refunds?|transfers?|withdraw|withdrawals?)(-|$)/;

/**
 * How much can go wrong. The tool's name and "safe to repeat" can only raise it: those are answers
 * that somebody gave, and the address and the method are what the app does.
 */
export function riskOf(t: { method: string; path: string; toolName: string; safeToRepeat: boolean }): Risk {
  const method = t.method.toUpperCase();
  const words = [...segments(t.path), dashed(t.toolName)];
  if (method === "DELETE" || words.some((w) => ENDS.test(w))) {
    return { level: "high", why: "It deletes or ends something." };
  }
  const reads = method === "GET" || method === "HEAD";
  if (!reads && words.some((w) => MONEY.test(w))) return { level: "high", why: "It can move money." };
  if (!reads) return { level: "medium", why: "It adds or changes something." };
  return t.safeToRepeat
    ? { level: "low", why: "It only reads." }
    : { level: "medium", why: "It reads, but doing it twice is not safe." };
}

const PASSWORD = /password|passwd|passphrase|passcode|(^|-)pwds?(-|$)/;
const SIGN_IN = /(^|-)(log-?(in|on)|sign-?(in|on)|authenticate|oauth-?2?|sso|saml|otp|totp|mfa|2-?fa)(-|$)/;
const SIGN_OUT = /(^|-)(log-?(out|off)|sign-?out)(-|$)/;
const SIGN_UP = /(^|-)sign-?up(-|$)/;
/** Signing up for an event is something a customer does. Creating an account is not a tool. */
const REGISTER = /^(register|registration)$/;
const TOKEN = /^((access|refresh|auth|session)-)?tokens?$/;
const SESSION = /^sessions?$/;
/** Looking at what happened is not signing in. */
const HISTORY = /(^|-)(history|attempts?|activity|events?)(-|$)/;
/** Beside only these, `register` and `sessions` are about the customer's own account. */
const ACCOUNT =
  /^(api|rest|v\d+|auth|me|users?|accounts?|customers?|members?|clients?|register|registration|sessions?)$/;

/** Every name in a schema, also inside another object, where many apps put a password. Never its texts. */
function names(node: unknown, depth = 0): string[] {
  if (depth > 12 || node === null || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((n) => names(n, depth + 1));
  return Object.entries(node).flatMap(([name, value]) => [name, ...names(value, depth + 1)]);
}

/**
 * Why this must not be a tool, or null when it may be one. An assistant reads everything that passes
 * through a tool, so signing in and passwords stay in the app itself.
 *
 * `schemas` are all the inputs known: as edited, and as the AI first wrote them, so that taking the
 * password out of the form does not make a sign-in route a tool.
 */
export function notSuitable(t: {
  method: string;
  path: string;
  schemas: readonly unknown[];
  needed?: readonly NeededInput[] | null;
}): string | null {
  const parts = segments(t.path);
  const own = parts.every((p) => ACCOUNT.test(p));
  const writes = !["GET", "HEAD"].includes(t.method.toUpperCase());
  const has = (r: RegExp) => parts.some((p) => r.test(p) && !HISTORY.test(p));

  if (has(SIGN_OUT)) return "Signing out belongs in your own app, not in an AI chat.";
  if ((has(SIGN_UP) && pathParameters(t.path).length === 0) || (own && has(REGISTER))) {
    return "Creating an account belongs in your own app, not in an AI chat.";
  }
  if (has(SIGN_IN))
    return "Signing in belongs in your own app. A password or code would pass through the AI.";
  if (has(TOKEN) || (own && writes && has(SESSION))) {
    return "This starts or ends a sign-in. That belongs in your own app, not in an AI chat.";
  }
  const inputs = [...t.schemas.flatMap((s) => names(s)), ...(t.needed ?? []).map((n) => n.name)];
  if (has(PASSWORD) || inputs.some((n) => PASSWORD.test(dashed(n)))) {
    return "A password would pass through the AI.";
  }
  return null;
}

/** Whether a file is a test, by its name and folders alone. Real keys end up in tests too, so they are still scanned. */
export function isTestFile(file: string): boolean {
  const parts = file.replaceAll("\\", "/").toLowerCase().split("/");
  const name = parts.pop() ?? "";
  return (
    parts.some((p) => /^(tests?|__tests__|__mocks__|specs?|e2e|cypress)$/.test(p)) ||
    /[._-](test|spec|e2e)\.[a-z]+$/.test(name) ||
    /^test[._-].*\.[a-z]+$/.test(name)
  );
}
