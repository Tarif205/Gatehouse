import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./data";
import { forgetGithub } from "./session";

/** The shape of GET /projects/:slug/github. The request handler owns it (github-source.ts). */
export type RepositoryChoice = { id: string; fullName: string; defaultBranch: string; private: boolean };
export type GithubState =
  | { state: "none" }
  | { state: "no-secret" }
  | { state: "not-connected" }
  | { state: "problem"; problem: string }
  | { state: "ready"; login: string; name: string; accessUrl: string; repositories: RepositoryChoice[] };
export type CodeSource = {
  ref: string;
  subpath: string | null;
  repository: string | null;
  repositoryId: string | null;
};

/** Leaves for GitHub, and comes back to the settings of this project. */
const accountLink = (slug: string, more = "") =>
  `/auth/github/connect?project=${encodeURIComponent(slug)}${more}`;

/** Why the developer is back from GitHub without being connected. */
export const connectProblem = (search: string) => {
  const problem = new URLSearchParams(search).get("github");
  if (problem === "refused") return "GitHub is not connected: you did not authorize it there.";
  return problem
    ? "Connecting GitHub did not work. Please try again. If it keeps failing, the reason is in the window where Gatehouse runs."
    : "";
};

/** Which code this project is about, and the way to connect a repository on GitHub. */
export function Repository({ slug, source }: { slug: string; source: CodeSource | null }) {
  const [changing, setChanging] = useState(false);
  const client = useQueryClient();
  const onGithub = !!source?.repository;
  const github = useQuery<GithubState>({
    queryKey: ["github", slug],
    queryFn: () => api(slug, "github"),
    enabled: !source || onGithub,
    retry: false,
  });
  // Without the account nothing can be read, so that is said without being asked.
  const missing = github.data?.state === "not-connected" || github.data?.state === "no-secret";
  const choosing = !source || (onGithub && (changing || missing));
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
          {!choosing && (
            <button type="button" className="secondary" onClick={() => setChanging(true)}>
              Change or disconnect
            </button>
          )}
        </>
      )}
      {choosing &&
        (github.isPending ? (
          <p>Asking GitHub…</p>
        ) : github.isError ? (
          <p role="alert">{github.error.message}</p>
        ) : (
          <GithubForm
            // Another list of repositories must not keep a choice from the old one.
            key={github.data.state}
            slug={slug}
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
            forget={async () => {
              await forgetGithub();
              await client.invalidateQueries({ queryKey: ["github"] });
            }}
          />
        ))}
    </section>
  );
}

/** What a GitHub App has to know about this website. */
function Addresses() {
  const here = globalThis.location?.origin ?? "";
  return (
    <>
      <br />
      Callback URL: <code>{here}/auth/github/callback</code>
      <br />
      Setup URL: <code>{here}/auth/github/connect</code>
    </>
  );
}

export function GithubForm({
  slug,
  github,
  source,
  again,
  connect,
  disconnect,
  forget,
}: {
  slug: string;
  github: GithubState;
  source: CodeSource | null;
  again: () => unknown;
  connect: (body: Record<string, string>) => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  forget: () => Promise<unknown>;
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
  const leave = useMutation({ mutationFn: forget });
  if (github.state === "not-connected") {
    return (
      <>
        <p>
          {source
            ? "Gatehouse cannot read this repository now, because your GitHub account is not connected."
            : "Show Gatehouse which GitHub account is yours. You then pick one of the repositories where you are an admin."}{" "}
          Gatehouse can only read code. Nobody else who uses Gatehouse sees your repositories.
        </p>
        <a className="primary" href={accountLink(slug)}>
          Connect GitHub
        </a>{" "}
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
  if (github.state === "no-secret") {
    return (
      <>
        <p>Your GitHub App is set up, but not yet for the “Connect GitHub” button. You do this once:</p>
        <ol className="setup">
          <li>
            Open{" "}
            <a href="https://github.com/settings/apps" target="_blank" rel="noreferrer">
              your GitHub Apps
            </a>
            , click Edit next to it, and enter these two addresses:
            <Addresses />
          </li>
          <li>Tick “Redirect on update”, and click Save changes.</li>
          <li>On the same page, near the top, click “Generate a new client secret” and copy it.</li>
          <li>
            In the Gatehouse folder, run <code>pnpm github:secret</code>, paste it, and start Gatehouse again.
          </li>
        </ol>
        <button type="button" className="secondary" onClick={again}>
          Look again
        </button>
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
            . Enter any name and homepage address, and untick “Active” under Webhook. Enter these two
            addresses, and tick “Redirect on update”:
            <Addresses />
          </li>
          <li>
            Under Repository permissions, set <b>Contents</b> to <b>Read-only</b>. Change nothing else, and
            click Create GitHub App.
          </li>
          <li>
            On the next page, note the App ID, click “Generate a private key”, and a file is downloaded. Then
            click “Generate a new client secret” and copy it.
          </li>
          <li>
            In the Gatehouse folder, run <code>pnpm github:key APP_ID "PATH_TO_THE_FILE"</code>, then{" "}
            <code>pnpm github:secret</code> and paste the secret. Start Gatehouse again.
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
    // In this tab: GitHub leads back here when the choice is saved.
    <a href={github.accessUrl}>Choose repositories on GitHub</a>
  );
  const account = (
    <p className="githubAccount">
      GitHub account: <b>{github.login}</b> <a href={accountLink(slug)}>Refresh the list</a>{" "}
      <a href={accountLink(slug, "&switch=1")}>Use another account</a>{" "}
      <button type="button" className="text" disabled={leave.isPending} onClick={() => leave.mutate()}>
        Forget it
      </button>
      {leave.isError && <span role="alert">{leave.error.message}</span>}
    </p>
  );
  if (github.repositories.length === 0) {
    return (
      <>
        <p>
          The GitHub App “{github.name}” has no access yet to a repository where you are an admin. Pick “Only
          select repositories” there, and click Install or Save.
        </p>
        <p>{access}</p>
        {account}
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
      {account}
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
