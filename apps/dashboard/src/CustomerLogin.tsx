import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./data";
import type { ProjectSettings } from "./Projects";

type Facts = Pick<ProjectSettings, "customerLogin" | "loginReturnUrl" | "loginSecretName" | "name">;

/** Where the app's customers sign in when they connect their AI assistant. */
export function CustomerLogin({
  settings: s,
  save,
}: {
  settings: Facts;
  save: (body: Record<string, unknown>) => Promise<unknown>;
}) {
  const was = s.customerLogin;
  const send = useMutation({
    mutationFn: (form: FormData) =>
      save(Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v).trim()]))),
  });
  return (
    <section className="card" id="customer-login">
      <h3>Your customers’ sign-in</h3>
      <p>
        When customers add the MCP link to their AI assistant, they sign in on {s.name}’s own login page, with
        the account they already have. Gatehouse never sees their password.
      </p>
      {!was && <p className="warning">Nothing is entered yet, so no customer can connect an assistant.</p>}
      <p>Your login must support OpenID Connect. At your login service, add an application for Gatehouse:</p>
      <ul>
        <li>
          Return address (also called redirect or callback URL): <code>{s.loginReturnUrl}</code>
        </li>
        <li>
          If you get a client secret, put it in the <code>.env</code> file as <code>{s.loginSecretName}</code>
          , then restart. It is never entered here.
        </li>
      </ul>
      <form
        className="projectForm"
        onSubmit={(e) => {
          e.preventDefault();
          send.mutate(new FormData(e.currentTarget));
        }}
      >
        <label>
          Login address (issuer)
          <input
            name="issuer"
            type="url"
            required
            autoComplete="off"
            placeholder="https://login.example.com"
            defaultValue={was?.issuer}
          />
        </label>
        <label>
          Client ID
          <input
            name="clientId"
            required
            maxLength={200}
            autoComplete="off"
            placeholder="gatehouse"
            defaultValue={was?.clientId}
          />
        </label>
        <label>
          Field with the customer’s ID
          <input
            name="idField"
            required
            maxLength={100}
            autoComplete="off"
            defaultValue={was?.idField ?? "sub"}
          />
          <small>
            It must be the same ID that your app uses for this customer, and you use on Access control. That
            ID must never change or be reused for somebody else.
          </small>
        </label>
        {was && (
          <p>
            <small>A change ends every connected assistant. Customers then sign in again.</small>
          </p>
        )}
        {send.isError && <p role="alert">{send.error.message}</p>}
        {send.isSuccess && <p role="status">Saved. This login answers.</p>}
        <button className="primary" disabled={send.isPending}>
          {send.isPending ? "Asking the login…" : "Save this login"}
        </button>
      </form>
    </section>
  );
}

export type Connection = {
  id: string;
  customerId: string;
  assistant: string;
  vouchedBy: string | null;
  since: string;
  lastUsed: string;
};

/** The assistants that customers have connected, and the way to end one. */
export function Connections({ slug, search }: { slug: string; search: string }) {
  const client = useQueryClient();
  const queryKey = ["connections", slug];
  const list = useQuery<{ connections: Connection[] }>({
    queryKey,
    queryFn: () => api(slug, "connections"),
    enabled: !!slug,
    retry: false,
  });
  const end = useMutation({
    mutationFn: (id: string) => api(slug, `connections/${encodeURIComponent(id)}/end`, {}),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  if (!slug) return null;
  return (
    <ConnectionsView
      connections={list.data?.connections}
      problem={(list.error ?? end.error)?.message}
      search={search}
      busy={end.isPending}
      end={(id) => end.mutate(id)}
    />
  );
}

export function ConnectionsView({
  connections,
  problem,
  search,
  busy,
  end,
}: {
  connections?: Connection[];
  problem?: string;
  search: string;
  busy: boolean;
  end: (id: string) => void;
}) {
  const [asking, setAsking] = useState<string>();
  const shown = connections?.filter((c) =>
    `${c.customerId} ${c.assistant}`.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <section className="card">
      <h3>Connected assistants</h3>
      <p>
        Customers connected these themselves, by signing in. A connection gives no tool: the choices above
        decide that. If you end one, it counts from the next call, and the customer can sign in again.
      </p>
      {problem && <p role="alert">{problem}</p>}
      {!shown ? (
        !problem && <p>Loading…</p>
      ) : shown.length === 0 ? (
        <p>{connections?.length ? "No customer or assistant matches." : "None yet."}</p>
      ) : (
        <ul className="groups">
          {shown.map((c) => (
            <li key={c.id}>
              <div>
                <b>{c.customerId}</b>
                <small>
                  {c.assistant || "An assistant without a name"}
                  {c.vouchedBy ? ` (${c.vouchedBy})` : " (its own claim)"}. Since{" "}
                  {new Date(c.since).toLocaleString()}, pass last renewed{" "}
                  {new Date(c.lastUsed).toLocaleString()}.
                </small>
              </div>
              {asking === c.id ? (
                <div className="picks">
                  <button className="primary" disabled={busy} onClick={() => end(c.id)}>
                    Yes, end it
                  </button>
                  <button className="secondary" onClick={() => setAsking(undefined)}>
                    Keep it
                  </button>
                </div>
              ) : (
                <button
                  className="text"
                  aria-label={`End the connection of ${c.customerId} with ${c.assistant}`}
                  onClick={() => setAsking(c.id)}
                >
                  End
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
