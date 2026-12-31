import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Analyze } from "./Analyze";
import { type Analysis, isUnfinished, type Setup, when } from "./analyses";
import { api } from "./data";

export type Loaded = {
  /** The one on the page. */
  chosen: Analysis;
  analyses: Analysis[];
  setup: Setup;
  refetch: () => Promise<unknown>;
};

/** What "Found in code" and "Proposed tools" share: the Analyze button, and which analysis is shown. */
export function WithAnalyses({
  slug,
  empty,
  start = 0,
  children,
}: {
  slug: string;
  /** The analysis to open. 0 is the newest. */
  start?: number;
  /** Said while there is no analysis yet. */
  empty: string;
  children: (loaded: Loaded) => ReactNode;
}) {
  const [number, setNumber] = useState(start); // 0 is the newest, whichever that is
  const query = useQuery<{ analyses: Analysis[] } & Setup>({
    queryKey: ["analyses", slug],
    queryFn: () => api(slug, "analyses"),
    enabled: !!slug,
    retry: false,
    refetchInterval: (q) => (q.state.data?.analyses.some(isUnfinished) ? 2000 : false),
  });
  const analyses = query.data?.analyses ?? [];
  const chosen = analyses.find((a) => a.number === number) ?? analyses[0];
  return (
    <>
      <div className="toolbar">
        {query.data && (
          <Analyze
            slug={slug}
            setup={query.data}
            busy={analyses.some(isUnfinished)}
            started={() => {
              setNumber(0); // the newest one, which is the one just started
              return query.refetch();
            }}
          />
        )}
      </div>
      {chosen && <Picker analyses={analyses} chosen={chosen} choose={setNumber} />}
      {query.isError ? (
        <section className="card">
          <h3>Couldn’t load the analyses</h3>
          <p>{query.error.message}</p>
          <button className="primary" onClick={() => query.refetch()}>
            Retry
          </button>
        </section>
      ) : query.isPending ? (
        <p>Loading analyses…</p>
      ) : chosen ? (
        children({ chosen, analyses, setup: query.data, refetch: query.refetch })
      ) : (
        <section className="card">
          <h3>{query.data.source ? "No analysis yet" : "No code connected yet"}</h3>
          <p>
            {query.data.source
              ? `${empty} Click Analyze to start.`
              : "Gatehouse suggests tools by reading your code, and this project has none connected. Connect a repository under Project settings."}
          </p>
        </section>
      )}
    </>
  );
}

/** Which analysis is on the page. The newest is the one to work on, so an older one says that it is older. */
export function Picker({
  analyses,
  chosen,
  choose,
}: {
  analyses: Analysis[];
  chosen: Analysis;
  /** 0 goes to the newest, and stays with it when another is made. */
  choose: (number: number) => void;
}) {
  const newest = analyses[0];
  if (analyses.length < 2 || !newest) return null;
  const older = chosen.number !== newest.number;
  return (
    <div className="picker">
      <label>
        Showing
        <select
          value={chosen.number}
          onChange={(e) => {
            const picked = Number(e.target.value);
            choose(picked === newest.number ? 0 : picked);
          }}
        >
          {analyses.map((a) => (
            <option key={a.id} value={a.number}>
              {a === newest ? "Newest: analysis" : "Older: analysis"} {a.number}, {when(a.createdAt)}
            </option>
          ))}
        </select>
      </label>
      {older && (
        <p className="warning">
          This is an older analysis.{" "}
          <button className="secondary" onClick={() => choose(0)}>
            Go to the newest
          </button>
        </p>
      )}
    </div>
  );
}
