/**
 * The copies of a developer's code on this computer. None of them may stay.
 *
 * What these tests prove:
 *   - a copy is gone before the AI is asked anything, and after an analysis that failed
 *   - a program that is stopped deletes its copy, also while git still uses it
 *   - what a killed program left behind is deleted, and what a running one uses is not
 *   - nothing else in the temporary folder is touched
 *   - the worker does this when it starts, and goes on doing it
 *
 * Another program is a real one here. Windows has no polite way to stop it from outside, so a stop
 * is asked for inside that program, which is what Ctrl+C does too.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { push } from "../../tool-runtime/src/db/push.js";
import { seed } from "../../tool-runtime/src/db/seed-helpdesk.js";
import { deleteLeftovers, keepClean, newCopy } from "../src/copies.js";
import { connect } from "../src/db.js";
import { fetchCode } from "../src/fetcher.js";
import { workOnce } from "../src/worker.js";
import { agree, RECORDED, recordedModel } from "./recorded-model.js";

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "..", "..", "..");
const WORKER = join(ROOT, "apps", "analysis-worker");
const LONG_AGO = new Date(Date.now() - 11 * 60_000);
const old = { ...process.env };
const children: ChildProcess[] = [];
let sql: ReturnType<typeof connect>;
let temp: string;

beforeAll(async () => {
  await push();
  sql = connect();
  // A temporary folder of our own: a Gatehouse that runs beside the tests has its copies in the other.
  temp = await mkdtemp(join(tmpdir(), "gatehouse-copies-test-"));
  Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp });
});
beforeEach(async () => {
  await sql`delete from job where status = 'submitted'`;
  await seed();
  await agree(sql);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const name of await readdir(temp)) {
    await rm(join(temp, name), { recursive: true, force: true, maxRetries: 9 });
  }
});
afterAll(async () => {
  for (const k of ["TEMP", "TMP", "TMPDIR"]) {
    if (old[k] === undefined) delete process.env[k];
    else process.env[k] = old[k];
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 9 });
  await sql`delete from worker`;
  await sql.end();
});

/** All that is in the temporary folder, except what the program that runs TypeScript keeps there. */
const left = async () => (await readdir(temp)).filter((n) => !n.startsWith("tsx-"));
async function folder(name: string, at = new Date()) {
  const dir = join(temp, name);
  await mkdir(dir);
  await writeFile(join(dir, "server.js"), "code");
  await utimes(dir, at, at);
  return name;
}
/** Has a file open for so long, in the one way that keeps Windows from deleting it. */
const holding = (file: string, ms: number) => [
  "-NoProfile",
  "-Command",
  `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'None'); 'open'; Start-Sleep -Milliseconds ${ms}`,
];
/** Another program that makes a copy, says where it is, and goes on as told. */
async function program(goesOn: string, before = "", env: NodeJS.ProcessEnv = process.env) {
  const text = `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { existsSync, readdirSync, writeFileSync } from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    import { newCopy } from "./src/copies.ts";
    import { fetchCode } from "./src/fetcher.ts";
    ${before}
    const copy = await newCopy();
    writeFileSync(copy.dir + "/server.js", "code", { mode: 0o444 });
    console.log(copy.dir);
    ${goesOn}`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", text], {
    cwd: WORKER,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  let said = "";
  child.stdout.setEncoding("utf8").on("data", (d) => {
    said += d;
  });
  const ended = once(child, "close");
  await once(child.stdout, "data");
  const name = said.split(/[\\/\r\n]+/).find((n) => n.startsWith("gatehouse-code-")) as string;
  return { child, name, ended: async () => ({ code: (await ended)[0], said }) };
}
const STAYS = "setInterval(() => {}, 1000);";

describe("an analysis", () => {
  async function analyse(over: { ref?: string; maxSeconds?: number; before?: () => Promise<void> } = {}) {
    await sql`insert into job (id, number, project_slug, source_kind, source_ref, source_subpath, policies, status, requested_by)
      values (${randomUUID()}, 1, 'helpdesk', 'local-git', ${over.ref ?? "HEAD"}, 'fixtures/helpdesk',
        ${sql.json({ summary: "Own tickets only." })}, 'submitted', 'sara')`;
    const { model } = recordedModel(
      Object.keys(RECORDED)
        .sort()
        .map((route) => ({ object: RECORDED[route] })),
    );
    const answer = model.doGenerate.bind(model);
    model.doGenerate = async (options) => {
      await over.before?.();
      return answer(options);
    };
    const done = await workOnce(sql, "w", {
      repoPath: ROOT,
      model,
      provider: "ollama",
      limits: { maxSeconds: over.maxSeconds ?? 600, maxCostUsd: 2 },
    });
    return done?.out;
  }

  it("has deleted its copy before the AI is asked anything", async () => {
    const seen: string[][] = [];
    const before = async () => {
      seen.push(await left());
    };
    expect(await analyse({ before })).toMatchObject({ ok: true });
    expect(seen).toEqual([[], [], [], []]);
  });

  it.each([
    ["the version is not there", { ref: "no-such-branch" }, "no-such-branch"],
    ["it stops between copying and reading", { maxSeconds: -1 }, "limit reached"],
    ["the AI does not answer", { before: () => Promise.reject(new Error("no connection")) }, undefined],
  ])("leaves none when %s", async (_what, over, reason) => {
    const out = await analyse(over);
    if (reason) expect(out).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    expect(await left()).toEqual([]);
  });

  it("leaves none when the files cannot be copied", async () => {
    const source = { kind: "local-git", repoPath: ROOT, ref: "HEAD", subpath: "no/such/folder" } as const;
    await expect(fetchCode(source)).rejects.toThrow("no/such/folder");
    expect(await left()).toEqual([]);
  });
});

