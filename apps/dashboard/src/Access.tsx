import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { History, Plus, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type AccessChoices,
  type AccessState,
  CHOICES,
  type Choice,
  type Group,
  type HistoryEntry,
  ids,
  KINDS,
  label,
  sentence,
  state,
  type ToolAccess,
  whoMay,
} from "./choices";
import { api } from "./data";
import { RiskBadge } from "./Publish";

type Open = { tool: ToolAccess } | { group?: Group } | "history";

/** Who may use each live tool, and the groups to choose from. */
export function Access({
  slug,
  example,
  search,
  goToProposed,
}: {
  slug: string;
  /** Shown without a project. It can be looked at, not changed. */
  example: AccessChoices;
  search: string;
  goToProposed: () => void;
}) {
  const client = useQueryClient();
  const query = useQuery<AccessChoices>({
    queryKey: ["access", slug],
    queryFn: () => api(slug, "access/choices"),
    enabled: !!slug,
    retry: false,
  });
  const [open, setOpen] = useState<Open>();
  const data = slug ? query.data : example;
  if (!data) {
    return query.isError ? <p role="alert">{query.error.message}</p> : <p>Loading who may use what…</p>;
  }
  const save = async (path: string, body: object) => {
    try {
      await api(slug, path, body);
      setOpen(undefined);
    } finally {
      await client.invalidateQueries({ queryKey: ["access", slug] });
      await client.invalidateQueries({ queryKey: ["access-history", slug] });
    }
  };
  return (
    <>
      <AccessView
        data={data}
        search={search}
        readOnly={!slug}
        change={(tool) => setOpen({ tool })}
        editGroup={(group) => setOpen({ group })}
        history={() => setOpen("history")}
        goToProposed={goToProposed}
      />
      <Dialog open={open} close={() => setOpen(undefined)}>
        {open === "history" ? (
          <AccessHistory slug={slug} />
        ) : open && "tool" in open ? (
          <ChooseWho
            tool={open.tool}
            groups={data.groups}
            save={(body) => save("access/choices", { toolName: open.tool.toolName, ...body })}
          />
        ) : (
          open && (
            <GroupForm
              group={open.group}
              usedBy={data.tools.filter((t) => open.group && t.groups.includes(open.group.id))}
              save={(body) => save("access/groups", body)}
              remove={(by) =>
                save(`access/groups/${encodeURIComponent(open.group?.id ?? "")}/delete`, { by })
              }
            />
          )
        )}
      </Dialog>
    </>
  );
}

