import { useMutation } from "@tanstack/react-query";
import { RotateCw, ScanSearch, X } from "lucide-react";
import { useRef } from "react";
import { type Analysis, DEMO_LABEL, NO_WORKER, type Setup } from "./analyses";
import { Consent } from "./Consent";
import { api } from "./data";

/** The button and its dialog. The server decides whether an analysis may start. */
export function Analyze({
  slug,
  setup,
  busy,
  started,
  retry,
}: {
  slug: string;
  setup: Setup;
  /** An analysis is already waiting or running. */
  busy: boolean;
  started: () => Promise<unknown>;
  /** Ask only for what this analysis is missing, instead of starting a new one. */
  retry?: { number: number; missing: number };
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const start = useMutation({
    mutationFn: (body: { requestedBy: string; agreedNotice?: string; agreedRepository?: string | null }) =>
      api(slug, retry ? `analyses/${retry.number}/retry` : "analyses", body),
    onSuccess: async () => {
      await started();
      dialog.current?.close();
    },
    // Refused, perhaps because the AI service changed. Show what is true now.
    onError: () => started(),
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
        {retry ? <RotateCw size={16} /> : <ScanSearch size={16} />}
        {retry ? "Retry missing tools" : busy ? "Analyzing…" : "Analyze"}
      </button>
      <dialog ref={dialog}>
        <div className="line">
          <h2>{retry ? "Retry missing tools" : "Analyze this app"}</h2>
          <button aria-label="Close" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            start.mutate({
              requestedBy: String(form.get("actor") ?? "").trim(),
              // The words on the screen, so the server can tell whether they are still the current ones.
              agreedNotice: form.has("agree") ? setup.service?.notice.join("\n") : undefined,
              agreedRepository: setup.source?.repositoryId,
            });
          }}
        >
          {retry && (
            <p>
              Asks again about the {retry.missing} {retry.missing === 1 ? "operation" : "operations"} without
              an answer. The tools you already have, and your decisions about them, stay as they are.
            </p>
          )}
          <p hidden={!!retry}>
            Reads {setup.source?.subpath ? <code>{setup.source.subpath}</code> : "the whole repository"}
            {setup.source?.repository ? (
              <>
                {" "}
                of <b>{setup.source.repository}</b> on GitHub, the newest version of{" "}
                <code>{setup.source.ref}</code>,
              </>
            ) : (
              " as last committed"
            )}{" "}
            and suggests tools. The code is read, never run, and nothing is published.
          </p>
          {setup.worker ? (
            <p>
              Model: {setup.worker.modelId}
              {setup.worker.modelGrade !== "evidence" &&
                `, a free one (${DEMO_LABEL}). It answers about one question a minute, so expect ${retry ? `about ${retry.missing} to ${retry.missing * 3}` : "5 to 10"} minutes`}
              . You can leave this page meanwhile.
            </p>
          ) : (
            setup.agreed && <p className="warning">{NO_WORKER}</p>
          )}
          <Consent setup={setup} />
          <label>
            Your name
            <input name="actor" required maxLength={100} placeholder="Recorded with the analysis" />
          </label>
          {start.isError && <p role="alert">{start.error.message}</p>}
          <button className="primary" disabled={start.isPending || !(setup.service || setup.agreed)}>
            {retry ? "Retry" : "Start analysis"}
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
