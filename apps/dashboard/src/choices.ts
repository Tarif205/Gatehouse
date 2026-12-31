/** The shapes GET /projects/:slug/access/choices returns. The request handler owns them (access-choices.ts). */
export type Choice = "nobody" | "named" | "groups" | "everyone";
export type AccessState = {
  choice: Choice;
  /** Only with "named". */
  customers: string[];
  /** Only with "groups", by id. */
  groups: string[];
  /** Never allowed, whatever the choice. */
  denied: string[];
};
export type ToolAccess = AccessState & {
  toolName: string;
  effect: string;
  risk: { level: "low" | "medium" | "high"; why: string };
};
export type Kind = "group" | "plan" | "role";
export type Group = { id: string; kind: Kind; name: string; members: string[] };
export type AccessChoices = {
  version: { id: string; number: number } | null;
  tools: ToolAccess[];
  groups: Group[];
};
/** One change. `before` is null when there was nothing. */
export type HistoryEntry = {
  what: "choice" | "customer" | "group";
  at: string;
  by: string;
  reason: string | null;
  tool_name: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};

export const CHOICES: { value: Choice; name: string; means: string }[] = [
  { value: "nobody", name: "Nobody yet", means: "No customer can use this tool." },
  { value: "named", name: "Only these named customers", means: "Only the customers you list can use it." },
  {
    value: "groups",
    name: "Only these groups, plans or roles",
    means: "Customers in the ones you pick can use it.",
  },
  {
    value: "everyone",
    name: "All signed-in customers",
    means: "Anyone with a valid pass for your app can use it.",
  },
];

export const KINDS: Record<Kind, string> = { group: "Group", plan: "Plan", role: "Role" };
export const label = (g: Pick<Group, "kind" | "name">) => `${KINDS[g.kind]}: ${g.name}`;

/** Who may use it, in a few words. The denied ones are said apart, because they always win. */
export function whoMay(s: AccessState, groups: Group[]): string {
  if (s.choice === "everyone") return "All signed-in customers";
  if (s.choice === "named") return s.customers.join(", ");
  if (s.choice === "groups") {
    return s.groups
      .map((id) => {
        const g = groups.find((x) => x.id === id);
        return g ? label(g) : "a deleted group";
      })
      .join(", ");
  }
  return "Nobody yet";
}

/** The same in one line, with the denied ones. */
export const inFull = (s: AccessState, groups: Group[]) =>
  whoMay(s, groups) + (s.denied.length > 0 ? `. Denied: ${s.denied.join(", ")}` : "");

/** One ID on each line, or with commas between them. */
export const ids = (text: string) => [
  ...new Set(
    text
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

/** The form as the request. What does not go with the choice is left out, so it cannot take effect unseen. */
export const state = (choice: Choice, customers: string, groups: string[], denied: string): AccessState => ({
  choice,
  customers: choice === "named" ? ids(customers) : [],
  groups: choice === "groups" ? groups : [],
  denied: ids(denied),
});

/** A history entry as a sentence. */
export function sentence(e: HistoryEntry): string {
  const list = (v: unknown) => (Array.isArray(v) && v.length > 0 ? v.join(", ") : "nobody");
  const who = (s: Record<string, unknown> | null) => {
    if (!s) return "nobody";
    const main =
      s.choice === "everyone"
        ? "all signed-in customers"
        : s.choice === "named"
          ? list(s.customers)
          : s.choice === "groups"
            ? list(s.groups)
            : "nobody";
    return Array.isArray(s.denied) && s.denied.length > 0 ? `${main} (denied: ${list(s.denied)})` : main;
  };
  if (e.what === "choice") return `${e.tool_name}: from ${who(e.before)} to ${who(e.after)}`;
  if (e.what === "customer") {
    return `${e.tool_name}: ${e.after?.customer} ${e.after?.allowed ? "allowed" : "denied"}`;
  }
  if (!e.before) return `${e.after?.name} made, with ${list(e.after?.members)}`;
  if (!e.after) return `${e.before.name} deleted. It had ${list(e.before.members)}`;
  const renamed = e.before.name === e.after.name ? "" : `, now called ${e.after.name}`;
  return `${e.before.name}${renamed}: from ${list(e.before.members)} to ${list(e.after.members)}`;
}
