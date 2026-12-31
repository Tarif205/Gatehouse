import { useMutation } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import type { PossibleSecret } from "./analyses";

export type NotSecretsBody = { ids: number[]; decidedBy: string; reason: string; testFilesOnly?: true };

/** Why an analysis was stopped before anything was sent, and the ways forward. */
export function Secrets({
  secrets,
  send,
}: {
  secrets: PossibleSecret[];
  send?: (body: NotSecretsBody) => Promise<void>;
}) {
  const [ticked, setTicked] = useState<number[]>([]);
  const open = secrets.filter((s) => !s.cleared);
  const inPolicy = open.some((s) => s.file === "Your policy text"); // the worker's name for it
  const markable = open.filter((s) => s.canClear);
  const all = markable.length > 0 && markable.every((s) => ticked.includes(s.id));
  const inTests = markable.filter((s) => s.inTest);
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
      {inTests.length > 0 && (
        <details>
          <summary>
            Mark {inTests.length === 1 ? "the finding" : `all ${inTests.length} findings`} in test files as
            not secrets
          </summary>
          <p>
            Only for files that are tests by their name or folder. Real keys end up in tests too, so look at
            each file first:
          </p>
          <ul>
            {[...new Set(inTests.map((s) => s.file))].map((file) => (
              <li key={file}>
                <code>{file}</code>{" "}
                <small>line {inTests.flatMap((s) => (s.file === file ? [s.line] : [])).join(", ")}</small>
              </li>
            ))}
          </ul>
          <Mark
            label="Mark these as not secrets"
            mark={(who) => send?.({ ids: inTests.map((s) => s.id), testFilesOnly: true, ...who })}
          />
        </details>
      )}
      {markable.length > 1 && (
        <label className="selectAll">
          <input
            type="checkbox"
            checked={all}
            onChange={() => setTicked(all ? [] : markable.map((s) => s.id))}
          />
          Select all
        </label>
      )}
      <ul>
        {secrets.map((s) => (
          <li key={s.id}>
            <label>
              {markable.length > 0 && (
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
              {s.inTest && <span className="badge">Test file</span>}
              {s.cleared && <span className="badge">Marked as not a secret</span>}
            </label>
          </li>
        ))}
      </ul>
      {markable.length > 0 && (
        <details>
          <summary>Some of these are not secrets</summary>
          <p>Tick them above. {ticked.length > 0 && `${ticked.length} ticked.`}</p>
          <Mark
            label="Mark as not a secret"
            mark={async (who) => {
              if (ticked.length === 0) throw Error("Tick the ones that are not secrets first.");
              await send?.({ ids: ticked, ...who });
              setTicked([]);
            }}
          />
        </details>
      )}
      {open.length > 0 && markable.length === 0 && (
        <p>
          <small>
            To mark a harmless value as not a secret, set SECRET_SCAN_KEY in .env, restart, and analyze again.
          </small>
        </p>
      )}
    </section>
  );
}

function Mark({
  label,
  mark,
}: {
  label: string;
  mark: (who: { decidedBy: string; reason: string }) => Promise<void> | undefined;
}) {
  const save = useMutation({
    mutationFn: async (form: FormData) => {
      const text = (name: string) => String(form.get(name) ?? "").trim();
      if (!text("actor") || !text("reason")) throw Error("Enter your name and a reason.");
      await mark({ decidedBy: text("actor"), reason: text("reason") });
    },
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(new FormData(e.currentTarget));
      }}
    >
      <p>Your name and reason are recorded, and the values are still removed before anything is sent.</p>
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
        {label}
      </button>
      {save.isError && <p role="alert">{save.error.message}</p>}
    </form>
  );
}
