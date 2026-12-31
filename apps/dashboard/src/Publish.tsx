import { useMutation } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isRenamed, whatBecame } from "./Changes";
import { ChooseFirst } from "./Identity";
import { McpLink } from "./LiveTools";
import type { PublishBody, Review, ReviewedTool } from "./review";

/** Ticks on the page that are not saved yet, by proposal. Without one, an approved tool is ticked. */
export type Ticks = Record<string, boolean>;

/** A tick alone is enough: nothing forbids the tool, and no question about it is open. */
export const canTick = (review: Review, t: ReviewedTool) =>
  review.version?.status === "draft" &&
  t.locks.length === 0 &&
  (t.status === "approved" || t.open.length === 0);
export const isTicked = (review: Review, ticks: Ticks, t: ReviewedTool) =>
  canTick(review, t) && (ticks[t.proposalId] ?? t.status === "approved");

const RISKS = { low: ["Low", "success"], medium: ["Medium", "warning"], high: ["High", "refused"] } as const;
export function RiskBadge({ risk }: { risk: ReviewedTool["risk"] }) {
  const [name, tone] = RISKS[risk.level];
  return (
    <span className={`badge ${tone}`} title={risk.why}>
      {name}
    </span>
  );
}

/** What is ticked, and the one Publish button. After publishing, the link takes its place. */
export function PublishPanel({
  review,
  ticks,
  link,
  publish,
  goToSettings,
  goToAccess,
}: {
  review: Review;
  ticks: Ticks;
  /** The address for AI assistants. */
  link: string;
  publish: (body: PublishBody) => Promise<void>;
  goToSettings?: () => void;
  goToAccess?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const { version } = review;
  if (!version) return null;
  if (version.status === "live") {
    return (
      <section className="card published" role="status">
        <h3>Version {version.number} is live</h3>
        <p>
          Give this link to an AI assistant. A customer can use a tool only if you gave them access, so a new
          tool works for nobody yet.
        </p>
        <McpLink live address={link} />
        <button className="secondary" onClick={goToAccess}>
          Give access <ArrowRight size={15} />
        </button>
        <small>To change these tools, analyze again.</small>
      </section>
    );
  }
  if (version.status !== "draft") {
    return (
      <small>
        Version {version.number} from this analysis was published, and a newer one took its place. To propose
        changes, analyze again.
      </small>
    );
  }
  const ticked = review.tools.filter((t) => isTicked(review, ticks, t));
  const waiting = review.tools.filter(
    (t) => t.status === "proposed" && t.locks.length === 0 && !canTick(review, t),
  );
  return (
    <section className="card">
      <div className="line">
        <h3>
          {ticked.length === 1 ? "1 tool ticked" : `${ticked.length} tools ticked`} for version{" "}
          {version.number}
        </h3>
        <button
          className="primary"
          disabled={ticked.length === 0 || !review.identityChosen}
          onClick={() => setOpen(true)}
        >
          Publish
        </button>
      </div>
      <p>
        Only ticked tools go live, and you see them once more first. No customer can use any of this yet.
        {waiting.length > 0 &&
          ` ${waiting.length === 1 ? "1 tool has" : `${waiting.length} tools have`} a question for you first: click Answer first.`}
      </p>
      {!review.identityChosen && <ChooseFirst go={goToSettings} />}
      <dialog ref={dialog} className="wide" onClose={() => setOpen(false)}>
        {open && (
          <ConfirmPublish review={review} ticked={ticked} publish={publish} close={() => setOpen(false)} />
        )}
      </dialog>
    </section>
  );
}

const names = (tools: ReviewedTool[]) => tools.map((t) => t.tool.toolName).join(", ");
const COMPARED = {
  new: "New. Nobody has access yet.",
  unchanged: "Not changed. Its customers keep their access.",
  changed:
    "Changed. Its customers lose their access until you give it again. Whoever was denied stays denied.",
};

/** The last look before customers can reach it. */
export function ConfirmPublish({
  review,
  ticked,
  publish,
  close,
}: {
  review: Review;
  ticked: ReviewedTool[];
  publish: (body: PublishBody) => Promise<void>;
  close: () => void;
}) {
  const changed = ticked.filter((t) => t.comparison === "changed");
  const leftOut = review.tools.filter((t) => t.status === "approved" && !ticked.includes(t));
  const stops = (review.live?.tools ?? []).filter((l) => !ticked.some((t) => t.tool.toolName === l.toolName));
  /** Under its own name it is on the page, so it is simply not ticked. */
  const why = ({ toolName, fate }: (typeof stops)[number]) =>
    fate.kind === "proposed" && fate.as === toolName ? "You did not tick it." : whatBecame(fate);
  const send = useMutation({
    mutationFn: async (form: FormData) => {
      const publishedBy = String(form.get("actor") ?? "").trim();
      if (!publishedBy) throw Error("Enter your name for the record.");
      await publish({
        publishedBy,
        ticked: ticked.map(({ proposalId, tool }) => ({ proposalId, tool })),
        comparedWith: review.live?.id ?? null,
        confirmedChanges: changed.map((t) => t.tool.toolName).filter((name) => form.has(`changed:${name}`)),
        takenAway: form.has("takenAway") ? stops.map((t) => t.toolName) : [],
      });
    },
  });
  return (
    <form
      className="decide lastLook"
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate(new FormData(e.currentTarget));
      }}
    >
      <h2>Publish version {review.version?.number}</h2>
      {ticked.map((t) => {
        const inputs = Object.keys((t.tool.inputSchema as { properties?: object } | null)?.properties ?? {});
        return (
          <div className="entry" key={t.proposalId}>
            <div className="badges">
              <b>{t.tool.toolName}</b>
              <RiskBadge risk={t.risk} />
            </div>
            <p>{t.tool.effect}</p>
            <p>
              {t.risk.why}{" "}
              {t.tool.needsConfirmation ? "The customer is asked first." : "The customer is not asked first."}{" "}
              Inputs: {inputs.join(", ") || "none"}.
            </p>
            <p>
              {isRenamed(t) ? `Takes the place of ${t.insteadOf}. ${COMPARED.new}` : COMPARED[t.comparison]}
            </p>
            {t.risk.level === "high" && !t.tool.needsConfirmation && (
              <p className="warning">High risk, and it runs without asking the customer. Is that right?</p>
            )}
          </div>
        );
      })}
      {leftOut.length > 0 && (
        <p className="warning">Approved, but not ticked, so left out: {names(leftOut)}.</p>
      )}
      {stops.length > 0 && (
        <div className="warning">
          <b>Live now, and not in this version. Publishing takes them away from every customer:</b>
          {stops.map((t) => (
            <p key={t.toolName}>
              <code>{t.toolName}</code> {why(t)}
            </p>
          ))}
          {stops.some((t) => t.fate.kind === "not_done") && (
            <p>To keep what is not finished, cancel, and finish the analysis with Retry first.</p>
          )}
        </div>
      )}
      {stops.length > 0 && (
        <label className="tick">
          <input type="checkbox" name="takenAway" required />
          <span>I know that nobody can use {stops.map((t) => t.toolName).join(", ")} after this.</span>
        </label>
      )}
      {changed.map((t) => (
        <label className="tick" key={t.proposalId}>
          <input type="checkbox" name={`changed:${t.tool.toolName}`} required />
          <span>
            {t.tool.toolName} is not the same as in version {review.live?.number}. I know that nobody can use
            it until I give access again.
          </span>
        </label>
      ))}
      <label className="tick">
        <input type="checkbox" required />
        <span>I read these tools. They may go live.</span>
      </label>
      <label>
        Your name
        <input name="actor" required maxLength={100} placeholder="Recorded with the version" />
      </label>
      {send.isError && <p role="alert">{send.error.message}</p>}
      <div className="toolbar">
        <button className="primary" disabled={send.isPending}>
          Publish {ticked.length === 1 ? "1 tool" : `${ticked.length} tools`}
        </button>
        <button type="button" className="secondary" disabled={send.isPending} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