function Dialog({ open, close, children }: { open?: Open; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const title =
    open === "history"
      ? "Access history"
      : open && "tool" in open
        ? open.tool.toolName
        : open?.group
          ? label(open.group)
          : "New group, plan or role";
  return (
    <dialog ref={dialog} className="wide" onClose={close}>
      <div className="line">
        <h2>{title}</h2>
        <button type="button" aria-label="Close" onClick={close}>
          <X size={20} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function AccessView({
  data: { tools, groups },
  search,
  readOnly,
  change,
  editGroup,
  history,
  goToProposed,
}: {
  data: AccessChoices;
  search: string;
  readOnly: boolean;
  change: (t: ToolAccess) => void;
  editGroup: (g?: Group) => void;
  history: () => void;
  goToProposed: () => void;
}) {
  const text = (t: ToolAccess) => `${t.toolName} ${whoMay(t, groups)} ${t.denied.join(" ")}`.toLowerCase();
  const shown = tools.filter((t) => text(t).includes(search.toLowerCase()));
  return (
    <>
      {readOnly && (
        <small>This is example data. Open one of your projects to choose who may use its tools.</small>
      )}
      <section className="card">
        <div className="line">
          <h3>Who may use each tool</h3>
          {!readOnly && (
            <button className="secondary" onClick={history}>
              <History size={16} /> History
            </button>
          )}
        </div>
        <p>A new tool is for nobody until you choose. A change counts from the customer’s next call.</p>
        {tools.length === 0 ? (
          <>
            <p>No tool is live yet, so there is nothing to give access to.</p>
            <button className="secondary" onClick={goToProposed}>
              Go to Proposed tools
            </button>
          </>
        ) : shown.length === 0 ? (
          <p>No tool or customer matches.</p>
        ) : (
          <div className="scroll">
            <table className="who">
              <thead>
                <tr>
                  {["Tool", "Risk", "Who may use it", ...(readOnly ? [] : [""])].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => (
                  <tr key={t.toolName}>
                    <td className="what">
                      <b className="code">{t.toolName}</b>
                      <small>{t.effect}</small>
                    </td>
                    <td>
                      <RiskBadge risk={t.risk} />
                    </td>
                    <td className="what">
                      {t.choice === "nobody" ? (
                        <span className="badge">Nobody yet</span>
                      ) : (
                        <span>{whoMay(t, groups)}</span>
                      )}
                      {t.denied.length > 0 && (
                        <small className="blocking">Denied: {t.denied.join(", ")}</small>
                      )}
                    </td>
                    {!readOnly && (
                      <td>
                        <button
                          className="secondary"
                          aria-label={`Choose who may use ${t.toolName}`}
                          onClick={() => change(t)}
                        >
                          Choose
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="card">
        <div className="line">
          <h3>Groups, plans and roles</h3>
          {!readOnly && (
            <button className="secondary" onClick={() => editGroup()}>
              <Plus size={16} /> New
            </button>
          )}
        </div>
        <p>
          These belong to your app, such as a plan called “Pro”. Later they will come from your app’s own
          sign-in. Until then you fill them in here, by customer ID. The customer’s pass says only who
          somebody is, so taking somebody out of a group counts from their next call.
        </p>
        {groups.length === 0 ? (
          <p>None yet.</p>
        ) : (
          <ul className="groups">
            {groups.map((g) => (
              <li key={g.id}>
                <div>
                  <b>{label(g)}</b>
                  <small>{g.members.join(", ") || "No customers"}</small>
                </div>
                {!readOnly && (
                  <button className="text" aria-label={`Edit ${label(g)}`} onClick={() => editGroup(g)}>
                    Edit
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

const actor = (form: FormData) => {
  const by = String(form.get("actor") ?? "").trim();
  if (!by) throw Error("Enter your name for the record.");
  return by;
};
const YourName = () => (
  <label>
    Your name
    <input name="actor" required maxLength={100} placeholder="Recorded with the change" />
  </label>
);

/** The four choices for one tool, and who is denied whatever is chosen. */
export function ChooseWho({
  tool: t,
  groups,
  save,
}: {
  tool: ToolAccess;
  groups: Group[];
  save: (body: { to: AccessState; was: AccessState; by: string; reason?: string }) => Promise<void>;
}) {
  const [choice, setChoice] = useState<Choice>(t.choice);
  const [picked, setPicked] = useState(t.groups.filter((id) => groups.some((g) => g.id === id)));
  const send = useMutation({
    mutationFn: async (form: FormData) => {
      const text = (name: string) => String(form.get(name) ?? "");
      await save({
        to: state(choice, text("customers"), picked, text("denied")),
        was: { choice: t.choice, customers: t.customers, groups: t.groups, denied: t.denied },
        by: actor(form),
        reason: text("reason").trim() || undefined,
      });
    },
  });
  return (
    <form
      className="decide lastLook"
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate(new FormData(e.currentTarget));
      }}
    >
      <p>
        {t.effect} <RiskBadge risk={t.risk} /> {t.risk.why}
      </p>
      <fieldset className="choices">
        <legend>Who may use it?</legend>
        {CHOICES.map((c) => (
          <div key={c.value} className={choice === c.value ? "chosen" : ""}>
            <label className="tick">
              <input
                type="radio"
                name="choice"
                value={c.value}
                checked={choice === c.value}
                onChange={() => setChoice(c.value)}
              />
              <span>
                {c.name}
                <small>{c.means}</small>
              </span>
            </label>
            {choice === "named" && c.value === "named" && (
              <label>
                Customer IDs, one on each line
                <textarea
                  name="customers"
                  rows={3}
                  defaultValue={t.customers.join("\n")}
                  spellCheck={false}
                />
              </label>
            )}
            {choice === "groups" &&
              c.value === "groups" &&
              (groups.length === 0 ? (
                <p>There are none yet. Close this and click New under Groups, plans and roles.</p>
              ) : (
                groups.map((g) => (
                  <label className="tick" key={g.id}>
                    <input
                      type="checkbox"
                      checked={picked.includes(g.id)}
                      onChange={(e) =>
                        setPicked(e.target.checked ? [...picked, g.id] : picked.filter((id) => id !== g.id))
                      }
                    />
                    <span>
                      {label(g)}
                      <small>{g.members.join(", ") || "No customers"}</small>
                    </span>
                  </label>
                ))
              ))}
          </div>
        ))}
      </fieldset>
      {choice === "everyone" && t.risk.level === "high" && (
        <p className="warning">High risk, for every customer of your app. Is that right?</p>
      )}
      <label>
        Never these customers (optional)
        <textarea name="denied" rows={2} defaultValue={t.denied.join("\n")} spellCheck={false} />
        <small>
          One ID on each line. Denied always wins, also over groups and “All signed-in customers”.
        </small>
      </label>
      <small>
        A customer ID is the one in the customer’s pass, with the same capital letters. For now passes are
        test passes, such as alice and bob.
      </small>
      <div className="pair">
        <YourName />
        <label>
          Reason (optional)
          <input name="reason" maxLength={500} />
        </label>
      </div>
      {send.isError && <p role="alert">{send.error.message}</p>}
      <button className="primary" disabled={send.isPending}>
        Save
      </button>
    </form>
  );
}

export function GroupForm({
  group: g,
  usedBy,
  save,
  remove,
}: {
  /** Missing for a new one. */
  group?: Group;
  usedBy: ToolAccess[];
  save: (body: object) => Promise<void>;
  remove: (by: string) => Promise<void>;
}) {
  const send = useMutation({
    mutationFn: async ({ form, del }: { form: FormData; del: boolean }) => {
      const by = actor(form);
      if (del) return await remove(by);
      await save({
        ...(g && { id: g.id, was: g.members }),
        kind: form.get("kind"),
        name: form.get("name"),
        members: ids(String(form.get("members") ?? "")),
        by,
      });
    },
  });
  return (
    <form
      className="decide lastLook"
      onSubmit={(e) => {
        e.preventDefault();
        const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
        send.mutate({ form: new FormData(e.currentTarget), del: button?.value === "delete" });
      }}
    >
      {usedBy.length > 0 && (
        <p className="warning">
          Whoever you add here can use {usedBy.map((t) => t.toolName).join(", ")} from their next call.
          Whoever you take out cannot. It can be deleted once no tool uses it.
        </p>
      )}
      <div className="pair">
        <label>
          What is it?
          <select name="kind" defaultValue={g?.kind ?? "plan"}>
            {Object.entries(KINDS).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input name="name" required maxLength={60} defaultValue={g?.name} placeholder="For example: Pro" />
        </label>
      </div>
      <label>
        Customer IDs in it, one on each line
        <textarea name="members" rows={4} defaultValue={g?.members.join("\n")} spellCheck={false} />
      </label>
      <YourName />
      {send.isError && <p role="alert">{send.error.message}</p>}
      <div className="toolbar">
        <button className="primary" value="save" disabled={send.isPending}>
          Save
        </button>
        {g && (
          <button className="secondary" value="delete" disabled={send.isPending || usedBy.length > 0}>
            Delete
          </button>
        )}
      </div>
    </form>
  );
}

function AccessHistory({ slug }: { slug: string }) {
  const query = useQuery<{ history: HistoryEntry[] }>({
    queryKey: ["access-history", slug],
    queryFn: () => api(slug, "access/history"),
    retry: false,
  });
  if (query.isError) return <p role="alert">{query.error.message}</p>;
  if (!query.data) return <p>Loading…</p>;
  if (query.data.history.length === 0) return <p>No changes yet.</p>;
  return query.data.history.map((e, i) => (
    <div className="entry" key={i}>
      <b>{sentence(e)}</b>
      <p>
        {e.by}, {new Date(e.at).toLocaleString()}
        {e.reason && `. ${e.reason}`}
      </p>
    </div>
  ));
}
