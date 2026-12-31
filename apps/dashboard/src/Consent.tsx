import type { Setup } from "./analyses";

/** What is sent to which AI service, and the box to agree to it. The server and the worker both check. */
export function Consent({ setup: { service, agreed, source } }: { setup: Setup }) {
  if (!service && !agreed) {
    return (
      <p className="warning">
        No analysis worker is running. It decides which AI service would read the code, and you have to agree
        to that first. Start one with: pnpm dev:worker
      </p>
    );
  }
  const notice = service && (
    <>
      {service.notice.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {service.link && (
        <a href={service.link} target="_blank" rel="noreferrer">
          What {service.name} does with data
        </a>
      )}
    </>
  );
  if (agreed) {
    return (
      <section className="consent">
        <p>
          <strong>{agreed.by}</strong> agreed on {new Date(agreed.at).toLocaleDateString()} that{" "}
          {source?.repository ? `the code of ${source.repository}` : "code"} may be sent to {agreed.service}.
        </p>
        {notice && (
          <details>
            <summary>What was agreed to</summary>
            {notice}
          </details>
        )}
      </section>
    );
  }
  return (
    // A new notice or repository is a new box: a tick given to something else must not stay.
    <section className="consent" key={`${service?.notice.join()}${source?.repositoryId}`}>
      <h3>Before code is sent to {service?.name}</h3>
      {notice}
      <label>
        <input type="checkbox" name="agree" required />I agree that{" "}
        {source?.repository ? `the code of ${source.repository}` : "this app’s code"} may be sent to{" "}
        {service?.name}
      </label>
      <p className="muted">
        Your name and the time are recorded. If the AI service or the repository changes, you are asked again.
      </p>
    </section>
  );
}
