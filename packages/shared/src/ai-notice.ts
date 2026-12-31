/**
 * What a developer is told, and agrees to, before any of their code goes to an AI service.
 *
 * It lives here because two programs need the same words: the API shows them and records the
 * answer, and the worker checks that answer again before it sends anything. An agreement holds
 * for exactly the words that were shown, so changing a notice asks everybody again. Change one
 * when what is sent changes, or what the service does with it.
 */
export type AiProvider = "groq" | "ollama" | "anthropic";
export type AiService = { name: string; notice: readonly string[]; link?: string };

const SENT =
  "Sent: for each operation, its own code, the checks that run before it, the helpers it calls and their file names, its part of your API description, and your policy text.";
const NOT_SENT =
  "Not sent: .env files and code that no operation uses. If the scan finds a possible secret, nothing is sent.";

export const AI_SERVICES: Record<AiProvider, AiService> = {
  groq: {
    name: "Groq",
    notice: [
      "Parts of this app’s code are sent to Groq, an outside company, whose AI suggests the tools.",
      SENT,
      NOT_SENT,
      // console.groq.com/docs/your-data, read on 29 Dec 2026.
      "Groq says it does not keep this by default, but may keep some of it for up to 30 days, in the United States, to fix errors or look into abuse. You can turn that off under Data Controls in your Groq account.",
    ],
    link: "https://console.groq.com/docs/your-data",
  },
  ollama: {
    name: "Ollama",
    notice: [
      "Parts of this app’s code are read by an AI model that runs in your own Ollama, normally on this computer.",
      SENT,
      NOT_SENT,
    ],
  },
  anthropic: {
    name: "Anthropic",
    notice: [
      "Parts of this app’s code are sent to Anthropic, an outside company, whose AI suggests the tools.",
      SENT,
      NOT_SENT,
      "How long Anthropic keeps it depends on the terms of your Anthropic account.",
    ],
  },
};

export const isAiProvider = (p: unknown): p is AiProvider =>
  typeof p === "string" && Object.hasOwn(AI_SERVICES, p);

/** The notice as one text: what is stored, and what an agreement is compared with. */
export const noticeText = (provider: AiProvider) => AI_SERVICES[provider].notice.join("\n");

/**
 * Whether the newest agreement of a project is for this service, for what it says today, and for this
 * code: the GitHub repository with this number, or null for code on this computer.
 */
export const covers = (
  newest: { provider?: unknown; notice?: unknown; repositoryId?: unknown } | undefined,
  provider: AiProvider,
  repositoryId: string | null,
): boolean =>
  newest?.provider === provider &&
  newest.notice === noticeText(provider) &&
  (newest.repositoryId ?? null) === repositoryId;
