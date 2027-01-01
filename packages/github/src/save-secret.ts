/**
 * Saves the GitHub App's client secret in `.env`, after asking GitHub whether it is right.
 *
 *   pnpm github:secret
 *
 * It is pasted into a question, and not written behind the command: there, the terminal would keep it
 * in its history. It is never shown.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseEnv } from "node:util";
import { withValues } from "./env-file.js";
import { appFromEnv, connectGithub } from "./index.js";

const ENV = join(import.meta.dirname, "..", "..", "..", ".env");

function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const silent = new Writable({ write: (_part, _how, done) => done() });
  const lines = createInterface({ input: process.stdin, output: silent, terminal: process.stdin.isTTY });
  return new Promise((done) => {
    lines.once("line", (line) => {
      done(line.trim());
      lines.close();
    });
    lines.once("close", () => done("")); // nothing was pasted
  });
}

async function main() {
  const before = await readFile(ENV, "utf8").catch(() => "");
  const app = appFromEnv(parseEnv(before) as NodeJS.ProcessEnv);
  if (!app) throw new Error("Set up the GitHub App first: pnpm github:key (see the README).");
  const secret = await askHidden("Paste the client secret (it stays invisible) and press Enter: ");
  console.log();
  if (!/^[A-Za-z0-9_]{20,}$/.test(secret)) throw new Error("That is not a client secret. Nothing was saved.");
  if (!(await connectGithub(app).accepts(secret))) {
    throw new Error("GitHub gave an answer that we do not know. Nothing was saved.");
  }
  await writeFile(ENV, withValues(before, { GITHUB_APP_CLIENT_SECRET: secret }));
  console.log("GitHub accepts it, and it is in .env now. Stop and start Gatehouse again.");
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
