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
import { Decide } from "./Decide";
import { ChooseFirst } from "./Identity";
import { api } from "./data";
import type { DecisionBody, Review, ReviewedTool } from "./review";
import { Secrets } from "./Secrets";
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

/** Step 2 of 3: what the AI suggested. The saved run is an example for the preview only. */
export function Proposals({
  slug,
  goToVersions,
  goToSettings,
  goToFound,
}: {
  slug: string;
  goToVersions?: () => void;
  goToSettings?: () => void;
  goToFound?: () => void;
}) {
  if (!slug) return <AnalysisView analysis={saved.analysis} savedAt={saved.savedAt} />;
  return (
    <WithAnalyses
      slug={slug}
      empty="Nothing has read this project’s code yet, so there are no proposed tools."
    >
      {(loaded) => (
        <Proposed
          {...loaded}
          slug={slug}
          goToVersions={goToVersions}
          goToSettings={goToSettings}
          goToFound={goToFound}
        />
      )}
    </WithAnalyses>
  );
}

function Proposed({
  slug,
  chosen,
  analyses,
  setup,
  refetch,
  goToVersions,
  goToSettings,
  goToFound,
}: Loaded & { slug: string; goToVersions?: () => void; goToSettings?: () => void; goToFound?: () => void }) {
  const client = useQueryClient();
  const [actor, setActor] = useState("");
  const review = useQuery<Review>({
    queryKey: ["analysis-review", slug, chosen.number, chosen.status], // a retry adds tools
    queryFn: () => api(slug, `analyses/${chosen.number}/review`),
    enabled: chosen.status === "ready_for_review" || chosen.status === "incomplete",
    retry: false,
  });
  const reviewing: Reviewing | undefined = review.data && {
    review: review.data,
    slug,
    actor,
    goToVersions,
    goToSettings,
    send: async (proposalId, body) => {
      await api(slug, `proposals/${encodeURIComponent(proposalId)}/decision`, body);
      setActor(body.decidedBy);
      await Promise.all([
        review.refetch(),
        client.invalidateQueries({ queryKey: ["dashboard", slug] }),
        client.invalidateQueries({ queryKey: ["review", slug] }),
      ]);
    },
  };
  return (
    <>
      <AnalysisView
        key={chosen.id}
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
  actor: string;
  goToVersions?: () => void;
  goToSettings?: () => void;
  send: (proposalId: string, body: DecisionBody) => Promise<void>;
};

/** The form can change this tool: it is not published, and its approval is not locked. */
export const canEdit = (review?: Review, tool?: ReviewedTool) =>
  review?.version?.status === "draft" && tool?.locks.length === 0;
/** A sound draft of an operation with a blocking finding: the app needs a change first. */
const needsFix = (p: Proposal) => p.outcome === "accepted" && p.findings.some((f) => f.level === "blocking");

/** A sound draft of an unsafe operation is not a pass: a green badge over that would mislead. */
function Outcome({ proposal: p, reviewed }: { proposal: Proposal; reviewed?: ReviewedTool }) {
  if (reviewed?.status === "approved") return <span className="badge success">Approved</span>;
  if (reviewed?.status === "rejected") return <span className="badge refused">Rejected by you</span>;
  const fix = needsFix(p);
  const tone = fix || p.outcome === "rejected" ? "refused" : p.outcome === "accepted" ? "success" : "";
  if (p.canRetry) return <span className="badge warning notDone">Not done yet</span>;
  return <span className={`badge ${tone}`}>{fix ? NEEDS_FIX : (OUTCOMES[p.outcome] ?? p.outcome)}</span>;
}
/** An analysis with one of these can have stopped before anything was sent. */
const NO_AI = ["blocked", "failed", "not_supported", "no_routes"];
const DemoBadge = () => <span className="badge warning demoLabel">{DEMO_LABEL}</span>;

/** The one line that says most about a proposal: its worst finding, or why there is no tool. */
const summary = (p: Proposal) =>
  blockingFirst(p.findings)[0]?.message ?? p.problems[0]?.message ?? p.reasonDismissed ?? p.detail ?? "None";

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
  notSecrets?: (body: { ids: number[]; decidedBy: string; reason: string }) => Promise<void>;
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
    return decided(p)?.status === "proposed" ? "Review and edit" : "Change";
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
  const toFix = a.proposals.filter(needsFix).length;
  const waiting = a.proposals.filter((p) => p.canRetry).length;
  const passed = a.proposals.filter((p) => p.outcome === "accepted").length - toFix;
  const stats = [
    { title: "Operations read", value: a.proposals.length, icon: ScanSearch, color: "#39e1c8" },
    { title: "Passed our checks", value: passed, icon: CheckCircle2, color: "#43d9aa" },
    { title: NEEDS_FIX, value: toFix, icon: ShieldOff, color: "#ffab69" },
    {
      title: waiting > 0 ? "Not done yet or no tool" : "No tool",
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
        {retry}
        {a.proposals.length > 0 && (
          <div className="scroll">
            <table className="proposals">
              <thead>
                <tr>
                  {["Tool", "Operation", "Result", "Main finding", ""].map((t) => (
                    <th key={t}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {a.proposals.map((p) => (
                  <tr key={p.id} onClick={() => setOpen(p)}>
                    <td>
                      <button className="code">{p.toolName ?? "No tool"}</button>
                    </td>
                    <td>
                      {p.apiMethod} {p.apiPath}
                    </td>
                    <td>
                      <Outcome proposal={p} reviewed={decided(p)} />
                    </td>
                    <td className="finding" title={summary(p)}>
                      {summary(p)}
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
      {reviewing?.review.version ? (
        <DraftVersion reviewing={reviewing} />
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
                actor={reviewing.actor}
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

/** What has been decided so far, and the way to publishing. */
export function DraftVersion({
  reviewing: { review, goToVersions, goToSettings },
}: {
  reviewing: Reviewing;
}) {
  const count = (status: string) => review.tools.filter((t) => t.status === status).length;
  const approved = count("approved");
  const waiting = count("proposed");
  if (review.version?.status !== "draft") {
    return (
      <small>
        Version {review.version?.number} from this analysis has been published. To propose changes, analyze
        again.
      </small>
    );
  }
  return (
    <section className="card">
      <div className="line">
        <h3>Draft version {review.version.number}</h3>
        <button className="primary" disabled={approved === 0} onClick={goToVersions}>
          Review and publish
        </button>
      </div>
      <p>
        {approved} approved, {count("rejected")} rejected, {waiting} not decided. Only approved tools are
        published. No customer can use any of this yet.
      </p>
      {!review.identityChosen && <ChooseFirst go={goToSettings} />}
    </section>
  );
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
