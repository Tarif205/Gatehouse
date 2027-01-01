/**
 * Saves the GitHub App's number and key in `.env`, after asking GitHub whether they work.
 *
 *   pnpm github:key 123456 "C:\Users\you\Downloads\my-app.private-key.pem"
 *
 * The key is never printed.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withValues } from "./env-file.js";
import { connectGithub, makeApp } from "./index.js";

const ENV = join(import.meta.dirname, "..", "..", "..", ".env");
const [id, file] = process.argv.slice(2);

async function main() {
  if (!id || !/^\d+$/.test(id) || !file) {
    throw new Error('Give the App ID and the key file: pnpm github:key 123456 "C:\\path\\to\\key.pem"');
  }
  const pem = await readFile(file, "utf8").catch(() => {
    throw new Error(`There is no file at ${file}`);
  });
  const { name } = await connectGithub(makeApp(id, pem)).about();
  const before = await readFile(ENV, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  const values = { GITHUB_APP_ID: id, GITHUB_APP_PRIVATE_KEY: Buffer.from(pem).toString("base64") };
  await writeFile(ENV, withValues(before, values));
  console.log(`GitHub knows this app as "${name}". Its number and key are now in .env.

Next:
  1. Save the client secret too, for the button "Connect GitHub": pnpm github:secret
  2. Stop and start Gatehouse and the worker again.
  3. Delete the key file. It is not needed any more: ${file}`);
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
