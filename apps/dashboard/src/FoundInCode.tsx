import { ArrowRight } from "lucide-react";
import { Progress } from "./Analyze";
import { type Analysis, isUnfinished, nothingBroke, type SavedRun, sourceLine } from "./analyses";
import savedRun from "./saved-run.json";
import { WithAnalyses } from "./WithAnalyses";

const saved = savedRun as SavedRun;

/** Step 1 of 3: the app's operations, as ordinary code read them. No AI, and no tools yet. */
export function FoundInCode({ slug, goToProposed }: { slug: string; goToProposed: () => void }) {
  if (!slug) {
    // The saved run kept a result for every operation, but not this list with its places.
    const found = saved.analysis.proposals.map((p) => ({ method: p.apiMethod, path: p.apiPath }));
    return <FoundView analysis={{ ...saved.analysis, found }} saved goToProposed={goToProposed} />;
  }
  return (
    <WithAnalyses slug={slug} empty="Nothing has read this project’s code yet, so this list is empty.">
      {({ chosen, setup }) => (
        <FoundView
          key={chosen.id}
          analysis={chosen}
          workerMissing={!setup.worker}
          goToProposed={goToProposed}
        />
      )}
    </WithAnalyses>
  );
}

export function FoundView({
  analysis: a,
  saved: isSaved,
  workerMissing,
  goToProposed,
}: {
  analysis: Analysis;
  saved?: boolean;
  workerMissing?: boolean;
  goToProposed: () => void;
}) {
  const found = a.found ?? [];
  const unfinished = isUnfinished(a);
  const places = found.some((f) => f.file || f.describedIn);
  return (
    <>
      <section className="card">
        <div className="line">
          <h3>{found.length > 0 ? `${found.length} operations` : "Operations"}</h3>
          {found.length > 0 && (
            <button className="secondary" onClick={goToProposed}>
              See the proposed tools <ArrowRight size={15} />
            </button>
          )}
        </div>
        <small>{sourceLine(a, isSaved)}</small>
        {unfinished && <Progress analysis={a} workerMissing={workerMissing} />}
        {found.length > 0 ? (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Operation</th>
                  {places && <th>In the code</th>}
                  {places && <th>In openapi.json</th>}
                </tr>
              </thead>
              <tbody>
                {found.map((f) => (
                  <tr key={`${f.method} ${f.path}`}>
                    <td className="code">
                      {f.method} {f.path}
                    </td>
                    {places && <td>{f.file ? <code>{`${f.file}:${f.line}`}</code> : "Not found"}</td>}
                    {places && <td>{f.describedIn ? "Yes" : "No"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          !unfinished && (
            <p>
              {!nothingBroke(a) && <b>{a.found ? "No operation was found. " : "The code was not read. "}</b>}
              {a.failureReason}
            </p>
          )
        )}
      </section>
      {/* For a framework that is not supported, the reason above has said it. */}
      {!!a.notRead?.length && a.status !== "not_supported" && (
        <section className="card">
          <h3>Routes that could not be read</h3>
          <small>
            These may be missing from the list above. An openapi.json file that describes them would help.
          </small>
          {a.notRead.map((n) => (
            <div className="entry" key={`${n.file}:${n.line}`}>
              <code>
                {n.file}:{n.line}
              </code>
              <p>{n.message}</p>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
