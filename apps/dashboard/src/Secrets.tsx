import { useMutation } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import type { PossibleSecret } from "./analyses";

/** Why an analysis was stopped before anything was sent, and the two ways forward. */
export function Secrets({
  secrets,
  send,
}: {
  secrets: PossibleSecret[];
  send?: (body: { ids: number[]; decidedBy: string; reason: string }) => Promise<void>;
}) {
  const [ticked, setTicked] = useState<number[]>([]);
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const text = (name: string) => String(form.get(name) ?? "").trim();
      if (ticked.length === 0) throw Error("Tick the ones that are not secrets first.");
      if (!text("actor") || !text("reason")) throw Error("Enter your name and a reason.");
      await send?.({ ids: ticked, decidedBy: text("actor"), reason: text("reason") });
      setTicked([]);
    },
  });
  const open = secrets.filter((s) => !s.cleared);
  const inPolicy = open.some((s) => s.file === "Your policy text"); // the worker's name for it
  const canClear = open.some((s) => s.canClear);
  return (
    <section className="card secrets">
      <div className="line">
        <h3>
          <ShieldAlert size={18} /> Nothing was sent to the AI
        </h3>
      </div>
      {open.length > 0 ? (
        <p>
          The scan found {open.length === 1 ? "a possible secret" : `${open.length} possible secrets`} in the
          code{inPolicy && " or your policy text"}. Move each one out of the code, commit, then click Analyze
          again. If it is real, also replace it with a new one: Git keeps the old one in its history.
          {inPolicy && " The policy text is on the Project settings page."}
        </p>
      ) : (
        <p>Everything found here is marked as not a secret. Click Analyze to try again.</p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(new FormData(e.currentTarget));
        }}
      >
        <ul>
          {secrets.map((s) => (
            <li key={s.id}>
              <label>
                {canClear && (
                  <input
                    type="checkbox"
                    disabled={s.cleared || !s.canClear}
                    checked={s.cleared || ticked.includes(s.id)}
                    onChange={(e) =>
                      setTicked(e.target.checked ? [...ticked, s.id] : ticked.filter((id) => id !== s.id))
                    }
                  />
                )}
                <code>
                  {s.file}:{s.line}
                </code>
                <span>{s.type}</span>
                {s.cleared && <span className="badge">Marked as not a secret</span>}
              </label>
            </li>
          ))}
        </ul>
        {open.length > 0 && canClear && (
          <details>
            <summary>Some of these are not secrets</summary>
            <p>
              Tick them above. Your name and reason are recorded, and the value is still removed before
              anything is sent.
            </p>
            <div className="pair">
              <label>
                Your name
                <input name="actor" maxLength={100} />
              </label>
              <label>
                Reason
                <input name="reason" maxLength={500} placeholder="For example: a made-up value for tests" />
              </label>
            </div>
            <button className="secondary" disabled={save.isPending}>
              Mark as not a secret
            </button>
          </details>
        )}
        {open.length > 0 && !canClear && (
          <p>
            <small>
              To mark a harmless value as not a secret, set SECRET_SCAN_KEY in .env, restart, and analyze
              again.
            </small>
          </p>
        )}
        {save.isError && <p role="alert">{save.error.message}</p>}
      </form>
    </section>
  );
}
