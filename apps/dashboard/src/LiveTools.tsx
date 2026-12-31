import { ArrowRight, ArrowUpRight, Boxes, Copy } from "lucide-react";
import { DEMO_LABEL } from "./analyses";
import type { Tool } from "./data";

/** Step 3 of 3: only what is published. A draft or a suggestion never comes here. */
export function LiveTools({
  tools,
  search,
  open,
  goToProposed,
}: {
  /** From `liveTools`. */
  tools: Tool[];
  search: string;
  open: (t: Tool) => void;
  goToProposed: () => void;
}) {
  if (tools.length === 0) {
    return (
      <section className="card">
        <h3>No tool is live yet</h3>
        <p>Approve tools on the Proposed tools page, then publish them on the Versions page.</p>
        <button className="secondary" onClick={goToProposed}>
          Go to Proposed tools <ArrowRight size={15} />
        </button>
      </section>
    );
  }
  const shown = tools.filter((t) =>
    `${t.tool_name} ${t.api_path}`.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <>
      <div className="toolgrid">
        {shown.map((t) => (
          <button key={t.tool_name} className="card tool" onClick={() => open(t)}>
            <div className="line">
              <span className="square">
                <Boxes />
              </span>
              <ArrowUpRight size={18} />
            </div>
            <h3>{t.tool_name}</h3>
            <p>{t.description}</p>
            {t.drafted_by_ai && t.model_grade !== "evidence" && (
              <span className="badge warning demoLabel">{DEMO_LABEL}</span>
            )}
            <code>
              {t.api_method} {t.api_path}
            </code>
          </button>
        ))}
      </div>
      {shown.length === 0 && <p>No live tool matches.</p>}
    </>
  );
}

/** The address for AI assistants. Before anything is published there is nothing behind it. */
export function McpLink({
  live,
  address,
  copy,
}: {
  live: boolean;
  address: string;
  copy: (address: string) => void;
}) {
  if (!live) {
    return (
      <div className="endpoint">
        <span>Your MCP link appears here once you publish a version.</span>
      </div>
    );
  }
  return (
    <div className="endpoint">
      <span>MCP link</span>
      <button onClick={() => copy(address)}>
        {address}
        <Copy size={14} />
      </button>
    </div>
  );
}