describe("a program that is stopped", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"])("deletes its copy for %s", async (signal) => {
    const other = await program(`process.emit("${signal}"); await sleep(500);`);
    expect((await other.ended()).code).toBe(1); // it was ended, and did not come to its end
    expect(await left()).toEqual([]);
  });

  it("ends what still writes into its copy, and then deletes it", async () => {
    const writes = `
      const { mkdirSync, writeFileSync } = require("node:fs");
      let i = 0;
      setInterval(() => {
        mkdirSync(process.argv[1], { recursive: true });
        writeFileSync(process.argv[1] + "/" + i++, "code");
      }, 1);`;
    const other = await program(`
      const writer = spawn(process.execPath, ["-e", ${JSON.stringify(writes)}, copy.dir], { signal: copy.signal });
      writer.on("error", () => {});
      while (!existsSync(copy.dir + "/5")) await sleep(5);
      process.emit("SIGINT");`);
    expect((await other.ended()).code).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("ends a git that would take long, and deletes what it has copied by then", async () => {
    // git is told here to run a program for each file, which takes its time.
    const repo = join(temp, "repo");
    const git = (...args: string[]) => run("git", ["-C", repo, ...args]);
    await mkdir(repo);
    await writeFile(join(repo, ".gitattributes"), "slow.txt filter=slow\n");
    await writeFile(join(repo, "slow.txt"), "code");
    await git("init", "-q");
    await git("add", "-A");
    await git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x");
    await git("config", "filter.slow.smudge", "sleep 15; cat");
    // Windows often finds a small git first, which starts the real one. Ctrl+C reaches both, this does not.
    const real = (await git("--exec-path")).stdout.trim();
    const places = [real, join(real, "../../../usr/bin"), process.env.PATH];
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$/i.test(name)));
    env.PATH = places.join(delimiter);
    const slow = `
      fetchCode({ kind: "local-git", repoPath: ${JSON.stringify(repo)}, ref: "HEAD" }).catch(() => {});
      const isCopied = () => readdirSync(${JSON.stringify(temp)}).some((n) =>
        n.startsWith("gatehouse") && existsSync(${JSON.stringify(temp)} + "/" + n + "/.gatehouse-index.lock"));
      while (!isCopied()) await sleep(5);
      process.emit("SIGINT");`;
    const other = await program(slow, "", process.platform === "win32" ? env : process.env);
    expect((await other.ended()).code).toBe(1);
    expect(await left()).toEqual(["repo"]);
  });

  it.runIf(process.platform === "win32")("waits for a file that is still open", async () => {
    const other = await program(`
      const args = ${JSON.stringify(holding("FILE", 1200))}.map((a) => a.replace("FILE", copy.dir + "/server.js"));
      await once(spawn("powershell", args).stdout, "data");
      process.emit("SIGINT");`);
    await other.ended();
    expect(await left()).toEqual([]);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"])(
    "is given the time it needs for %s, when it has its own way",
    async (signal) => {
      const itsOwn = `
      process.once("${signal}", async () => {
        await sleep(300);
        console.log("said goodbye");
        process.exit(0);
      });`;
      const other = await program(`process.emit("${signal}");`, itsOwn);
      const { code, said } = await other.ended();
      expect(code).toBe(0);
      expect(said).toContain("said goodbye");
      expect(await left()).toEqual([]);
    },
  );

  it("ends at the second Ctrl+C when its own way does not come to an end", async () => {
    const stop = `process.emit("SIGINT");`;
    const other = await program(`${stop} ${stop} ${STAYS}`, `process.once("SIGINT", () => {});`);
    expect((await other.ended()).code).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("deletes the rest of a copy that was just being deleted", async () => {
    const other = await program(`
      for (let i = 0; i < 300; i++) writeFileSync(copy.dir + "/" + i, "code");
      copy.dispose();
      await sleep(1);
      process.exit(0);`);
    await other.ended();
    expect(await left()).toEqual([]);
  });
});

describe("what was left behind", () => {
  it("is deleted when its program was killed, and not while that one runs", async () => {
    const other = await program(STAYS);
    expect(await deleteLeftovers()).toBe(0);
    expect(await left()).toEqual([other.name]);
    other.child.kill("SIGKILL");
    await other.ended();
    expect(await left()).toEqual([other.name]); // a killed program deletes nothing itself
    expect(await deleteLeftovers()).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("is deleted when its number belongs to another program by now", async () => {
    await folder(`gatehouse-code-${process.ppid}-aaaaaa`, LONG_AGO);
    const used = await folder(`gatehouse-code-${process.ppid}-bbbbbb`);
    expect(await deleteLeftovers()).toBe(1);
    expect(await left()).toEqual([used]);
  });

  it("is deleted when an older version made it, which gave no number", async () => {
    await folder("gatehouse-code-aB3dE6", LONG_AGO);
    const used = await folder("gatehouse-code-123456");
    expect(await deleteLeftovers()).toBe(1);
    expect(await left()).toEqual([used]);
  });

  it("is never something else, whatever it is called", async () => {
    const mine = join(temp, "mine");
    await mkdir(mine);
    await writeFile(join(mine, "keep.txt"), "mine");
    await symlink(mine, join(temp, "gatehouse-code-999999-linked"), "junction");
    await writeFile(join(temp, "gatehouse-code-999999-afile1"), "mine");
    for (const name of [
      "gatehouse-code-",
      "gatehouse-code-notes",
      "my-gatehouse-code-abcdef",
      "gatehouse-code-1-abcdef-2",
    ]) {
      await folder(name, LONG_AGO);
    }
    const before = await left();
    expect(await deleteLeftovers()).toBe(0);
    expect(await left()).toEqual(before);
    expect(await readFile(join(mine, "keep.txt"), "utf8")).toBe("mine");
  });

  it("is not a copy this program uses itself, even if the computer slept for an hour", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const copy = await newCopy();
    await utimes(copy.dir, LONG_AGO, LONG_AGO);
    expect(await deleteLeftovers()).toBe(0);
    // It is marked every minute, which is what other programs go by.
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(async () => expect((await stat(copy.dir)).mtimeMs).toBeGreaterThan(LONG_AGO.getTime()));
    await copy.dispose();
    expect(await left()).toEqual([]);
  });

  it.runIf(process.platform === "win32")("is not said when a file was only open for a moment", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const copy = await newCopy();
    await writeFile(join(copy.dir, "server.js"), "code");
    const holder = spawn("powershell", holding(join(copy.dir, "server.js"), 1000));
    children.push(holder);
    await once(holder.stdout, "data");
    await copy.dispose();
    expect(await left()).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("is tried again when something else had it open", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const copy = await newCopy();
    await writeFile(join(copy.dir, "server.js"), "code");
    const holder = spawn("powershell", holding(join(copy.dir, "server.js"), 60_000));
    children.push(holder);
    await once(holder.stdout, "data");
    await copy.dispose();
    expect(error).toHaveBeenCalledTimes(1);
    await utimes(copy.dir, LONG_AGO, LONG_AGO);
    expect(await deleteLeftovers()).toBe(0);
    expect(error).toHaveBeenCalledTimes(1); // once is enough
    holder.kill("SIGKILL");
    await once(holder, "exit");
    await vi.waitFor(async () => expect(await deleteLeftovers()).toBe(1));
    expect(await left()).toEqual([]);
  });
});

describe("the worker", () => {
  it("deletes what was left behind when it starts, and every ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const said: string[] = [];
    await folder("gatehouse-code-aaaaaa", LONG_AGO);
    await keepClean((line) => said.push(line));
    expect(await left()).toEqual([]);
    await folder("gatehouse-code-bbbbbb", LONG_AGO);
    await folder("gatehouse-code-cccccc", LONG_AGO);
    vi.advanceTimersByTime(10 * 60_000);
    await vi.waitFor(async () => expect(await left()).toEqual([]));
    await vi.waitFor(() =>
      expect(said).toEqual([
        "deleted a copy of code that an earlier run left behind",
        "deleted 2 copies of code that an earlier run left behind",
      ]),
    );
  });

  it("goes on when it cannot look for them", async () => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const said: string[] = [];
    Object.assign(process.env, {
      TEMP: join(temp, "gone"),
      TMP: join(temp, "gone"),
      TMPDIR: join(temp, "gone"),
    });
    await keepClean((line) => said.push(line));
    Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp });
    expect(said).toEqual([expect.stringContaining("could not look for copies")]);
  });

  it("does so as a program, before it takes any work", async () => {
    await folder("gatehouse-code-aaaaaa", LONG_AGO);
    const child = spawn(process.execPath, ["--import", "tsx", "src/worker.ts"], {
      cwd: WORKER,
      env: { ...process.env, MODEL_PROVIDER: "ollama", MODEL_ID: "free-model" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    let said = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      said += d;
    });
    await vi.waitFor(() => expect(said).toContain("ready"), { timeout: 20_000 });
    expect(said.indexOf("deleted a copy")).toBeGreaterThan(-1);
    expect(said.indexOf("deleted a copy")).toBeLessThan(said.indexOf("ready"));
    expect(await left()).toEqual([]);
  });
});
