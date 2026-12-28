import { useMutation } from "@tanstack/react-query";
import { ScanSearch, X } from "lucide-react";
import { useRef } from "react";
import { type Analysis, DEMO_LABEL, type Setup } from "./analyses";
import { api } from "./data";

export const NO_WORKER =
  "No analysis worker is running, so this would only wait. Start one with: pnpm dev:worker";

/** The button and its dialog. The server decides whether an analysis may start. */
export function Analyze({
  slug,
  setup,
  busy,
  started,
}: {
  slug: string;
  setup: Setup;
  /** An analysis is already waiting or running. */
  busy: boolean;
  started: () => Promise<unknown>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const start = useMutation({
    mutationFn: (requestedBy: string) => api(slug, "analyses", { requestedBy }),
    onSuccess: async () => {
      await started();
      dialog.current?.close();
    },
  });
  return (
    <>
      <button
        className="primary"
        disabled={busy || !setup.source}
        title={setup.source ? undefined : "This project has no code connected"}
        onClick={() => {
          start.reset();
          dialog.current?.showModal();
        }}
      >
        <ScanSearch size={16} />
        {busy ? "Analyzing…" : "Analyze"}
      </button>
      <dialog ref={dialog}>
        <div className="line">
          <h2>Analyze this app</h2>
          <button aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            start.mutate(String(new FormData(e.currentTarget).get("actor") ?? "").trim());
          }}
        >
          <p>
            Reads {setup.source?.subpath ? <code>{setup.source.subpath}</code> : "the whole repository"} as
            last committed and suggests tools. The code is read, never run, and nothing is published.
          </p>
          {setup.worker ? (
            <p>
              Model: {setup.worker.modelId}
              {setup.worker.modelGrade !== "evidence" &&
                `, a free one (${DEMO_LABEL}). It answers about one question a minute, so expect 5 to 10 minutes`}
              . You can leave this page meanwhile.
            </p>
          ) : (
            <p className="warning">{NO_WORKER}</p>
          )}
          <label>
            Your name
            <input name="actor" required maxLength={100} placeholder="Recorded with the analysis" />
          </label>
          {start.isError && <p role="alert">{start.error.message}</p>}
          <button className="primary" disabled={start.isPending}>
            Start analysis
          </button>
        </form>
      </dialog>
    </>
  );
}

const STEPS: Record<string, string> = {
  "fetching code": "Getting the code",
  "reading code": "Reading the code",
  "work list ready": "Listing the operations",
  "writing proposals": "Saving the suggestions",
};

/** Where an analysis is now: waiting, running with a count, or finished either way. */
export function Progress({ analysis: a, workerMissing }: { analysis: Analysis; workerMissing?: boolean }) {
  const ended = a.status === "failed" ? "Failed" : "Ready for review";
  const at = a.status === "submitted" ? 0 : a.status === "running" ? 1 : 2;
  const of = a.progress?.of ?? 0;
  const done = a.progress?.done ?? 0;
  const now =
    a.status === "submitted"
      ? "Waiting for the worker to pick it up."
      : a.progress?.step === "drafting"
        ? `The AI is looking at ${a.progress.candidate}. ${done} of ${of} operations done.`
        : `${STEPS[a.progress?.step ?? ""] ?? "Starting"}…`;
  return (
    <div className="run" role="status">
      <ol>
        {["Submitted", "Running", ended].map((name, i) => (
          <li
            key={name}
            className={i < at ? "done" : i === at ? (a.status === "failed" ? "bad" : "now") : ""}
          >
            {name}
          </li>
        ))}
      </ol>
      {at < 2 && (
        <>
          <progress aria-label="Operations done" max={of || 1} value={done} />
          <p>{now}</p>
          {workerMissing && (
            <p className="warning">
              {a.status === "submitted"
                ? "No analysis worker is running, so nothing will happen yet. Start one with: pnpm dev:worker"
                : "The worker has gone quiet. If it was stopped, start it again with pnpm dev:worker; this analysis is then marked as failed."}
            </p>
          )}
        </>
      )}
    </div>
  );
}
