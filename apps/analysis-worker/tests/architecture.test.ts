/**
 * The rules that are easy to lose quietly.
 *
 * "Never run the developer's code" is the kind of promise that stays true until someone
 * adds a convenience. These tests read the worker's own source, so breaking the rule fails
 * here rather than in production.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");

async function sources(): Promise<{ file: string; text: string }[]> {
  const names = (await readdir(SRC)).filter((n) => n.endsWith(".ts"));
  return Promise.all(names.map(async (file) => ({ file, text: await readFile(join(SRC, file), "utf8") })));
}

/** Comments are where the rules are explained; code is where they are kept. */
const stripComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("analysis worker - architecture", () => {
  it("1. starts no program except git", async () => {
    for (const { file, text } of await sources()) {
      const code = stripComments(text);
      const spawned = [...code.matchAll(/(?:execFile|exec|spawn|execSync|spawnSync)\w*\(\s*"([^"]+)"/g)];
      for (const m of spawned) {
        expect(m[1], `${file} starts ${m[1]}`).toBe("git");
      }
      // The promisified form is the one actually used; catch the raw ones too.
      expect(code, `${file} uses a shell`).not.toMatch(/\bshell\s*:\s*true/);
    }
  });

  it("2. never imports, requires or evaluates anything from the fetched copy", async () => {
    for (const { file, text } of await sources()) {
      const code = stripComments(text);
      expect(code, `${file} imports at runtime`).not.toMatch(/\bimport\s*\(/);
      expect(code, `${file} requires`).not.toMatch(/\brequire\s*\(/);
      expect(code, `${file} evaluates`).not.toMatch(/\beval\s*\(|new\s+Function\s*\(/);
      // Running a fetched package's scripts is the obvious way this rule dies.
      expect(code, `${file} installs`).not.toMatch(/npm\s+(install|ci)|pnpm\s+install|yarn\s+install/);
    }
  });

  it("3. reads TypeScript with the parser, never the program runner", async () => {
    const reader = await readFile(join(SRC, "reader.ts"), "utf8");
    expect(reader).toMatch(/createSourceFile/);
    // These would load and run the code rather than parse it.
    expect(stripComments(reader)).not.toMatch(/createProgram|transpile|ts\.sys\.|getTypeChecker/);
  });

  it("4. strips secrets with a maintained ruleset, not patterns of our own", async () => {
    const redact = await readFile(join(SRC, "redact.ts"), "utf8");
    expect(redact).toMatch(/@secretlint\/secretlint-rule-preset-recommend/);
    // A hand-written credential regex creeping in here is exactly what was ruled out: it
    // catches the shapes its author thought of and quietly misses the rest.
    const code = stripComments(redact);
    expect(code).not.toMatch(/AKIA|ghp_|sk-ant|BEGIN [A-Z]* ?PRIVATE KEY/);
  });

  it("5. the worker names no tool and judges no risk - that is not its job in 7a", async () => {
    for (const { file, text } of await sources()) {
      const code = stripComments(text);
      // 7a produces candidates and evidence. Deciding what a candidate MEANS belongs to the
      // discovery agent and the validator; a shortcut here would make "the AI only drafts"
      // unverifiable later.
      expect(code, `${file} decides confirmation`).not.toMatch(/needsConfirmation\s*[:=]/);
      expect(code, `${file} decides repeatability`).not.toMatch(/safeToRepeat\s*[:=]/);
    }
  });

  it("6. no secret of ours is read by the worker", async () => {
    for (const { file, text } of await sources()) {
      const code = stripComments(text);
      // The worker reads code and talks to the database. It has no business with the vault,
      // app keys or signing keys - blueprint 6.2, "tools it never has".
      expect(code, `${file} touches the vault`).not.toMatch(/vault|APP_KEY|SIGNING_KEY/i);
    }
  });
});
