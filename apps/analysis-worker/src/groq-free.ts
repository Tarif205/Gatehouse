/**
 * What it takes to use Groq's FREE plan, kept away from the agent.
 *
 * The free plan allows about 8,000 tokens a minute for this model, and one of our questions is
 * about 5,000. So an answer is kept short, and only one question goes out a minute. The agent is
 * not told: it asks exactly what it asks any other model, and what differs is set here.
 */
import type { LanguageModel } from "ai";
import { wrapLanguageModel } from "ai";
import { StopAsking } from "./job-runner.js";

export const GROQ_FREE = {
  /** Groq's strongest free production model with structured output, checked 27 Dec 2026. */
  modelId: "openai/gpt-oss-120b",
  tokensPerMinute: 8_000,
  /** The question and the longest answer have to fit in one minute's tokens together. */
  maxOutputTokens: 2_500,
  /** A little over a minute, from the start of one question to the start of the next. */
  gapMs: 61_000,
} as const;

/** Lets one request out per gap. Retries go through here too, so they cannot break the limit. */
export function paced(send: typeof fetch, gapMs: number, onWait?: (ms: number) => void): typeof fetch {
  let next = 0;
  return async (input, init) => {
    const wait = next - Date.now();
    next = Math.max(next, Date.now()) + gapMs;
    if (wait > 0) {
      onWait?.(wait);
      await pause(wait, init?.signal);
    }
    const res = await send(input, init);
    if (res.status === 429 && (await isForToday(res.clone()))) {
      throw new StopAsking("Groq's free limit for today is reached; the rest can continue tomorrow");
    }
    return res;
  };
}

/**
 * Whether "too many" means the day's limit, or only this minute's, which waiting solves. Groq's
 * pages do not say how the message tells them apart, so any sign of a day is enough: the words, no
 * requests left (that header counts per day), or a wait no minute limit would ask for.
 */
async function isForToday(res: Response): Promise<boolean> {
  if (Number(res.headers.get("retry-after") ?? 0) > 120) return true;
  if (res.headers.get("x-ratelimit-remaining-requests") === "0") return true;
  return /per day|\b[TR]PD\b/i.test(await res.text());
}

function pause(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((done, fail) => {
    if (signal?.aborted) return fail(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      fail(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      done();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The same question, within the free plan's limits. */
export function withFreeLimits(model: Parameters<typeof wrapLanguageModel>[0]["model"]): LanguageModel {
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => ({
        ...params,
        maxOutputTokens: Math.min(
          params.maxOutputTokens ?? GROQ_FREE.maxOutputTokens,
          GROQ_FREE.maxOutputTokens,
        ),
        providerOptions: {
          ...params.providerOptions,
          groq: {
            // Strict mode needs every field required. Ours has optional ones and a free-form one,
            // so the answer is checked against the form by us, as every provider's is.
            strictJsonSchema: false,
            // Thinking counts against the same short answer.
            reasoningEffort: "low",
          },
        },
      }),
    },
  });
}
