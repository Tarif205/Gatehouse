/**
 * Tests about the ARCHITECTURE, not the feature.
 *
 * Slice 1 is only a success if the runtime stayed service-agnostic: what differs per app
 * is data in a capability record, never code (blueprint section 3.1). And the dev-only
 * fixtures must never become part of the product.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const RUNTIME_SRC = join(import.meta.dirname, "..", "src");
const REPO = join(import.meta.dirname, "..", "..", "..");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory() ? filesUnder(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** The runtime's own code, excluding the seed, which is HelpDesk data by design. */
const runtimeCode = filesUnder(RUNTIME_SRC).filter((f) => !f.endsWith("seed-helpdesk.ts"));

/** Customers reach the runtime. They never connect GitHub, and nothing here can read the code. */
it("the runtime cannot reach a developer's repository", () => {
  const pkg = readFileSync(join(RUNTIME_SRC, "..", "package.json"), "utf8");
  expect(pkg).not.toMatch(/@packages\/github/);
  for (const file of runtimeCode) {
    expect(readFileSync(file, "utf8"), file).not.toMatch(/packages\/github|GITHUB_|api\.github\.com/);
  }
});

describe("the runtime is service-agnostic", () => {
  it("contains no domain words - a ticket platform and a shop use the same code", () => {
    const domainWords = ["ticket", "helpdesk", "support", "order", "invoice", "patient", "refund"];
    const offenders: string[] = [];
    for (const file of runtimeCode) {
      // Comments are prose and may name HelpDesk as an example; only CODE must stay neutral.
      const code = readFileSync(file, "utf8")
        .toLowerCase()
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "")
        // SQL's sorting clause, and only that phrase: "order" on its own is still caught.
        .replace(/\border by\b/g, "");
      // Whole words only, so "recorder" is not an "order" and "supported" is not "support".
      // Splitting on non-letters means create_ticket still yields the token "ticket".
      const tokens = new Set(code.split(/[^a-z]+/));
      for (const w of domainWords) {
        if (tokens.has(w) || tokens.has(`${w}s`)) offenders.push(`${file}: "${w}"`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never names a tool: every tool name comes from a record", () => {
    for (const file of runtimeCode) {
      expect(readFileSync(file, "utf8")).not.toContain("create_ticket");
    }
  });
});

describe("dev-only fixtures never become product", () => {
  it("nothing in apps/ or packages/ imports a fixture", () => {
    const productFiles = [...filesUnder(join(REPO, "apps")), ...filesUnder(join(REPO, "packages"))].filter(
      (f) => !f.includes("tests"),
    );

    for (const file of productFiles) {
      const text = readFileSync(file, "utf8");
      expect(text, `${file} imports a fixture`).not.toMatch(/from\s+["'].*fixtures\//);
    }
  });

  it("each fixture refuses to run in production", () => {
    for (const f of [
      "fixtures/helpdesk/src/server.ts",
      "fixtures/dev-pass/src/mint.ts",
      "fixtures/assistant/src/server.ts",
      "fixtures/assistant/src/start.ts",
      "fixtures/assistant/src/samples.ts",
      "fixtures/assistant/src/runtime-client.ts",
    ]) {
      const text = readFileSync(join(REPO, f), "utf8");
      expect(text, `${f} has no production guard`).toContain('NODE_ENV === "production"');
    }
  });

  it("the access API will not start without developer sign-in being acknowledged", () => {
    // It has no authentication yet, so it must not be possible to expose it by accident.
    const text = readFileSync(join(REPO, "apps/request-handler/src/server.ts"), "utf8");
    expect(text).toContain("ALLOW_UNAUTHENTICATED_ACCESS_API");
    expect(text).toMatch(/no developer sign-in yet/i);
  });

  it("each fixture package is private and marked dev-only", () => {
    for (const f of [
      "fixtures/helpdesk/package.json",
      "fixtures/dev-pass/package.json",
      "fixtures/assistant/package.json",
    ]) {
      const pkg = JSON.parse(readFileSync(join(REPO, f), "utf8")) as Record<string, unknown>;
      expect(pkg.private).toBe(true);
      expect(String(pkg.description)).toMatch(/DEV-ONLY/i);
    }
  });
});

describe("Phase 2 is not quietly half-built", () => {
  it("the adapter connection type fails closed, it is not guessed at", () => {
    const text = readFileSync(join(RUNTIME_SRC, "five-checks.ts"), "utf8");
    expect(text).toContain('record.connectionType !== "http"');
  });
});
