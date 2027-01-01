import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CheckCircle2, CircleSlash, ScanSearch, ShieldOff, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Analyze, Progress } from "./Analyze";
import {
  type Analysis,
  blockingFirst,
  DEMO_LABEL,
  inputs,
  isDemo,
  isUnfinished,
  nothingBroke,
  type Proposal,
  type SavedRun,
  STATUSES,
  sourceLine,
} from "./analyses";
import { Changes } from "./Changes";
import { Decide } from "./Decide";
import { api } from "./data";
import { canTick, isTicked, PublishPanel, RiskBadge, type Ticks } from "./Publish";
import type { DecisionBody, KeepWordingBody, PublishBody, Review, ReviewedTool } from "./review";
import { type NotSecretsBody, Secrets } from "./Secrets";
import savedRun from "./saved-run.json";
import { type Loaded, WithAnalyses } from "./WithAnalyses";

const saved = savedRun as SavedRun;
const OUTCOMES: Record<string, string> = {
  accepted: "Passed",
  rejected: "Failed our checks",
  dismissed: "Not a customer action",
  undrafted: "No usable answer",
};
const NEEDS_FIX = "Needs a fix";
const answer = (value: string | null) =>
  value === "true" ? "Yes" : value === "false" ? "No" : "Not settled by the code";

/** To the other pages. */
type Links = { goToAccess?: () => void; goToSettings?: () => void; goToFound?: () => void };

/** Step 2 of 3: what the AI suggested. The saved run is an example for the preview only. */
export function Proposals({
  slug,
  start,
  ...links
}: Links & {
  slug: string;
  /** The analysis to open. The newest when it is not given. */
  start?: number;
}) {
  if (!slug) return <AnalysisView analysis={saved.analysis} savedAt={saved.savedAt} />;
  return (
    <WithAnalyses
      slug={slug}
      start={start}
      empty="Nothing has read this project’s code yet, so there are no proposed tools."
    >
      {(loaded) => <Proposed key={loaded.chosen.id} {...loaded} {...links} slug={slug} />}
    </WithAnalyses>
  );
}

/** Kept while the website is open, so going to the settings and back does not lose them. */
const keptTicks = new Map<string, Ticks>();

function Proposed({
  slug,
  chosen,
  analyses,
  setup,
  refetch,
  goToFound,
  ...links
}: Loaded & Links & { slug: string }) {
  const client = useQueryClient();
  const [ticks, setTicks] = useState<Ticks>(keptTicks.get(chosen.id) ?? {});
  const keep = (next: Ticks) => {
    keptTicks.set(chosen.id, next);
    setTicks(next);
  };
  const review = useQuery<Review>({
    queryKey: ["analysis-review", slug, chosen.number, chosen.status], // a retry adds tools
    queryFn: () => api(slug, `analyses/${chosen.number}/review`),
    enabled: chosen.status === "ready_for_review" || chosen.status === "incomplete",
    retry: false,
  });
  const reload = () =>
    Promise.all([
      review.refetch(),
      client.invalidateQueries({ queryKey: ["dashboard", slug] }),
      client.invalidateQueries({ queryKey: ["review", slug] }),
    ]);
  const reviewing: Reviewing | undefined = review.data && {
    ...links,
    review: review.data,
    slug,
    ticks,
    tick: (proposalId, on) => keep({ ...ticks, [proposalId]: on }),
    publish: async (body) => {
      try {
        await api(slug, `analyses/${chosen.number}/publish`, body);
        keep({});
      } finally {
        await reload(); // also when it was refused: the page may be the thing that is out of date
      }
    },
    keepWording: async (proposalId, body) => {
      try {
        await api(slug, `proposals/${encodeURIComponent(proposalId)}/keep-wording`, body);
      } finally {
        await reload();
      }
    },
    send: async (proposalId, body) => {
      await api(slug, `proposals/${encodeURIComponent(proposalId)}/decision`, body);
      // The decision is what counts from here: approved is ticked, rejected is not.
      const { [proposalId]: _, ...others } = ticks;
      keep(others);
      await reload();
    },
  };
  return (
    <>
      <AnalysisView
        analysis={chosen}
        reviewing={reviewing}
        workerMissing={!setup.worker}
        goToFound={goToFound}
        retry={
          chosen.status === "incomplete" && (
            <Analyze
              slug={slug}
              setup={setup}
              busy={analyses.some(isUnfinished)}
              started={refetch}
              retry={{
                number: chosen.number,
                missing: chosen.proposals.filter((p) => p.canRetry).length,
              }}
            />
          )
        }
        notSecrets={async (body) => {
          await api(slug, `analyses/${chosen.number}/not-secrets`, body);
          await refetch();
        }}
      />
      {review.isError && <p role="alert">Couldn’t load the decisions: {review.error.message}</p>}
    </>
  );
}

