import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Load the repo's .env so `pnpm test` works from a fresh clone with no shell set-up.
 * "Local means local": the tests talk to the local database named there and nothing else.
 */
function dotenv(): Record<string, string> {
  try {
    const text = readFileSync(join(import.meta.dirname, "..", "..", ".env"), "utf8");
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m?.[1]) out[m[1]] = (m[2] ?? "").replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {}; // no .env: the tests will say which variable is missing
  }
}

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: "forks",
    fileParallelism: false,
    env: dotenv(),
  },
});
