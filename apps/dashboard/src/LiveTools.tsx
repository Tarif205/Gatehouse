import { ArrowRight, ArrowUpRight, Boxes, Copy } from "lucide-react";
import { useState } from "react";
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
        <p>Tick tools on the Proposed tools page, then click Publish there.</p>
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
export function McpLink({ live, address }: { live: boolean; address: string }) {
  const [said, setSaid] = useState("");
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
      <code>{address}</code>
      <button
        type="button"
        onClick={() =>
          navigator.clipboard.writeText(address).then(
            () => setSaid("Copied"),
            () => setSaid("Select the link to copy it"),
          )
        }
      >
        <Copy size={14} /> <span aria-live="polite">{said || "Copy"}</span>
      </button>
    </div>
  );
}
