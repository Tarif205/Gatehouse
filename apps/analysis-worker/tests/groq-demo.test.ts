/**
 * The demo on Groq's free plan: inside its limits, and never mistaken for a result.
 *
 * Only the network is replaced. What these tests cannot show is that Groq accepts the request;
 * that takes one run with a real free key.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runThreeChecks } from "../src/acceptance-core.js";
import { demoMode } from "../src/demo-mode.js";
import { draftCandidate } from "../src/discovery-agent.js";
import type { EvidenceFile } from "../src/analyse.js";
import { whyUnusable } from "../src/draft-schema.js";
import { GROQ_FREE, paced } from "../src/groq-free.js";
import { ACCEPTANCE_MODEL, chooseModel } from "../src/model.js";
import { RECORDED } from "./recorded-model.js";

const GAP = "GET /tickets/{id}";
const ENV = { MODEL_PROVIDER: "groq", GROQ_API_KEY: "fake-key" } as NodeJS.ProcessEnv;
type Body = {
  model: string;
  max_tokens: number;
  reasoning_effort: string;
  messages: unknown[];
  response_format: { type: string; json_schema: { strict: boolean; schema: object } };
};

const askedAbout = (body: Body) =>
  /fill in the form about: (\S+ [^\s\\]+)/.exec(JSON.stringify(body.messages))?.[1] ?? "";

/** Moves the clock only when something waits for it, so real work never uses up the time limit. */
async function skippingWaits<T>(run: Promise<T>): Promise<T> {
  let done = false;
  const ended = run.finally(() => {
    done = true;
  });
  while (!done) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
    await new Promise((next) => setImmediate(next));
  }
  return await ended;
}

/** `bad` answers, by operation, are given first, one for each time it is asked. */
function fakeGroq(bad: Record<string, string[]> = {}) {
  const sent: Body[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const operation = askedAbout(body);
    const answer = RECORDED[operation] ?? RECORDED[GAP];
    return Response.json({
      id: "1",
      object: "chat.completion",
      created: 1,
      model: body.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: bad[operation]?.shift() ?? JSON.stringify(answer) },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 5000, completion_tokens: 900, total_tokens: 5900 },
    });
  });
  return sent;
}
const candidate = {
  method: "GET",
  path: "/tickets/{id}",
  foundIn: "code",
  notInOpenApi: true,
  evidence: { file: "app.ts", line: 1, rawPath: "" },
} as const;
const files = [
  {
    path: "app.ts",
    text: 'if (path === "/tickets/{id}" && method === "GET") send();',
    bytes: 57,
    scan: "clean",
    untrusted: true,
  },
] satisfies EvidenceFile[];
const ask = (model: ReturnType<typeof chooseModel>) =>
  draftCandidate({ model: model.model, candidate, files, policy: "" });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("1. asks the free model for our form, with a short answer and little thinking", async () => {
  const sent = fakeGroq();
  expect((await ask(chooseModel(ENV))).ok).toBe(true);
  expect(sent[0]).toMatchObject({
    model: "openai/gpt-oss-120b",
    max_tokens: GROQ_FREE.maxOutputTokens,
    reasoning_effort: "low",
    response_format: { type: "json_schema", json_schema: { strict: false } },
  });
  expect(sent[0]?.response_format.json_schema.schema).toHaveProperty("properties.inputSchema");
});

