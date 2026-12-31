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
export type Grant = { customer_id: string; tool_name: string; allowed: boolean };
export type Change = Grant & { changed_by: string; created_at: string; reason: string | null };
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
  access: Grant[];
  changes: Change[];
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
  const access = users.flatMap((customer_id, i) =>
    spec.map(([tool_name], j) => ({ customer_id, tool_name, allowed: j === 0 || i % (j + 2) === 0 })),
  );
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
    access,
    calls,
    changes: access.slice(0, 6).map((a, i) => ({
      ...a,
      created_at: new Date(+now - i * 3600000).toISOString(),
      changed_by: "Sara",
      reason: "Team access review",
    })),
  };
}
/** Only the tools of the version that is live. Every other one is a draft, or was replaced. */
export function liveTools(data: Snapshot): Tool[] {
  const live = data.versions.find((v) => v.status === "live");
  return live ? data.tools.filter((t) => t.version_id === live.id) : [];
}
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
  if (r.status >= 500)
    throw Error("Local API unavailable. Start pnpm dev:access on port 8421 and check PostgreSQL.");
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "Request failed");
  return data;
}
export async function load(slug: string): Promise<Snapshot> {
  const [snapshot, access, changes] = await Promise.all(
    ["dashboard", "access", "access/changes"].map((p) => api(slug, p)),
  );
  return { ...snapshot, ...access, ...changes };
}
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
