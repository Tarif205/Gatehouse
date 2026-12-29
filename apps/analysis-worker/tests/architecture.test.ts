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

  it("4. finds known kinds of secret with a maintained ruleset, not patterns of our own", async () => {
    // hardcoded-secrets.ts adds what that ruleset cannot see, by the NAME beside a value. It must
    // stay an addition: the shapes of real providers' keys are the ruleset's work.
    const redact = await readFile(join(SRC, "redact.ts"), "utf8");
    expect(redact).toMatch(/@secretlint\/secretlint-rule-preset-recommend/);
    // A hand-written credential regex creeping in here is exactly what was ruled out: it
    // catches the shapes its author thought of and quietly misses the rest.
    const code = stripComments(redact + (await readFile(join(SRC, "hardcoded-secrets.ts"), "utf8")));
    expect(code).not.toMatch(/AKIA|ghp_|sk-ant|BEGIN [A-Z]* ?PRIVATE KEY/);
  });

  it("5. the FIXED steps name no tool and judge no risk", async () => {
    // Scope note: in 7a this covered every file, because nothing produced records yet. The
    // discovery agent now drafts needsConfirmation and safeToRepeat - that is its job, and
    // the developer still decides. What must stay true is that the fixed steps around it do
    // not quietly form their own opinion; a heuristic in the reader would make "the AI
    // drafts, fixed code checks" impossible to tell apart from "our regex guessed".
    const FIXED = [
      "analyse.ts",
      "fetcher.ts",
      "job-runner.ts",
      "reader.ts",
      "redact.ts",
      "work-list.ts",
      "db.ts",
    ];
    for (const { file, text } of await sources()) {
      if (!FIXED.includes(file)) continue;
      const code = stripComments(text);
      expect(code, `${file} decides confirmation`).not.toMatch(/needsConfirmation\s*[:=]/);
      expect(code, `${file} decides repeatability`).not.toMatch(/safeToRepeat\s*[:=]/);
    }
  });

  it("6b. the AI is given no tool at all - it only fills in a form", async () => {
    const agent = await readFile(join(SRC, "discovery-agent.ts"), "utf8");
    const code = stripComments(agent);
    // The blueprint's hardest rule about the AI: it drafts, it does not act. The way that
    // stays true is that no tool is ever passed, so there is nothing for it to call.
    expect(code).not.toMatch(/\btools\s*:/);
    expect(code).not.toMatch(/toolChoice|tool_choice|toolRunner|ToolLoopAgent/);
    // generateObject returns one object against one schema. generateText with tools would
    // be a different product.
    expect(code).toMatch(/generateObject/);
    expect(code).not.toMatch(/\bgenerateText\b|\bstreamText\b/);
  });

  it("6c. the agent cannot reach the database, the vault or the network itself", async () => {
    const agent = await readFile(join(SRC, "discovery-agent.ts"), "utf8");
    const code = stripComments(agent);
    // Blueprint 6.2, "tools it never has". Its only outbound call is to the model provider,
    // which the AI SDK makes on its behalf.
    expect(code).not.toMatch(/from "\.\/db\.js"|postgres|drizzle/);
    expect(code).not.toMatch(/\bfetch\s*\(|undici|node:https?/);
    expect(code).not.toMatch(/readFile|writeFile|node:fs/);
  });

  it("6d. only one place chooses a provider, and the acceptance model is fixed in code", async () => {
    const files = await sources();
    const choosers = files.filter(
      (f) => f.file !== "model.ts" && /createAnthropic|createGroq|createOllama/.test(stripComments(f.text)),
    );
    // A provider built anywhere else makes "which model drafted this" unanswerable.
    expect(choosers.map((f) => f.file)).toEqual([]);

    const model = await readFile(join(SRC, "model.ts"), "utf8");
    // Named in code, not read from the environment: a misconfigured .env must not be able to
    // quietly downgrade the one run that is meant to be evidence.
    expect(model).toMatch(/ACCEPTANCE_MODEL = "claude-opus-5-6"/);

    const acceptance = await readFile(join(SRC, "acceptance-run.ts"), "utf8");
    expect(acceptance).toMatch(/ACCEPTANCE_MODEL/);
    expect(acceptance).toMatch(/process\.exit\(2\)/);
  });

  it("6e. no automated test reaches a real provider", async () => {
    // This file is excluded: it NAMES those functions in order to forbid them, and matching
    // its own text would be a false positive that teaches us to loosen the check.
    const names = (await readdir(join(SRC, "..", "tests")))
      .filter((n) => n.endsWith(".test.ts"))
      .filter((n) => n !== "architecture.test.ts");
    for (const name of names) {
      const text = stripComments(await readFile(join(SRC, "..", "tests", name), "utf8"));
      // `pnpm test` must stay free, offline and deterministic. A test that calls a provider
      // costs money per run and goes red when someone else has a bad afternoon.
      expect(text, `${name} builds a real provider`).not.toMatch(/createAnthropic|createGroq|createOllama/);
      expect(text, `${name} reads a real key`).not.toMatch(/ANTHROPIC_API_KEY:\s*process\.env/);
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
