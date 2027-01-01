import type { AccessChoices } from "./choices";

export type Tool = {
  tool_name: string;
  api_method: string;
  api_path: string;
  effect: string;
  description: string;
  needs_confirmation: boolean;
  safe_to_repeat: boolean;
  version_id: string;
  access_review: string;
  /** Drafted by a model, and which grade it had. Absent for a tool written by hand. */
  drafted_by_ai?: boolean;
  model_grade?: string | null;
};
export type Call = {
  customer_id: string | null;
  tool_name: string;
  outcome: string;
  created_at: string;
  app_called: boolean;
};
export type Version = {
  id: string;
  number: number;
  status: string;
  published_by: string | null;
  published_at: string | null;
  access_copied_from: string | null;
  access_prepared: boolean;
  /** The analysis its tools come from. Null for one written by hand, and missing from the example. */
  analysis?: number | null;
};
export type Snapshot = {
  /** `identity_chosen`: how the app learns who the customer is. Missing from the example. */
  project: { name: string; slug: string; identity_chosen?: boolean };
  versions: Version[];
  tools: Tool[];
  calls: Call[];
};
export function preview(): Snapshot {
  const versions = [4, 3, 2].map((number) => ({
    number,
    id: String(number),
    status: number === 4 ? "draft" : number === 3 ? "live" : "old",
    published_by: number === 4 ? null : "Sara",
    published_at: number === 4 ? null : new Date(Date.now() - (4 - number) * 86400000 * 16).toISOString(),
    access_copied_from: null,
    access_prepared: false,
  }));
  const spec = [
    ["list_my_tickets", "GET", "/tickets", "List tickets belonging to the signed-in customer."],
    ["create_ticket", "POST", "/tickets", "Create a support ticket for the signed-in customer."],
    ["close_my_ticket", "POST", "/tickets/close", "Close one of the customer’s tickets permanently."],
  ] as const;
  const tools = versions.flatMap((v) =>
    spec.slice(0, v.number === 2 ? 2 : 3).map(([tool_name, api_method, api_path, description], i) => ({
      tool_name,
      api_method,
      api_path,
      description,
      effect: description,
      version_id: v.id,
      needs_confirmation: i === 2,
      safe_to_repeat: i === 0,
      access_review: v.number === 4 && i === 2 ? "pending" : "not_required",
    })),
  );
  const users = ["alice", "bob", "maya", "jonah", "leah", "sam", "priya", "omar"];
  const calls: Call[] = [];
  const now = new Date();
  for (let i = 0; i < 30; i++) {
    const count = [
      83, 112, 78, 143, 137, 166, 113, 129, 161, 131, 118, 142, 181, 190, 134, 176, 126, 157, 124, 104, 133,
      154, 112, 164, 142, 191, 177, 213, 174, 221,
    ][i]!;
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    start.setDate(now.getDate() - i);
    for (let j = 0; j < count; j++) {
      const k = (j * 17 + i * 23) % 100;
      const outcome = k < 5 ? "refused" : k < 7 ? "app_error" : "success";
      const tool = spec[k % 10 < 5 ? 0 : k % 10 < 8 ? 1 : 2]!;
      calls.push({
        tool_name: tool[0],
        outcome,
        app_called: outcome !== "refused",
        customer_id: users[(i + j) % users.length]!,
        created_at: new Date(
          +start + (i === 0 ? +now - +start : 86400000) * (1 - (j + 1) / (count + 1)),
        ).toISOString(),
      });
    }
  }
  return {
    project: { name: "HelpDesk", slug: "helpdesk" },
    versions,
    tools,
    calls,
  };
}
/** Only the tools of the version that is live. Every other one is a draft, or was replaced. */
export function liveTools(data: Snapshot): Tool[] {
  const live = data.versions.find((v) => v.status === "live");
  return live ? data.tools.filter((t) => t.version_id === live.id) : [];
}
export const NO_ANSWER =
  "Gatehouse does not answer. Start it with pnpm start:demo, or pnpm dev:access, and check PostgreSQL.";
export const api = (slug: string, path: string, body?: object) =>
  request("/projects/" + encodeURIComponent(slug) + "/" + path, body);
/** To the local API. With a body it is a POST. */
export async function request(path: string, body?: object) {
  const r = await fetch(
    path,
    body
      ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
      : {},
  );
  if (r.status >= 500) throw Error(NO_ANSWER);
  // Said where it happened, and not by leaving the page: what was typed there would be lost.
  if (r.status === 401) throw Error("You are not signed in any more. Reload this page to sign in again.");
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "Request failed");
  return data;
}
export const load = (slug: string): Promise<Snapshot> => api(slug, "dashboard");
/** One tool for each kind of choice, to look at. */
export const exampleAccess: AccessChoices = {
  version: { id: "3", number: 3 },
  groups: [
    { id: "pro", kind: "plan", name: "Pro", members: ["alice", "maya", "priya"] },
    { id: "admin", kind: "role", name: "Admin", members: ["omar"] },
  ],
  tools: [
    {
      toolName: "close_my_ticket",
      effect: "Close one of the customer’s tickets permanently.",
      risk: { level: "high", why: "It deletes or ends something." },
      choice: "named",
      customers: ["alice", "maya"],
      groups: [],
      denied: [],
    },
    {
      toolName: "create_ticket",
      effect: "Create a support ticket for the signed-in customer.",
      risk: { level: "medium", why: "It adds or changes something." },
      choice: "groups",
      customers: [],
      groups: ["admin", "pro"],
      denied: ["bob"],
    },
    {
      toolName: "list_my_tickets",
      effect: "List tickets belonging to the signed-in customer.",
      risk: { level: "low", why: "It only reads." },
      choice: "everyone",
      customers: [],
      groups: [],
      denied: [],
    },
  ],
};
export function trend(calls: Call[], days: number) {
  return Array.from({ length: days }, (_, i) => {
    const date = new Date();
    date.setDate(date.getDate() - days + i + 1);
    const matches = calls.filter((c) => new Date(c.created_at).toDateString() === date.toDateString());
    return {
      date: date.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
      calls: matches.length,
      success: matches.filter((c) => c.outcome === "success").length,
      refused: matches.filter((c) => c.outcome === "refused").length,
    };
  });
}
