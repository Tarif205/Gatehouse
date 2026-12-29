/**
 * The one place a model is chosen.
 *
 * Everything else in the worker takes a model as an argument and never knows which provider
 * answered. That is the point: the discovery agent must be judged on what it drafts, and a
 * provider hard-wired into the agent makes "would a different model do better" an
 * experiment nobody can run.
 *
 * Three providers, selected by MODEL_PROVIDER in .env:
 *   anthropic - the real thing. The acceptance test runs here and nowhere else.
 *   groq      - a free model, for the demo and the smoke test. Its DRAFTS are not evidence
 *               of anything. What its free plan needs is in groq-free.ts.
 *   ollama    - the same, locally, with no account at all.
 *
 * Automated tests use none of them. They use a recorded model (see tests/recorded-model.ts),
 * so the suite is free, offline and deterministic, and a change in a provider's wording can
 * never turn our tests red.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGroq } from "@ai-sdk/groq";
import type { AiProvider } from "@packages/shared";
import type { LanguageModel } from "ai";
import { createOllama } from "ollama-ai-provider-v2";
import { GROQ_FREE, paced, withFreeLimits } from "./groq-free.js";

export type ProviderName = AiProvider;

/**
 * The model the acceptance test must run on. Named here rather than in .env so that a
 * misconfigured environment cannot quietly downgrade the one run that is meant to be
 * evidence - the test asserts this exact id.
 */
export const ACCEPTANCE_MODEL = "claude-opus-5-6";

/**
 * How the model is asked, written down so a result can say what it was a result OF.
 *
 *   effort          - the provider's own default for this model, sent explicitly so that a
 *                     change of default cannot change the instrument without anyone noticing.
 *   maxOutputTokens - about eight times a normal draft, thinking included. Left unset it is
 *                     128,000, and ONE such answer costs more than a whole run may spend.
 *   maxRetries      - for a busy or broken provider only, never for an answer we disliked.
 */
export const MODEL_SETTINGS = { effort: "medium", maxOutputTokens: 16_000, maxRetries: 2 } as const;

/** Which providers may be believed, and which only prove the wiring works. */
export const EVIDENCE_GRADE: Record<ProviderName, "evidence" | "smoke-test-only"> = {
  anthropic: "evidence",
  groq: "smoke-test-only",
  ollama: "smoke-test-only",
};

export type ChosenModel = {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
  /** Whether a draft from this model may be treated as a result. */
  grade: "evidence" | "smoke-test-only";
};

const DEFAULT_MODEL_IDS: Record<ProviderName, string> = {
  anthropic: ACCEPTANCE_MODEL,
  groq: GROQ_FREE.modelId,
  // Small enough to sit entirely in 4GB of VRAM, and a coder model, which matters: the
  // task is reading source. Override with MODEL_ID for a bigger machine.
  ollama: "qwen2.5-coder:3b",
};

function readProvider(env: NodeJS.ProcessEnv): ProviderName {
  const raw = (env.MODEL_PROVIDER ?? "anthropic").trim().toLowerCase();
  if (raw === "anthropic" || raw === "groq" || raw === "ollama") return raw;
  throw new Error(
    `MODEL_PROVIDER is "${raw}"; it must be one of anthropic, groq, ollama. Refusing to guess.`,
  );
}

/**
 * Builds the model named by the environment.
 *
 * Fails closed on a missing key rather than falling back to another provider: a worker that
 * silently analysed a customer's repository with whatever happened to be configured would
 * produce drafts nobody could account for.
 */
export function chooseModel(
  env: NodeJS.ProcessEnv = process.env,
  /** Told when a question is held back, so a run can say why nothing seems to happen. */
  opts: { onWait?: (ms: number) => void } = {},
): ChosenModel {
  const provider = readProvider(env);
  const modelId = env.MODEL_ID?.trim() || DEFAULT_MODEL_IDS[provider];
  const grade = EVIDENCE_GRADE[provider];

  switch (provider) {
    case "anthropic": {
      const apiKey = env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
      return { provider, modelId, grade, model: createAnthropic({ apiKey })(modelId) };
    }
    case "groq": {
      const apiKey = env.GROQ_API_KEY;
      if (!apiKey) throw new Error("GROQ_API_KEY is not set");
      // `fetch` is looked up at each call, so a test can replace it.
      const send = paced((url, init) => fetch(url, init), GROQ_FREE.gapMs, opts.onWait);
      const model = withFreeLimits(createGroq({ apiKey, fetch: send })(modelId));
      return { provider, modelId, grade, model };
    }
    case "ollama": {
      // No key: it is a local server. A wrong address should fail loudly at call time.
      const baseURL = env.OLLAMA_BASE_URL ?? "http://localhost:11434/api";
      return { provider, modelId, grade, model: createOllama({ baseURL })(modelId) };
    }
  }
}
