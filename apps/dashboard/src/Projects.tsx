import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, Boxes, Plus } from "lucide-react";
import { useState } from "react";
import { api, request } from "./data";
import { CustomerLogin } from "./CustomerLogin";
import { IdentityChoice } from "./Identity";
import type { Identity } from "./review";
import { type CodeSource, Repository } from "./Repository";

export type ProjectInList = { slug: string; name: string; live: number | null };
export type ProjectSettings = {
  slug: string;
  name: string;
  address: string;
  contact: string | null;
  policy: string | null;
  keyName: string;
  source: CodeSource | null;
  changed: { by: string; at: string } | null;
  /** How the app learns who the customer is. Null until somebody chooses. */
  identity: Identity | null;
  identityChosen: { by: string; at: string } | null;
  /** What the live version sends, which may be an earlier choice. */
  liveIdentity: Identity | null;
  issuer: string;
  /** Where the customers sign in. Null until somebody enters it. */
  customerLogin: { issuer: string; clientId: string; idField: string } | null;
  loginReturnUrl: string;
  loginSecretName: string;
};

/** "Sara's Shop" as "sara-s-shop". Empty for a name with no Latin letters or digits: then it is asked for. */
export const shortName = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");

/** The signed-in developer's own projects, and the way to make another. */
export function Projects({
  current,
  open,
  creating: startCreating = false,
}: {
  current?: string;
  /** `made` is true for one that was created just now. */
  open: (slug: string, made?: boolean) => void;
  creating?: boolean;
}) {
  const [creating, setCreating] = useState(startCreating);
  const client = useQueryClient();
  const list = useQuery<{ projects: ProjectInList[] }>({
    queryKey: ["projects"],
    queryFn: () => request("/projects/"),
    retry: false,
  });
  if (creating) {
    return (
      <>
        <button type="button" className="text back" onClick={() => setCreating(false)}>
          <ArrowLeft size={15} /> Back to your projects
        </button>
        <ProjectForm
          save={async (body) => {
            const made = (await request("/projects/", body)) as { slug: string };
            await client.invalidateQueries({ queryKey: ["projects"] });
            open(made.slug, true);
          }}
        />
      </>
    );
  }
  return (
    <div className="projects">
      {list.isPending ? (
        <p>Loading your projects…</p>
      ) : list.isError ? (
        <>
          <p role="alert">{list.error.message}</p>
          <button type="button" className="secondary" onClick={() => list.refetch()}>
            Try again
          </button>
        </>
      ) : (
        <>
          {list.data.projects.length === 0 && <p>You have no projects yet.</p>}
          {list.data.projects.map((p) => (
            <button type="button" key={p.slug} className="secondary pick" onClick={() => open(p.slug)}>
              <Boxes size={17} />
              <span>
                <b>{p.name}</b>
                <small>
                  {p.live ? `Version ${p.live} is live` : "Nothing published yet"}
                  {p.slug === current && " · open now"}
                </small>
              </span>
              <ArrowRight size={16} />
            </button>
          ))}
          <button type="button" className="primary" onClick={() => setCreating(true)}>
            <Plus size={17} /> New project
          </button>
        </>
      )}
    </div>
  );
}

/** One form for creating a project and for changing it. The server decides what is acceptable. */
export function ProjectForm({
  settings,
  save,
}: {
  /** What is there now. Absent for a new project. */
  settings?: ProjectSettings;
  save: (body: Record<string, string>) => Promise<unknown>;
}) {
  const [short, setShort] = useState("");
  const [typedShort, setTypedShort] = useState(false);
  const send = useMutation({
    mutationFn: (form: FormData) =>
      save(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v).trim()]))),
  });
  return (
    <form
      className="projectForm"
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate(new FormData(e.currentTarget));
      }}
    >
      <label>
        App name
        <input
          name="name"
          required
          maxLength={80}
          autoComplete="off"
          placeholder="My Shop"
          defaultValue={settings?.name}
          onChange={(e) => {
            if (!typedShort) setShort(shortName(e.target.value));
          }}
        />
      </label>
      {!settings && (
        <label>
          Short name
          <input
            name="slug"
            required
            maxLength={40}
            autoComplete="off"
            placeholder="my-shop"
            value={short}
            onChange={(e) => {
              setTypedShort(e.target.value !== "");
              setShort(e.target.value);
            }}
          />
          <small>Part of the link your customers will use. It cannot be changed later.</small>
        </label>
      )}
      <label>
        App address
        <input
          name="address"
          type="url"
          required
          autoComplete="off"
          placeholder="https://api.example.com"
          defaultValue={settings?.address}
        />
        <small>
          Where your app answers, without anything after the host. Tools call it here
          {settings ? ", and a change counts from the next call." : "."}
        </small>
      </label>
      <label>
        Owner contact
        <input
          name="contact"
          required
          maxLength={200}
          autoComplete="off"
          placeholder="support@example.com"
          defaultValue={settings?.contact ?? ""}
        />
        <small>
          An email address or an https:// link. Customers who have no access yet are told to ask here.
        </small>
      </label>
      <label>
        What may customers do?
        <textarea
          name="policy"
          required
          maxLength={2000}
          rows={3}
          placeholder="Customers may create orders and see only their own. Refunds are for staff only."
          defaultValue={settings?.policy ?? ""}
        />
        <small>The AI service reads this when it suggests tools. Do not put passwords or keys here.</small>
      </label>
      {send.isError && <p role="alert">{send.error.message}</p>}
      {send.isSuccess && settings && <p role="status">Saved.</p>}
      <button className="primary" disabled={send.isPending}>
        {settings ? "Save changes" : "Create project"}
      </button>
    </form>
  );
}

