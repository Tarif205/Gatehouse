/** What makes a run a demo: how it is labelled, and what it may cost, which is nothing. */
import type { RunMode } from "./acceptance-core.js";
import { ACCEPTANCE_MODEL, type ChosenModel } from "./model.js";

/** Printed at the start of EVERY line, so that no line can be quoted or shown without it. */
export const DEMO_LABEL = "demo - not evidence";

export function demoMode(chosen: ChosenModel): RunMode {
  const local = chosen.provider === "ollama";
  return {
    tag: DEMO_LABEL,
    banner:
      `${DEMO_LABEL.toUpperCase()}\n` +
      `Model: ${chosen.modelId}, ${local ? "on this machine" : "on Groq's free plan"}\n` +
      `These checks are the real ones, but the model is not the one we will ship.\n` +
      `A pass here is not a product claim, and a failure here is a fact about\n` +
      `this model, not about the agent. Only ${ACCEPTANCE_MODEL} answers that.`,
    // Generous: a local model on a laptop is slow, and so is one question a minute.
    limits: { maxSeconds: 3600, maxCostUsd: 0 },
    pricePerMTok: { input: 0, output: 0 },
    costNote: local
      ? "no money spent - the model ran on this machine"
      : "free on Groq's free plan (an upgraded Groq account would be billed)",
    askAgainIfUnusable: true,
    evidence: false,
  };
}
