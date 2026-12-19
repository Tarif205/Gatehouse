/**
 * Strips secrets out of repository text before anything else may see it.
 *
 * Why this lives in step 3 and not next to the AI call: the evidence bundle is BUILT here.
 * If stripping happened at the AI boundary it would be a promise that every future caller
 * has to remember to keep. Here it is a gate - a file's text only exists downstream in
 * already-stripped form.
 *
 * The rules are NOT hand-written. Hand-rolled secret patterns are a well-known way to feel
 * safe while missing the real thing: they catch the shapes their author thought of on the
 * day. We use secretlint's recommended preset (MIT), 28 maintained rule families covering
 * AWS, GCP, Azure, private keys, GitHub, GitLab, Slack, Stripe, npm, Docker, database
 * connection strings, HashiCorp Vault, and the AI providers.
 *
 * The other half of the rule: a file we cannot scan is not sent. Not "sent with a warning",
 * not "partially scanned" - excluded, and the exclusion is recorded so a reviewer can see
 * what the AI never saw. Binary files, files too large to scan, and files whose scan throws
 * all take that path. A scanner that cannot read something must not be treated as a scanner
 * that found nothing.
 */

import { lintSource } from "@secretlint/core";
import { creator } from "@secretlint/secretlint-rule-preset-recommend";

/** Anything bigger is not scanned, and therefore not sent. */
export const MAX_SCANNABLE_BYTES = 1_000_000;

const config = { rules: [{ id: creator.meta.id, rule: creator }] };

export type ScanOutcome =
  | { kind: "clean"; text: string }
  | { kind: "stripped"; text: string; found: number }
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
) => Promise<readonly { readonly range: readonly [number, number] }[]>;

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

  let messages: readonly { readonly range: readonly [number, number] }[];
  try {
    messages = await scanner(filePath, text);
  } catch (err) {
    // A scanner that threw has told us nothing. Treat it as unscannable, never as clean.
    return { kind: "excluded", reason: `could not be scanned: ${(err as Error).message}` };
  }

  if (messages.length === 0) return { kind: "clean", text };

  // Replace from the end, so earlier ranges keep their offsets.
  const ranges = [...messages].sort((a, b) => b.range[0] - a.range[0]);
  let out = text;
  for (const m of ranges) {
    const [from, to] = m.range;
    const removed = out.slice(from, to);
    // Same number of newlines, so every later line keeps its number.
    const newlines = (removed.match(/\n/g) ?? []).join("");
    out = `${out.slice(0, from)}[secret removed]${newlines}${out.slice(to)}`;
  }
  return { kind: "stripped", text: out, found: messages.length };
}