it("2. a whole demo run waits between questions, labels every line, and fits each in a minute", async () => {
  const sent = fakeGroq();
  const at: number[] = [];
  const answer = fetch;
  vi.stubGlobal("fetch", (...a: Parameters<typeof fetch>) => {
    at.push(Date.now());
    return answer(...a);
  });
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
  const waits: number[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  const chosen = chooseModel(ENV, { onWait: (ms) => waits.push(ms) });
  const run = skippingWaits(runThreeChecks(chosen, demoMode(chosen)));
  await run;

  expect(sent.length).toBeGreaterThanOrEqual(4);
  expect(waits).toHaveLength(sent.length - 1);
  for (let i = 1; i < at.length; i++) {
    expect((at[i] as number) - (at[i - 1] as number)).toBeGreaterThanOrEqual(60_000);
  }
  // 3.3 characters a token is more tokens than text like this really has.
  for (const body of sent) {
    const asked = (JSON.stringify(body.messages).length + JSON.stringify(body.response_format).length) / 3.3;
    expect(asked + body.max_tokens).toBeLessThan(GROQ_FREE.tokensPerMinute);
  }

  expect(printed.length).toBeGreaterThan(10);
  for (const line of printed.join("\n").split("\n")) expect(line).toMatch(/^\[demo - not evidence\] /);
  const all = printed.join("\n");
  expect(all.match(/DEMO - NOT EVIDENCE/g)).toHaveLength(2); // above the verdict and below it
  expect(all).toContain("openai/gpt-oss-120b, on Groq's free plan");
  expect(all).not.toMatch(/this machine|spent \$/);
  expect(all).toContain(`Only ${ACCEPTANCE_MODEL} answers that`);
});

it("3. the local model is still described as local", () => {
  const mode = demoMode(chooseModel({ MODEL_PROVIDER: "ollama" } as NodeJS.ProcessEnv));
  expect(mode.banner).toContain("on this machine");
  expect(mode.costNote).toMatch(/no money spent/);
  expect(mode.evidence).toBe(false);
});

it("4. a run that is stopped does not sit out the wait", async () => {
  const send = vi.fn(async () => new Response("ok"));
  const slow = paced(send as unknown as typeof fetch, 60_000);
  await slow("http://x");
  const started = Date.now();
  await expect(slow("http://x", { signal: AbortSignal.timeout(50) })).rejects.toThrow();
  await expect(slow("http://x", { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(2000);
  expect(send).toHaveBeenCalledTimes(1);
});

it("5. an empty MODEL_ID, as .env.example has it, means the default", () => {
  expect(chooseModel({ ...ENV, MODEL_ID: "" }).modelId).toBe("openai/gpt-oss-120b");
  expect(chooseModel({ ...ENV, MODEL_ID: " other/model " }).modelId).toBe("other/model");
});

it.each([
  ["acceptance-run.ts", { MODEL_PROVIDER: "groq", GROQ_API_KEY: "fake", MODEL_ID: ACCEPTANCE_MODEL }],
  ["demo-run.ts", { MODEL_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "fake", MODEL_ID: "" }],
])("6. %s refuses the other one's model", (script, env) => {
  let failed: { status?: number; stderr?: string } = {};
  try {
    execFileSync(process.execPath, ["--import", "tsx", join("src", script)], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (err) {
    failed = err as typeof failed;
  }
  expect(failed.status).toBe(2);
  expect(failed.stderr).toMatch(/refusing to run/);
});

/** The whole run, with the waiting skipped. */
async function runWith(bad: Record<string, string[]>, change: object = {}) {
  const sent = fakeGroq(bad);
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const chosen = chooseModel(ENV);
  const run = skippingWaits(runThreeChecks(chosen, { ...demoMode(chosen), ...change }));
  const out = await run;
  const asked = sent.filter((b) => askedAbout(b) === "POST /tickets").length;
  const failed = out.report.rules.filter((r) => !r.passed).map((r) => r.rule[0]);
  return { ...out, asked, failed, printed: printed.join("\n") };
}
const WRONG = JSON.stringify({ ...RECORDED["POST /tickets"], toolName: "PRIVATE Name", evidence: [] });

it("7. an answer that does not fit the form says why, and is asked for once more", async () => {
  const { asked, failed, printed, report } = await runWith({ "POST /tickets": [WRONG] });
  expect(asked).toBe(2);
  expect(failed).toEqual([]);
  expect(printed).toMatch(
    /POST \/tickets: unusable answer: toolName \(.+\); evidence \(.+\) - asking once more/,
  );
  expect(printed).toContain("1 asked once more");
  expect(printed).not.toContain("PRIVATE Name");
  // It is not hidden: the first answer still counts as missing, and it is in the report.
  expect(report.firstAnswer.tools).toBe(false);
  expect(report.afterValidator.tools).toBe(true);
  const attempts = report.candidates.find((c) => c.operation === "POST /tickets")?.attempts;
  expect(attempts?.map((a) => a.result)).toEqual(["asked-again", "accepted"]);
});

it("8. once more, and not again", async () => {
  const { asked, failed } = await runWith({ "POST /tickets": [WRONG, WRONG] });
  expect(asked).toBe(2);
  expect(failed).toEqual(["1", "5"]);
});

it("8b. once for each operation, not once for each correction", async () => {
  const badlyCited = JSON.stringify({
    ...RECORDED["POST /tickets"],
    evidence: [{ file: "src/nowhere.ts", line: 1, supports: "nothing" }],
  });
  const { asked, failed } = await runWith({ "POST /tickets": [WRONG, badlyCited, WRONG] });
  expect(asked).toBe(3);
  expect(failed).toContain("5");
});

it("9. a run that is evidence never asks again, even if told to", async () => {
  const { asked, failed, printed } = await runWith({ "POST /tickets": [WRONG] }, { evidence: true });
  expect(asked).toBe(1);
  expect(failed).toContain("5");
  expect(printed).toMatch(/unusable answer: toolName/);
});

it("10. says what is wrong with an answer, and never what it said", () => {
  expect(whyUnusable("")).toBe("the answer was empty");
  expect(whyUnusable('{"toolName": "secret')).toBe("the answer was not complete JSON");
  expect(whyUnusable("[]")).toMatch(/^the form \(/);
  expect(whyUnusable(WRONG)).toMatch(/^toolName \(\w+\); evidence \(\w+\)$/);
});