export type Reviewing = {
  review: Review;
  slug: string;
  goToAccess?: () => void;
  goToSettings?: () => void;
  ticks: Ticks;
  tick: (proposalId: string, on: boolean) => void;
  publish: (body: PublishBody) => Promise<void>;
  send: (proposalId: string, body: DecisionBody) => Promise<void>;
  keepWording?: (proposalId: string, body: KeepWordingBody) => Promise<void>;
};

/** The form can change this tool: it is not published, and its approval is not locked. */
export const canEdit = (review?: Review, tool?: ReviewedTool) =>
  review?.version?.status === "draft" && tool?.locks.length === 0;
/** A sound draft of an operation with a blocking finding: the app needs a change first. */
const needsFix = (p: Proposal) => p.outcome === "accepted" && p.findings.some((f) => f.level === "blocking");
const UNSUITABLE = "Not suitable as a tool";

/** A sound draft of an unsafe operation is not a pass: a green badge over that would mislead. */
function Outcome({ proposal: p, reviewed }: { proposal: Proposal; reviewed?: ReviewedTool }) {
  if (reviewed?.status === "approved") return <span className="badge success">Approved</span>;
  if (reviewed?.status === "rejected") return <span className="badge refused">Rejected by you</span>;
  if (reviewed?.notSuitable) return <span className="badge refused">{UNSUITABLE}</span>;
  const fix = needsFix(p);
  if (!fix && reviewed?.locks.length) return <span className="badge warning">Analyze again</span>;
  const tone = fix || p.outcome === "rejected" ? "refused" : p.outcome === "accepted" ? "success" : "";
  if (p.canRetry) return <span className="badge warning notDone">Not done yet</span>;
  return <span className={`badge ${tone}`}>{fix ? NEEDS_FIX : (OUTCOMES[p.outcome] ?? p.outcome)}</span>;
}
/** An analysis with one of these can have stopped before anything was sent. */
const NO_AI = ["blocked", "failed", "not_supported", "no_routes"];
const DemoBadge = () => <span className="badge warning demoLabel">{DEMO_LABEL}</span>;

/** The one line that says most about a proposal: its worst finding, or why there is no tool. */
const summary = (p: Proposal, reviewed?: ReviewedTool) =>
  reviewed?.locks[0]?.replace(/^(not suitable as a tool|fix this first): /, "") ??
  blockingFirst(p.findings)[0]?.message ??
  p.problems[0]?.message ??
  p.reasonDismissed ??
  p.detail ??
  "None";

