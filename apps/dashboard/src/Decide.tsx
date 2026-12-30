import { Lock } from "lucide-react";
import { useState } from "react";
import type { Proposal } from "./analyses";
import { approval, type DecisionBody, type Identity, type Review, type ReviewedTool } from "./review";

/** Starts empty when the code did not settle the question: a default here would be a guess. */
const answered = (fromCode: string | null, tool: ReviewedTool, value: boolean) =>
  tool.status === "proposed" && fromCode === "unknown" ? "" : value ? "yes" : "no";

/** The developer's side of one proposal: approve it as edited, or reject it. */
export function Decide({
  proposal,
  reviewed: r,
  review,
  slug,
  actor,
  send,
}: {
  proposal: Proposal;
  reviewed: ReviewedTool;
  review: Review;
  slug: string;
  actor: string;
  /** Resolves when it is saved, and rejects with the server's reason. */
  send: (body: DecisionBody) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const start: Identity | null = r.identity ?? review.suggestedIdentity;
  const [kind, setKind] = useState(start?.type === "forwarded_token" ? "forwarded_token" : "signed_token");

  if (review.version?.status !== "draft") {
    return (
      <section className="decide">
        <h3>Your decision</h3>
        <p>
          {r.status === "approved" ? `Approved by ${r.decidedBy}. ` : ""}
          Version {review.version?.number} has been published, so this can no longer be changed. Run a new
          analysis to propose changes.
        </p>
      </section>
    );
  }
  const locked = r.locks.length > 0;
  const question = (name: string, label: string, value: string) => (
    <label>
      {label}
      <select name={name} defaultValue={value} required>
        {value === "" && <option value="">The code did not settle this. Choose.</option>}
        <option value="yes">Yes</option>
        <option value="no">No</option>
      </select>
    </label>
  );
  return (
    <form
      className="decide"
      onSubmit={async (e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
        setBusy(true);
        setError("");
        try {
          // Rejecting skips the browser's own checks, so half-edited fields cannot stop it.
          if (!String(form.get("actor") ?? "").trim()) throw Error("Enter your name for the record.");
          await send(
            button?.value === "reject"
              ? {
                  decision: "reject",
                  decidedBy: String(form.get("actor") ?? "").trim(),
                  reason: String(form.get("reason") ?? "").trim(),
                }
              : approval(form),
          );
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>{locked ? "Your decision" : "Edit and decide"}</h3>
      {!locked && <p>Change anything that is not right, then approve or reject the tool.</p>}
      {r.decidedBy && (
        <p>
          {r.status === "approved" ? "Approved" : "Rejected"} by {r.decidedBy}
          {r.decidedAt && `, ${new Date(r.decidedAt).toLocaleString()}`}.{r.reason && ` Reason: ${r.reason}`}
        </p>
      )}
      {locked ? (
        <div className="entry blocking">
          <b>
            <Lock size={14} /> Approval is locked
          </b>
          {r.locks.map((why) => (
            <p key={why}>{why}</p>
          ))}
          <p>Fix this in the app and analyze again, or reject the tool.</p>
        </div>
      ) : (
        <>
          <label>
            Tool name
            <input name="name" required defaultValue={r.tool.toolName} />
          </label>
          <label>
            Description
            <textarea
              name="description"
              required
              maxLength={300}
              rows={2}
              defaultValue={r.tool.description}
            />
          </label>
          <label>
            What it changes
            <textarea name="effect" required maxLength={300} rows={2} defaultValue={r.tool.effect} />
          </label>
          <label>
            Inputs (JSON Schema)
            <textarea
              name="inputs"
              className="code"
              required
              spellCheck={false}
              rows={8}
              defaultValue={JSON.stringify(r.tool.inputSchema, null, 2)}
            />
          </label>
          <div className="pair">
            {question(
              "confirm",
              "Ask the customer first?",
              answered(proposal.needsConfirmation, r, r.tool.needsConfirmation),
            )}
            {question("repeat", "Safe to do twice?", answered(proposal.safeToRepeat, r, r.tool.safeToRepeat))}
          </div>
          <label>
            How your app learns who the customer is
            <select name="identity" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="signed_token">A pass signed by Gatehouse (recommended)</option>
              <option value="forwarded_token">The customer’s own token, passed on</option>
            </select>
          </label>
          <div className="pair" key={kind}>
            <label>
              Header
              <input
                name="header"
                required
                defaultValue={
                  start?.type === kind && "header" in start
                    ? start.header
                    : kind === "signed_token"
                      ? "X-Platform-Identity"
                      : "Authorization"
                }
              />
            </label>
            {kind === "signed_token" && (
              <label>
                Name of your app in the pass
                <input
                  name="audience"
                  required
                  defaultValue={start?.type === "signed_token" ? start.audience : slug}
                />
              </label>
            )}
          </div>
          {r.addressInputs.length > 0 && (
            <label className="tick">
              <input type="checkbox" name="ownership" required defaultChecked={r.status === "approved"} />
              <span>
                I checked my app: it refuses when {r.addressInputs.join(" or ")} belongs to another customer,
                or it shows the same to everyone. Gatehouse fills in what the assistant asks for and cannot
                check whose it is.
              </span>
            </label>
          )}
        </>
      )}
      <div className="pair">
        <label>
          Your name
          <input
            name="actor"
            required
            maxLength={100}
            placeholder="Recorded with the decision"
            defaultValue={actor}
          />
        </label>
        <label>
          Reason, if you reject it (optional)
          <input name="reason" maxLength={500} />
        </label>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="toolbar">
        {!locked && (
          <button className="primary" value="approve" disabled={busy}>
            {r.status === "approved" ? "Save and keep approved" : "Approve"}
          </button>
        )}
        <button className="secondary" value="reject" formNoValidate disabled={busy}>
          Reject
        </button>
      </div>
      <small>
        Approving does not publish. Nobody can use the tool until the version goes live and you give access.
      </small>
    </form>
  );
}