/** What was entered for a project, and what is still missing before it can be used. */
export function Settings({
  slug,
  choose,
  learn,
}: {
  slug: string;
  choose: () => void;
  /** To the page on checking the pass. */
  learn: () => void;
}) {
  const client = useQueryClient();
  const settings = useQuery<ProjectSettings>({
    queryKey: ["settings", slug],
    queryFn: () => api(slug, "settings"),
    enabled: !!slug,
    retry: false,
    refetchOnWindowFocus: false, // it would not change what is typed, only what is said around it
  });
  if (!slug) {
    return (
      <section className="card">
        <h3>This is example data</h3>
        <p>Open one of your own projects to see its settings, or create a new one.</p>
        <button className="primary" onClick={choose}>
          Your projects
        </button>
      </section>
    );
  }
  if (settings.isPending) return <p>Loading the settings…</p>;
  if (!settings.data) return <p role="alert">{settings.error.message}</p>;
  const saveTo = (path: string) => async (body: Record<string, unknown>) => {
    await api(slug, path, body);
    await Promise.all(
      [
        ["settings", slug],
        ["dashboard", slug],
        ["projects"],
        ["analysis-review", slug],
        ["connections", slug],
      ].map((queryKey) => client.invalidateQueries({ queryKey })),
    );
  };
  return (
    <SettingsView
      settings={settings.data}
      save={saveTo("settings")}
      saveIdentity={saveTo("identity")}
      saveLogin={saveTo("customer-login")}
      learn={learn}
    />
  );
}

export function SettingsView({
  settings: s,
  save,
  saveIdentity,
  saveLogin,
  learn,
}: {
  settings: ProjectSettings;
  save: (body: Record<string, string>) => Promise<unknown>;
  saveIdentity: (body: Record<string, unknown>) => Promise<unknown>;
  saveLogin: (body: Record<string, unknown>) => Promise<unknown>;
  learn: () => void;
}) {
  return (
    <>
      <section className="card">
        <h3>What this project needs</h3>
        <p>
          <b>Your app’s key.</b> Gatehouse shows it to your app with every call. Put it in the{" "}
          <code>.env</code> file as <code>{s.keyName}</code>, then restart. It is never entered here.
        </p>
        <p>
          <b>Your code.</b>{" "}
          {s.source ? "Connected." : "Not connected yet, so there is nothing to analyze. Connect it below."}
        </p>
        <p>
          <b>How your app learns who the customer is.</b>{" "}
          {s.identity ? "Chosen." : "Not chosen yet, so nothing can be published. Choose it below."}
        </p>
        <p>
          <b>Your customers’ sign-in.</b>{" "}
          {s.customerLogin
            ? "Entered."
            : "Not entered yet, so no customer can connect an assistant. Enter it below."}
        </p>
      </section>
      <Repository slug={s.slug} source={s.source} />
      <IdentityChoice settings={s} save={saveIdentity} learn={learn} />
      <CustomerLogin settings={s} save={saveLogin} />
      <section className="card">
        <h3>Details</h3>
        <small>
          Short name: <code>{s.slug}</code>
          {s.changed && `. Last changed by ${s.changed.by}, ${new Date(s.changed.at).toLocaleString()}`}
        </small>
        <ProjectForm settings={s} save={save} />
      </section>
    </>
  );
}