/** One analysis. Shared by the saved run and live ones, so neither can lose its label. */
export function AnalysisView({
  analysis: a,
  savedAt,
  reviewing,
  workerMissing,
  notSecrets,
  retry,
  goToFound,
}: {
  analysis: Analysis;
  savedAt?: string;
  /** Nobody is there to run it. Only matters while it is unfinished. */
  workerMissing?: boolean;
  /** Says that what stopped this analysis is not a secret. Absent for the saved run. */
  notSecrets?: (body: NotSecretsBody) => Promise<void>;
  /** The button that asks for what is missing. Only for an incomplete analysis. */
  retry?: ReactNode;
  /** To the page that lists what could not be read. */
  goToFound?: () => void;
  /** Absent for the saved run, which nobody can approve. */
  reviewing?: Reviewing;
}) {
  const decided = (p: Proposal) => reviewing?.review.tools.find((t) => t.proposalId === p.id);
  const editable = (p: Proposal) => canEdit(reviewing?.review, decided(p));
  const action = (p: Proposal) => {
    if (reviewing?.review.version?.status !== "draft" || !decided(p)) return "View";
    if (!editable(p)) return "Review"; // it can only be rejected
    if (decided(p)?.status !== "proposed") return "Change";
    return decided(p)?.open.length ? "Answer first" : "Review and edit";
  };
  const [open, setOpen] = useState<Proposal>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const demo = isDemo(a);
  const unfinished = isUnfinished(a);
  /** Not when it stopped before the AI. With tools to show it always was, also when no name was kept. */
  const usedAi = !!a.modelId || a.proposals.length > 0 || !(unfinished || NO_AI.includes(a.status));
  const toFix = a.proposals.filter((p) => needsFix(p) && !decided(p)?.notSuitable).length;
  const waiting = a.proposals.filter((p) => p.canRetry).length;
  const passed = a.proposals.filter(
    (p) => p.outcome === "accepted" && !needsFix(p) && !decided(p)?.locks.length,
  ).length;
  /** A tool was drafted, and it can never be one, or not before another analysis. */
  const unusable = a.proposals.some((p) => decided(p)?.locks.length && !needsFix(p));
  const stats = [
    { title: "Operations read", value: a.proposals.length, icon: ScanSearch, color: "#39e1c8" },
    { title: "Passed our checks", value: passed, icon: CheckCircle2, color: "#43d9aa" },
    { title: NEEDS_FIX, value: toFix, icon: ShieldOff, color: "#ffab69" },
    {
      title: waiting > 0 ? "Not done yet or no tool" : unusable ? "No usable tool" : "No tool",
      value: a.proposals.length - passed - toFix,
      icon: CircleSlash,
      color: "#a89af8",
    },
  ];
  return (
    <>
      {demo && usedAi && (
        <div className="demoStrip" role="note">
          <DemoBadge />
          <small>
            {a.modelId ? `Drafted by ${a.modelId}, a free model.` : "The model behind this was not recorded."}{" "}
            It says nothing about how well the finished product drafts tools.
          </small>
        </div>
      )}
      {a.proposals.length > 0 && (
        <div className="stats">
          {stats.map(({ title, value, icon: Icon, color }) => (
            <div className="card stat" key={title}>
              <label>
                <Icon size={17} color={color} />
                {title}
              </label>
              <strong>{value}</strong>
            </div>
          ))}
        </div>
      )}
      {a.status === "blocked" && <Secrets secrets={a.secrets ?? []} send={notSecrets} />}
      <section className="card">
        <div className="line">
          <h3>Result</h3>
          <span className="badge">{STATUSES[a.status] ?? a.status}</span>
        </div>
        <small>{sourceLine(a, !!savedAt)}</small>
        {(unfinished || a.status === "failed") && <Progress analysis={a} workerMissing={workerMissing} />}
        {a.failureReason && <p className={nothingBroke(a) ? "" : "warning"}>{a.failureReason}</p>}
        {!!a.notRead?.length && a.status !== "not_supported" && (
          <p>
            {a.notRead.length === 1 ? "1 route" : `${a.notRead.length} routes`} could not be read, so tools
            may be missing.{" "}
            <button className="text" onClick={goToFound}>
              See Found in code
            </button>
          </p>
        )}
        {retry && <div>{retry}</div>}
        {a.proposals.length > 0 && (
          <div className="scroll">
            <table className="proposals">
              <thead>
                <tr>
                  {(reviewing
                    ? ["Publish", "Tool", "Risk", "Asks first", "Result", "Main finding", ""]
                    : ["Tool", "Result", "Main finding", ""]
                  ).map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {a.proposals.map((p) => (
                  <tr key={p.id} onClick={() => setOpen(p)}>
                    {reviewing && <Tick reviewing={reviewing} tool={decided(p)} />}
                    <td className="what">
                      <button className="code">{decided(p)?.tool.toolName ?? p.toolName ?? "No tool"}</button>
                      <small>{decided(p)?.tool.effect ?? p.effect}</small>
                      <small>
                        {p.apiMethod} {p.apiPath}
                      </small>
                    </td>
                    {reviewing && (
                      <>
                        <td>{decided(p) && <RiskBadge risk={decided(p)!.risk} />}</td>
                        <td>{decided(p) && asksFirst(p, decided(p)!)}</td>
                      </>
                    )}
                    <td>
                      <Outcome proposal={p} reviewed={decided(p)} />
                    </td>
                    <td className="finding" title={summary(p, decided(p))}>
                      <span>{summary(p, decided(p))}</span>
                    </td>
                    <td>
                      <button className="open">
                        {action(p)} <ArrowUpRight size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {reviewing && <Changes review={reviewing.review} keep={reviewing.keepWording} />}
      {reviewing?.review.version ? (
        <PublishPanel {...reviewing} link={`http://localhost:8420/${reviewing.slug}`} />
      ) : (
        a.proposals.length > 0 && (
          <small>
            {savedAt
              ? "This is an example to look at. It cannot be edited or approved. Open one of your projects to work on its tools."
              : "These are suggestions. Nothing here is published, and no customer can use any of it."}
          </small>
        )
      )}
      <dialog ref={dialog} className="wide" onClose={() => setOpen(undefined)}>
        {open && (
          <Details
            proposal={open}
            demo={demo}
            close={() => setOpen(undefined)}
            reviewed={decided(open)}
            editable={editable(open)}
          >
            {reviewing && decided(open) && (
              <Decide
                proposal={open}
                reviewed={decided(open)!}
                review={reviewing.review}
                send={async (body) => {
                  await reviewing.send(open.id, body);
                  setOpen(undefined);
                }}
              />
            )}
          </Details>
        )}
      </dialog>
    </>
  );
}

/** Not settled by the code, and nobody answered yet, is neither a yes nor a no. */
const asksFirst = (p: Proposal, t: ReviewedTool) =>
  t.status === "proposed" && p.needsConfirmation === "unknown"
    ? "You decide"
    : t.tool.needsConfirmation
      ? "Yes"
      : "No";

/** The box that puts a tool in the version. It cannot be ticked while something is in the way. */
function Tick({
  reviewing: { review, ticks, tick },
  tool: t,
}: {
  reviewing: Reviewing;
  tool?: ReviewedTool;
}) {
  if (!t || review.version?.status !== "draft") return <td />;
  const allowed = canTick(review, t);
  return (
    <td className="tickCell" onClick={(e) => allowed && e.stopPropagation()}>
      <input
        type="checkbox"
        aria-label={`Publish ${t.tool.toolName}`}
        title={allowed ? undefined : (t.locks[0] ?? `Open it first: ${t.open[0]}`)}
        disabled={!allowed}
        checked={isTicked(review, ticks, t)}
        onChange={(e) => tick(t.proposalId, e.target.checked)}
      />
    </td>
  );
}

/** In words: where the app's code looks for inputs that do not go to the usual place. */
function whereSent(all: ReviewedTool["sentElsewhere"]): string {
  const say = (place: "query" | "body", words: string) => {
    const names = all.filter((i) => i.place === place).map((i) => i.name);
    return names.length > 0 ? `${names.join(" and ")} ${words}` : "";
  };
  const found = [say("query", "in the address"), say("body", "in the request’s body")].filter(Boolean);
  return `${found.join(", ")}. Gatehouse sends ${all.length > 1 ? "them" : "it"} there.`;
}

export function Details({
  proposal: p,
  demo,
  close,
  reviewed,
  editable,
  children,
}: {
  proposal: Proposal;
  demo: boolean;
  close?: () => void;
  reviewed?: ReviewedTool;
  /** The form below holds the description and the answers, so they are not also written out here. */
  editable?: boolean;
  children?: ReactNode;
}) {
  const fields = inputs(p.inputSchema);
  return (
    <div className="details">
      <div className="line">
        <h2>{p.toolName ?? "No tool suggested"}</h2>
        <button aria-label="Close" onClick={close}>
          <X size={20} />
        </button>
      </div>
      <div className="badges">
        <code>
          {p.apiMethod} {p.apiPath}
        </code>
        <Outcome proposal={p} reviewed={reviewed} />
        {demo && <DemoBadge />}
      </div>
      {!editable && p.description && <p>{p.description}</p>}
      {p.reasonDismissed && (
        <div className="entry">
          <b>Why it is not a customer action</b>
          <p>{p.reasonDismissed}</p>
        </div>
      )}
      {p.detail && p.detail !== p.reasonDismissed && (
        <div className="entry">
          <b>What went wrong</b>
          <p>{p.detail}</p>
        </div>
      )}
      {blockingFirst(p.findings).map((f, i) => (
        <div key={i} className="entry">
          <b className={f.level === "blocking" ? "blocking" : ""}>
            {f.level === "blocking" ? "Fix this in your app before approval" : "Worth checking"}
          </b>
          <p>{f.message}</p>
          <code>
            {f.file}:{f.line}
          </code>
        </div>
      ))}
      {p.problems.length > 0 && (
        <div className="entry">
          <b>Problems our checks found</b>
          {p.problems.map((x, i) => (
            <p key={i}>{x.message}</p>
          ))}
        </div>
      )}
      {p.toolName && (
        <dl className="facts">
          {!editable && (
            <>
              <dt>Effect</dt>
              <dd>{p.effect || "Not stated"}</dd>
              <dt>Ask the customer first</dt>
              <dd>{answer(p.needsConfirmation)}</dd>
              <dt>Safe to repeat</dt>
              <dd>{answer(p.safeToRepeat)}</dd>
            </>
          )}
          <dt>{editable ? "Inputs the AI suggested" : "Inputs"}</dt>
          <dd>
            {fields.unusable.length > 0
              ? `The draft names ${fields.unusable.join(", ")}, but not in a form that can be used. Fix this before approval.`
              : fields.usable.length === 0
                ? "None"
                : fields.usable
                    .map((f) => `${f.name} (${f.type}${f.required ? ", required" : ""})`)
                    .join(", ")}
          </dd>
          {reviewed && reviewed.sentElsewhere.length > 0 && (
            <>
              <dt>Where your app looks</dt>
              <dd>{whereSent(reviewed.sentElsewhere)}</dd>
            </>
          )}
        </dl>
      )}
      {p.evidence.length > 0 && (
        <details>
          <summary>Where the code shows this ({p.evidence.length})</summary>
          {p.evidence.map((e, i) => (
            <p key={i}>
              <code>
                {e.file}:{e.line}
              </code>{" "}
              {e.supports}
            </p>
          ))}
        </details>
      )}
      <small>
        {p.attempts} {p.attempts === 1 ? "attempt" : "attempts"}
        {p.askedAgain && ". The first answer did not fit the form, so it was asked once more."}
      </small>
      {children}
    </div>
  );
}
