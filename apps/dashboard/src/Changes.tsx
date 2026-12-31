import type { Fate, Review, ReviewedTool } from "./review";

/** What is known about a live tool that has no row of its own under that name. */
export function whatBecame(fate: Fate): string {
  switch (fate.kind) {
    case "proposed":
      return `Now called ${fate.as}. For your customers that is a new tool.`;
    case "not_done":
      return "Still in your code. This analysis has not finished it.";
    case "no_tool":
      return `Still in your code, but no tool came of it this time: ${fate.why}.`;
    case "gone":
      return "No longer in your code.";
    case "unsure":
      return `Not found, but it may still be there: ${fate.why}.`;
  }
}

/** Changed tools lose their customers. A renamed one counts as new, so it starts with none. */
export const isRenamed = (t: ReviewedTool) => t.comparison === "new" && t.insteadOf !== null;

function Differences({ tool }: { tool: ReviewedTool }) {
  if (tool.differences.length === 0) return null;
  return (
    <dl className="facts differences">
      {tool.differences.map((d) => (
        <div key={d.what}>
          <dt>{d.what}</dt>
          <dd>
            <del>{d.before || "nothing"}</del> <ins>{d.after || "nothing"}</ins>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Beside the live version: what is new, changed, the same, and what became of the rest. */
export function Changes({ review }: { review: Review }) {
  const { live, version, tools } = review;
  // A published analysis has nothing to compare: it is the live version, or was.
  if (!live || live.tools.length === 0 || (version && version.status !== "draft")) return null;
  const of = (kind: ReviewedTool["comparison"]) => tools.filter((t) => t.comparison === kind);
  const changed = [...of("changed"), ...tools.filter(isRenamed)];
  const fresh = of("new").filter((t) => !isRenamed(t));
  const same = of("unchanged");
  const missing = live.tools.filter(
    (t) => t.fate.kind !== "proposed" && !tools.some((x) => x.tool.toolName === t.toolName),
  );
  const gone = missing.filter((t) => t.fate.kind === "gone");
  const open = missing.filter((t) => t.fate.kind !== "gone");
  const list = (names: string[]) => names.map((n) => <code key={n}>{n}</code>);
  return (
    <section className="card changes">
      <h3>Compared with version {live.number}, which is live now</h3>
      <p>
        Nothing changes for your customers until you publish.
        {live.sameCode &&
          " The code is the same as when that version was analyzed, so what differs here is only how the AI put it, or what you edited."}
      </p>
      {changed.length > 0 && (
        <div className="entry">
          <b>Changed ({changed.length})</b>
          <p>If you publish these, nobody can use them until you give access again.</p>
          {changed.map((t) => (
            <details key={t.proposalId}>
              <summary>
                <code>{t.tool.toolName}</code>{" "}
                {isRenamed(t)
                  ? `was ${t.insteadOf}`
                  : t.differences.map((d) => d.what.toLowerCase()).join(", ")}
              </summary>
              <Differences tool={t} />
            </details>
          ))}
        </div>
      )}
      {fresh.length > 0 && (
        <div className="entry">
          <b>New ({fresh.length})</b>
          <p className="names">{list(fresh.map((t) => t.tool.toolName))}</p>
        </div>
      )}
      {same.length > 0 && (
        <div className="entry">
          <b>Not changed ({same.length})</b>
          <p>Customers keep their access.</p>
          {same.map((t) =>
            t.differences.length > 0 ? (
              <details key={t.proposalId}>
                <summary>
                  <code>{t.tool.toolName}</code> only other words or inputs
                </summary>
                <Differences tool={t} />
              </details>
            ) : (
              <p className="names" key={t.proposalId}>
                <code>{t.tool.toolName}</code>
              </p>
            ),
          )}
        </div>
      )}
      {open.length > 0 && (
        <div className="entry">
          <b>Live, but without a tool in this analysis ({open.length})</b>
          {open.map((t) => (
            <p key={t.toolName}>
              <code>{t.toolName}</code> {whatBecame(t.fate)}
            </p>
          ))}
        </div>
      )}
      {gone.length > 0 && (
        <div className="entry">
          <b>Removed from your code ({gone.length})</b>
          <p>These are still live, and calls to them may fail. Publishing takes them away.</p>
          <p className="names">{list(gone.map((t) => t.toolName))}</p>
        </div>
      )}
    </section>
  );
}
