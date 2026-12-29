/**
 * Strips secrets out of repository text before anything else may see it.
 *
 * Why this lives in step 3 and not next to the AI call: the evidence bundle is BUILT here.
 * If stripping happened at the AI boundary it would be a promise that every future caller
 * has to remember to keep. Here it is a gate - a file's text only exists downstream in
 * already-stripped form.
 *
 * Finding one also STOPS the analysis: nothing is sent until a developer has removed it or said
 * it is not a secret. Stripping still happens then, so a wrong answer there leaks nothing.
 *
 * The rules for known kinds are NOT hand-written. Hand-rolled secret patterns are a well-known way to feel
 * safe while missing the real thing: they catch the shapes their author thought of on the
 * day. We use secretlint's recommended preset (MIT), 28 maintained rule families covering
 * AWS, GCP, Azure, private keys, GitHub, GitLab, Slack, Stripe, npm, Docker, database
 * connection strings, HashiCorp Vault, and the AI providers. It says nothing about a plain
 * password or a home-made key, which have no shape: hardcoded-secrets.ts looks for those by name.
 *
 * The other half of the rule: a file we cannot scan is not sent. Not "sent with a warning",
 * not "partially scanned" - excluded, and the exclusion is recorded so a reviewer can see
 * what the AI never saw. Binary files, files too large to scan, and files whose scan throws
 * all take that path. A scanner that cannot read something must not be treated as a scanner
 * that found nothing.
 */

import { createHmac } from "node:crypto";
import { lintSource } from "@secretlint/core";
import { creator } from "@secretlint/secretlint-rule-preset-recommend";
import { type Hit, hardcodedSecrets } from "./hardcoded-secrets.js";

/** Anything bigger is not scanned, and therefore not sent. */
export const MAX_SCANNABLE_BYTES = 1_000_000;

const config = { rules: [{ id: creator.meta.id, rule: creator }] };

/** Where a secret is and what kind it is. Never what it is: this is stored and shown. */
export type Secret = {
  line: number;
  type: string;
  /**
   * A keyed hash of the value and its file, so "this is not a secret" holds for exactly that value
   * and a new one in its place is asked about again. Null when no key is set, and then nobody can
   * say it. A plain hash would let whoever holds the table test guesses.
   */
  fingerprint: string | null;
};

export type ScanOutcome =
  | { kind: "clean"; text: string }
  | { kind: "stripped"; text: string; found: number; secrets: Secret[] }
  | { kind: "excluded"; reason: string };

/** A NUL byte means binary; no text scanner's answer about it means anything. */
function looksBinary(text: string): boolean {
  return text.includes("\u0000");
}

/**
 * Scans one file's text and returns it with any secret replaced, or excludes the file.
 *
 * The replacement keeps the length and the line structure so that line numbers in the
 * evidence still point where they did - a reviewer following a finding to line 40 must
 * land on line 40.
 */
export type Scanner = (
  filePath: string,
  text: string,
) => Promise<readonly { readonly range: readonly [number, number]; readonly ruleId?: string }[]>;

const KNOWN: Record<string, string> = {
  privatekey: "private key",
  "database-connection-string": "database address with a password",
};
/** "@secretlint/secretlint-rule-github" as words. Its own message is not used: it quotes the secret. */
const kindOf = (ruleId = "") => {
  const rule = ruleId.replace(/^.*secretlint-rule-/, "");
  return KNOWN[rule] ?? (rule ? `${rule} key or token` : "known key or token");
};

/** At least 32 characters, or there is no fingerprint and no exception can be made. */
function fingerprint(path: string, value: string): string | null {
  const key = process.env.SECRET_SCAN_KEY ?? "";
  if (key.length < 32) return null;
  return createHmac("sha256", key)
    .update(JSON.stringify(["gatehouse.secret-scan.v1", path, value]))
    .digest("base64url");
}

/** Overlapping finds as one, or replacing the second would cut into what the first left behind. */
function merged(hits: Hit[]): Hit[] {
  const out: { range: [number, number]; type: string }[] = [];
  for (const h of [...hits].sort((a, b) => a.range[0] - b.range[0] || b.range[1] - a.range[1])) {
    const last = out.at(-1);
    if (last && h.range[0] < last.range[1]) last.range[1] = Math.max(last.range[1], h.range[1]);
    else out.push({ range: [...h.range], type: h.type });
  }
  return out;
}

const secretlintScanner: Scanner = async (filePath, text) => {
  const res = await lintSource({
    source: {
      filePath,
      content: text,
      ext: filePath.slice(filePath.lastIndexOf(".")),
      contentType: "text",
    },
    options: { config },
  });
  return res.messages;
};

export async function scanText(
  filePath: string,
  text: string,
  // A seam, so a test can make the scanner fail. Without it "a scanner that throws is not a
  // scanner that found nothing" is an untestable claim: secretlint does not fail on demand,
  // and a rule nothing can exercise is a rule nobody is keeping.
  scanner: Scanner = secretlintScanner,
): Promise<ScanOutcome> {
  if (looksBinary(text)) return { kind: "excluded", reason: "binary file, cannot be scanned" };
  if (Buffer.byteLength(text, "utf8") > MAX_SCANNABLE_BYTES) {
    return { kind: "excluded", reason: `larger than ${MAX_SCANNABLE_BYTES} bytes, not scanned` };
  }

  let hits: Hit[];
  try {
    const known = await scanner(filePath, text);
    hits = merged([
      ...known.map((m) => ({ range: m.range, type: kindOf(m.ruleId) })),
      ...hardcodedSecrets(filePath, text),
    ]);
  } catch (err) {
    // A scanner that threw has told us nothing. Treat it as unscannable, never as clean.
    return { kind: "excluded", reason: `could not be scanned: ${(err as Error).message}` };
  }

  if (hits.length === 0) return { kind: "clean", text };

  // Replace from the end, so earlier ranges keep their offsets.
  let out = text;
  for (const { range } of [...hits].reverse()) {
    const [from, to] = range;
    const removed = out.slice(from, to);
    // Same number of newlines, so every later line keeps its number.
    const newlines = (removed.match(/\n/g) ?? []).join("");
    out = `${out.slice(0, from)}[secret removed]${newlines}${out.slice(to)}`;
  }
  const secrets = hits.map(({ range: [from, to], type }) => ({
    line: text.slice(0, from).split("\n").length,
    type,
    fingerprint: fingerprint(filePath, text.slice(from, to)),
  }));
  return { kind: "stripped", text: out, found: hits.length, secrets };
}
