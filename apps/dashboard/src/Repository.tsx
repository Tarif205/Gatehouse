import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./data";

/** The shape of GET /projects/:slug/github. The request handler owns it (github-source.ts). */
export type RepositoryChoice = { id: string; fullName: string; defaultBranch: string; private: boolean };
export type GithubState =
  | { state: "none" }
  | { state: "not-yours" }
  | { state: "problem"; problem: string }
  | { state: "ready"; name: string; accessUrl: string; repositories: RepositoryChoice[] };
export type CodeSource = {
  ref: string;
  subpath: string | null;
  repository: string | null;
  repositoryId: string | null;
};

/** Which code this project is about, and the way to connect a repository on GitHub. */
export function Repository({ slug, source }: { slug: string; source: CodeSource | null }) {
  const [changing, setChanging] = useState(false);
  const client = useQueryClient();
  const onGithub = !!source?.repository;
  const github = useQuery<GithubState>({
    queryKey: ["github", slug],
    queryFn: () => api(slug, "github"),
    enabled: !source || (onGithub && changing),
    retry: false,
  });
  const done = async () => {
    await Promise.all(
      [
        ["settings", slug],
        ["analyses", slug],
      ].map((queryKey) => client.invalidateQueries({ queryKey })),
    );
    setChanging(false);
  };
  return (
    <section className="card">
      <h3>Your code</h3>
      {source && !onGithub && (
        <p>
          Read from this computer: {source.subpath ? <code>{source.subpath}</code> : "the whole repository"},
          as last committed. To use a repository on GitHub, create a new project.
        </p>
      )}
      {onGithub && (
        <>
          <p>
            Connected to <b>{source.repository}</b> on GitHub, branch <code>{source.ref}</code>
            {source.subpath ? (
              <>
                , folder <code>{source.subpath}</code>
              </>
            ) : (
              ", the whole repository"
            )}
            . Gatehouse can only read it. Click Analyze on the Proposed tools page to get suggested tools.
          </p>
          {!changing && (
            <button type="button" className="secondary" onClick={() => setChanging(true)}>
              Change or disconnect
            </button>
          )}
        </>
      )}
      {(!source || (onGithub && changing)) &&
        (github.isPending ? (
          <p>Asking GitHub…</p>
        ) : github.isError ? (
          <p role="alert">{github.error.message}</p>
        ) : (
          <GithubForm
            // Another list of repositories must not keep a choice from the old one.
            key={github.data.state}
            github={github.data}
            source={source}
            again={() => github.refetch()}
            connect={async (body) => {
              await api(slug, "github/connect", body);
              await done();
            }}
            disconnect={async () => {
              await api(slug, "github/disconnect", {});
              await done();
            }}
          />
        ))}
    </section>
  );
}

export function GithubForm({
  github,
  source,
  again,
  connect,
  disconnect,
}: {
  github: GithubState;
  source: CodeSource | null;
  again: () => unknown;
  connect: (body: Record<string, string>) => Promise<unknown>;
  disconnect: () => Promise<unknown>;
}) {
  const [chosen, setChosen] = useState(
    github.state === "ready" && github.repositories.some((r) => r.id === source?.repositoryId)
      ? (source?.repositoryId ?? "")
      : "",
  );
  const [branch, setBranch] = useState(source?.ref ?? "");
  const send = useMutation({
    mutationFn: ({ form, leave }: { form: FormData; leave: boolean }) => {
      const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v).trim()]));
      return leave ? disconnect() : connect(values);
    },
  });
  if (github.state === "not-yours") {
    return (
      <>
        <p>
          GitHub is connected for another developer here. You cannot see or use their repositories, and you
          cannot connect your own yet.
        </p>
        {source && (
          <button
            type="button"
            className="secondary"
            onClick={() => send.mutate({ form: new FormData(), leave: true })}
          >
            Disconnect
          </button>
        )}
        {send.isError && <p role="alert">{send.error.message}</p>}
      </>
    );
  }
  if (github.state === "none") {
    return (
      <>
        <p>
          Gatehouse reads your code through a GitHub App that you own. It is free, can only read, and sees
          only the repositories you choose. You set it up once:
        </p>
        <ol className="setup">
          <li>
            Open{" "}
            <a href="https://github.com/settings/apps/new" target="_blank" rel="noreferrer">
              New GitHub App
            </a>
            . Enter any name and homepage address, and untick “Active” under Webhook.
          </li>
          <li>
            Under Repository permissions, set <b>Contents</b> to <b>Read-only</b>. Change nothing else, and
            click Create GitHub App.
          </li>
          <li>
            On the next page, note the App ID, and click “Generate a private key”. A file is downloaded.
          </li>
          <li>
            In the Gatehouse folder, run <code>pnpm github:key APP_ID "PATH_TO_THE_FILE"</code> and do what it
            says.
          </li>
        </ol>
        <p>The README has the same steps with more detail.</p>
        <button type="button" className="secondary" onClick={again}>
          Look again
        </button>
      </>
    );
  }
  if (github.state === "problem") {
    return (
      <>
        <p role="alert">{github.problem}</p>
        <button type="button" className="secondary" onClick={again}>
          Try again
        </button>
      </>
    );
  }
  const access = (
    <a href={github.accessUrl} target="_blank" rel="noreferrer">
      Choose repositories on GitHub
    </a>
  );
  if (github.repositories.length === 0) {
    return (
      <>
        <p>
          The GitHub App “{github.name}” has no access to a repository yet. Pick “Only select repositories”
          there, then come back.
        </p>
        <p>{access}</p>
        <button type="button" className="secondary" onClick={again}>
          Look again
        </button>
      </>
    );
  }
  const other = source && chosen && chosen !== source.repositoryId;
  return (
    <form
      className="projectForm"
      onSubmit={(e) => {
        e.preventDefault();
        const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
        send.mutate({ form: new FormData(e.currentTarget), leave: button?.value === "disconnect" });
      }}
    >
      <label>
        Repository
        <select
          name="repositoryId"
          required
          value={chosen}
          onChange={(e) => {
            setChosen(e.target.value);
            setBranch(github.repositories.find((r) => r.id === e.target.value)?.defaultBranch ?? "");
          }}
        >
          <option value="">Choose one…</option>
          {github.repositories.map((r) => (
            <option key={r.id} value={r.id}>
              {r.fullName}
              {r.private ? " (private)" : ""}
            </option>
          ))}
        </select>
        <small>Not in the list? {access}</small>
      </label>
      <label>
        Branch
        <input
          name="branch"
          required
          maxLength={200}
          autoComplete="off"
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
        />
        <small>Each analysis reads the newest version of this branch.</small>
      </label>
      <label>
        Folder of the app
        <input
          name="folder"
          maxLength={300}
          autoComplete="off"
          placeholder="Leave empty for the whole repository"
          defaultValue={source?.subpath ?? ""}
        />
        <small>Only if the repository holds more than this app, such as apps/api.</small>
      </label>
      {other && (
        <p className="warning">
          This is another repository. You will be asked again before its code is sent to an AI service.
        </p>
      )}
      {send.isError && <p role="alert">{send.error.message}</p>}
      <div className="buttons">
        <button type="submit" className="primary" disabled={send.isPending}>
          {send.isPending ? "Asking GitHub…" : source ? "Save" : "Connect"}
        </button>
        {source && (
          <button type="submit" className="secondary" value="disconnect" disabled={send.isPending}>
            Disconnect
          </button>
        )}
      </div>
      {source && <small>To take the permission away as well, remove the app on GitHub. {access}</small>}
    </form>
  );
}
