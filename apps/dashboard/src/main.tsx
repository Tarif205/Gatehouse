import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import {
  LayoutDashboard,
  Boxes,
  Users,
  Layers,
  Activity,
  FileCode2,
  BadgeCheck,
  ScanSearch,
  ChevronsUpDown,
  ChevronRight,
  ArrowUpRight,
  Check,
  Menu,
  X,
  Headphones,
  RefreshCw,
  Plus,
  Search,
  Plug,
  History,
  BookOpen,
  Settings2,
  MessagesSquare,
} from "lucide-react";
import "@fontsource-variable/inter";
import "./style.css";
import Home from "./Home";
import { Signal, Workspace } from "./Workspace";
import { preview, load, api, liveTools, type Call, type Tool, type Grant, type Version } from "./data";
import { Overview, Calls } from "./Overview";
import { Customers } from "./Customers";
import { Projects, Settings } from "./Projects";
import { Proposals } from "./Proposals";
import { FoundInCode } from "./FoundInCode";
import { CheckThePass, ChooseFirst } from "./Identity";
import { LiveTools, McpLink } from "./LiveTools";
const pages = {
  overview: ["Overview", LayoutDashboard],
  settings: ["Project settings", Settings2],
  found: ["Found in code", FileCode2],
  proposals: ["Proposed tools", ScanSearch],
  versions: ["Versions", Layers],
  tools: ["Live tools", Boxes],
  access: ["Access control", Users],
  activity: ["Activity", Activity],
  customers: ["Customer demo", MessagesSquare],
  guide: ["Guide", BookOpen],
  pass: ["Check the pass", BadgeCheck],
} as const;
type Page = keyof typeof pages;
/** The heading above a page in the menu. */
const groups: Partial<Record<Page, string>> = {
  overview: "Workspace",
  found: "From code to live",
  access: "Customers",
  customers: "Try it",
  guide: "Resources",
};
/** Said under the title, so that the three lists of tools cannot be taken for one another. */
const intros: Partial<Record<Page, string>> = {
  found:
    "The operations in your app’s code, listed without AI. They are not tools, and this list gives nobody access.",
  proposals:
    "Tools the AI suggests for what was found in the code. You approve or reject each one. Approving does not make it live yet.",
  versions: "Approved tools wait here in a draft. Publishing a draft makes its tools live.",
  pass: "How your app makes sure who the customer is. For the person who works on your app’s code.",
  tools: "Published tools. A customer can use one only if you gave them access.",
};
const client = new QueryClient();
const root = createRootRoute();
const route = createRoute({ getParentRoute: () => root, path: "/$page", component: App });
const index = createRoute({ getParentRoute: () => root, path: "/", component: Home });
const router = createRouter({ routeTree: root.addChildren([index, route]) });
function App() {
  const params = useParams({ strict: false });
  const entering = params.page === "login";
  const page: Page = Object.hasOwn(pages, params.page || "") ? (params.page as Page) : "overview";
  const navigate = useNavigate();
  const [slug, setSlug] = useState(""),
    [demo, setDemo] = useState(preview),
    [menu, setMenu] = useState(false),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("all"),
    [limit, setLimit] = useState(20);
  const [actor, setActor] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [modal, setModal] = useState(""),
    [tool, setTool] = useState<Tool>(),
    [call, setCall] = useState<Call>(),
    [grant, setGrant] = useState<Grant>(),
    [version, setVersion] = useState<Version>();
  const dialog = useRef<HTMLDialogElement>(null);
  const query = useQuery({
    queryKey: ["dashboard", slug],
    queryFn: () => load(slug),
    enabled: !!slug,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const data = slug ? query.data : demo;
  const live = data?.versions.find((v) => v.status === "live");
  const tools = data ? liveTools(data) : [];
  useEffect(() => {
    if (modal) dialog.current?.showModal();
    else dialog.current?.close();
    setError("");
  }, [modal]);
  useEffect(() => {
    setMenu(false);
    setModal("");
    setSearch("");
    setFilter("all");
    setLimit(20);
    window.scrollTo(0, 0);
    setError("");
  }, [page, entering]);
  useEffect(() => {
    if (message) {
      const timer = setTimeout(() => setMessage(""), 3000);
      return () => clearTimeout(timer);
    }
  }, [message]);
  function go(p: string) {
    setModal("");
    setMenu(false);
    navigate({ to: "/" + p });
  }
  function edit(g?: Grant) {
    setGrant(g);
    setModal("Change access");
  }
  function details(t: Tool) {
    setTool(t);
    setModal("Tool details");
  }
  function inspect(c: Call) {
    setCall(c);
    setModal("Call details");
  }
  const matches = (s: string) => s.toLowerCase().includes(search.toLowerCase());
  const calls =
    data?.calls.filter(
      (c) => matches(c.tool_name + " " + (c.customer_id || "")) && (filter === "all" || filter === c.outcome),
    ) || [];
  const access =
    data?.access.filter(
      (g) => matches(g.customer_id + " " + g.tool_name) && (filter === "all" || filter === String(g.allowed)),
    ) || [];
  const reviewAccess = useQuery<{ access: Grant[] }>({
    queryKey: ["review", slug, version?.id],
    enabled: !!slug && !!version && modal.startsWith("Version "),
    queryFn: () => api(slug, "versions/" + encodeURIComponent(version!.id) + "/access"),
    retry: false,
  });
  const draftTools = data?.tools.filter((t) => t.version_id === version?.id) || [];
  const stops = tools.map((t) => t.tool_name).filter((name) => !draftTools.some((t) => t.tool_name === name));
  const previous = data?.versions.find((v) => v.status === "old" && v.number < (live?.number || 0));
  /** One of the developer's own projects, or the example when `next` is empty. */
  function open(next: string, made = false) {
    setSlug(next);
    setActor("");
    go(made ? "settings" : "overview"); // the settings say what a new project still needs
    if (made) setMessage("Project created");
  }
  async function save(form: FormData) {
    const field = (key: string) => String(form.get(key) || "").trim();
    const by = field("actor");
    if (!by) return setError("Enter your name for the change record.");
    setActor(by);
    setBusy(true);
    setError("");
    try {
      if (modal === "Change access") {
        const customer_id = field("customer"),
          tool_name = field("tool"),
          allowed = field("access") === "allow",
          reason = field("reason");
        if (!customer_id) throw Error("Enter a customer ID.");
        if (slug)
          await api(slug, "access", {
            customerId: customer_id,
            toolName: tool_name,
            allowed,
            changedBy: by,
            reason,
          });
        else {
          const g = { customer_id, tool_name, allowed };
          setDemo({
            ...demo,
            access: [
              g,
              ...demo.access.filter((x) => x.tool_name !== tool_name || x.customer_id !== customer_id),
            ],
            changes: [
              { ...g, changed_by: by, reason, created_at: new Date().toISOString() },
              ...demo.changes,
            ],
          });
        }
      } else if (version) {
        const action = field("action");
        const body =
          action === "rollback"
            ? { by }
            : action === "prepare"
              ? { preparedBy: by }
              : action === "confirm"
                ? { changedBy: by, toolName: field("tool") }
                : { publishedBy: by };
        await api(
          slug,
          action === "rollback" ? action : "versions/" + encodeURIComponent(version.id) + "/" + action,
          body,
        );
      }
      if (slug) {
        await client.invalidateQueries({ queryKey: ["review", slug] });
        await query.refetch();
      }
      setModal("");
      setMessage(slug ? "Change saved" : "Preview updated for this session");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function review(v: Version) {
    setVersion(v);
    setModal("Version " + v.number);
  }
  const actorInput = (
    <label>
      Your name
      <input
        name="actor"
        placeholder="Recorded with the change"
        required
        defaultValue={actor || (!slug ? "Sara" : "")}
      />
    </label>
  );
  const find = (
    <div className="search">
      <Search size={16} />
      <input
        aria-label="Search"
        placeholder={
          "Search " + (page === "access" ? "customers or tools" : pages[page][0].toLowerCase()) + "…"
        }
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setLimit(20);
        }}
      />
    </div>
  );
  const nav = (Object.keys(pages) as Page[]).map((k) => {
    const [name, Icon] = pages[k];
    return (
      <React.Fragment key={k}>
        {groups[k] && <small className="group">{groups[k]}</small>}
        <button className={page === k ? "active" : ""} onClick={() => go(k)}>
          <Icon size={18} />
          {name}
        </button>
      </React.Fragment>
    );
  });
  if (entering) return <Workspace open={open} />;
  return (
    <div className="app">
      {menu && <button className="shade" aria-label="Close navigation" onClick={() => setMenu(false)} />}
      <aside className={menu ? "visible" : ""}>
        <a className="brand" href="/">
          <svg viewBox="0 0 36 36" width="34" fill="none" stroke="currentColor" strokeWidth="4.5">
            <path d="M4 32V17a14 14 0 0 1 28 0v15M12 32V17a6 6 0 0 1 12 0v15M20 32V20" />
          </svg>
          Gatehouse
        </a>
        <button className="project" onClick={() => setModal("Your projects")}>
          <span className="square">
            <Headphones size={19} />
          </span>
          <b>{data?.project.name || slug}</b>
          <ChevronsUpDown size={15} />
        </button>
        <nav>{nav}</nav>
        <button className="account" title="Switch workspace" onClick={() => go("login")}>
          <span className="avatar">{slug ? "L" : "S"}</span>
          <div>
            <b>{slug ? "Local workspace" : "Sara Chen"}</b>
            <small>Switch workspace</small>
          </div>
          <ChevronsUpDown size={14} />
        </button>
      </aside>
      <main>
        <header>
          <button className="mobile" aria-label="Open menu" onClick={() => setMenu(true)}>
            <Menu />
          </button>
          <span>{data?.project.name || slug}</span>
          <ChevronRight size={15} />
          <b>{pages[page][0]}</b>
          <button className="mode" onClick={() => setModal("Your projects")}>
            <i />
            {slug ? "Your project" : "Example data"}
          </button>
          <button className="icon" title="Your projects" onClick={() => setModal("Your projects")}>
            <Plug size={18} />
          </button>
        </header>
        <article>
          {slug && query.isError ? (
            <section className="card">
              <h2>Couldn’t load {slug}</h2>
              <p>{query.error.message}</p>
              <button className="primary" onClick={() => query.refetch()}>
                Retry
              </button>{" "}
              <button className="secondary" onClick={() => setModal("Your projects")}>
                Your projects
              </button>
            </section>
          ) : !data ? (
            <p>Loading project…</p>
          ) : (
            <>
              {page === "overview" ? (
                <>
                  <div className="hero">
                    <Signal compact />
                    <div className="flex items-center gap-3">
                      <h1>{data.project.name}</h1>
                      <span className={live ? "live" : "badge"}>
                        {live && <i />}
                        {live ? "Live · v" + live.number : "Nothing published yet"}
                      </span>
                    </div>
                    <McpLink
                      live={!!live}
                      address={"http://localhost:8420/" + (slug || "helpdesk")}
                      copy={async (address) => {
                        try {
                          await navigator.clipboard.writeText(address);
                          setMessage("Link copied");
                        } catch {
                          setMessage("Select the link to copy it");
                        }
                      }}
                    />
                    <button className="heroButton" onClick={() => go("access")}>
                      <Users size={16} />
                      Manage access
                    </button>
                  </div>
                  <Overview data={data} go={go} open={inspect} local={!!slug} />
                </>
              ) : (
                <div className="line">
                  <h1>{pages[page][0]}</h1>
                  {slug && (
                    <button className="secondary" onClick={() => query.refetch()}>
                      <RefreshCw size={15} />
                      Refresh
                    </button>
                  )}
                </div>
              )}
              {intros[page] && <p className="intro">{intros[page]}</p>}
              {page === "tools" && (
                <>
                  {tools.length > 0 && find}
                  <LiveTools
                    tools={tools}
                    search={search}
                    open={details}
                    goToProposed={() => go("proposals")}
                  />
                </>
              )}
              {page === "access" && (
                <>
                  <div className="toolbar">
                    {find}
                    <select
                      aria-label="Access filter"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    >
                      <option value="all">All permissions</option>
                      <option value="true">Allowed</option>
                      <option value="false">Denied</option>
                    </select>
                    <button className="secondary" onClick={() => setModal("Access history")}>
                      <History size={16} />
                      History
                    </button>
                    <button className="primary" disabled={!tools.length} onClick={() => edit()}>
                      <Plus size={17} />
                      Set access
                    </button>
                  </div>
                  <section className="card scroll">
                    <h3>Customer permissions</h3>
                    <table>
                      <thead>
                        <tr>
                          <th>Customer</th>
                          <th>Tool</th>
                          <th>Permission</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {access.map((g, i) => (
                          <tr key={i}>
                            <td>{g.customer_id}</td>
                            <td className="code">{g.tool_name}</td>
                            <td>
                              <span className={"badge " + (g.allowed ? "success" : "refused")}>
                                {g.allowed ? "Allowed" : "Denied"}
                              </span>
                            </td>
                            <td>
                              <button className="text" onClick={() => edit(g)}>
                                Edit
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!access.length && <p>No matching permissions. Customers without a grant are denied.</p>}
                  </section>
                </>
              )}
              {page === "activity" && (
                <>
                  <div className="toolbar">
                    {find}
                    <select aria-label="Outcome" value={filter} onChange={(e) => setFilter(e.target.value)}>
                      <option value="all">All outcomes</option>
                      {[...new Set(data.calls.map((c) => c.outcome))].map((o) => (
                        <option key={o}>{o}</option>
                      ))}
                    </select>
                  </div>
                  <section className="card">
                    <h3>
                      {calls.length} calls {slug ? "· latest 500 records" : ""}
                    </h3>
                    <Calls calls={calls.slice(0, limit)} open={inspect} />
                    {calls.length > limit && (
                      <button className="text" onClick={() => setLimit(limit + 20)}>
                        Load more
                      </button>
                    )}
                  </section>
                </>
              )}
              {page === "versions" && (
                <section className="card">
                  <h3>Release history</h3>
                  {data.versions.map((v) => (
                    <button key={v.id} className="row" onClick={() => review(v)}>
                      <Layers size={20} />
                      <b>Version {v.number}</b>
                      <span className={"badge " + v.status}>{v.status}</span>
                      <span>{v.published_by || "Awaiting review"}</span>
                      <ChevronRight />
                    </button>
                  ))}
                  {!data.versions.length && <p>No versions for this project.</p>}
                </section>
              )}
              {page === "settings" && (
                <Settings
                  key={slug}
                  slug={slug}
                  choose={() => setModal("Your projects")}
                  learn={() => go("pass")}
                />
              )}
              {page === "proposals" && (
                <Proposals
                  key={slug}
                  slug={slug}
                  goToVersions={() => go("versions")}
                  goToSettings={() => go("settings")}
                  goToFound={() => go("found")}
                />
              )}
              {page === "found" && (
                <FoundInCode key={slug} slug={slug} goToProposed={() => go("proposals")} />
              )}
              {page === "customers" && <Customers key={slug} slug={slug} />}
              {page === "pass" && <CheckThePass key={slug} slug={slug} />}
              {page === "guide" && (
                <section className="card guide">
                  <h3>How Gatehouse works</h3>
                  {[
                    [
                      "Discover",
                      "The worker reads a chosen commit and lists every operation of your app, without AI. The list is on the Found in code page.",
                    ],
                    [
                      "Review",
                      "The model drafts one tool from selected evidence. Our checks reject a draft whose evidence does not hold up. On a local connection, a developer approves, edits or rejects each tool on the Proposed tools page. A tool that needs a fix in your app cannot be approved.",
                    ],
                    [
                      "Set access",
                      "Choose a customer ID and a live tool. A removal takes effect on the next request.",
                    ],
                    [
                      "Publish",
                      "Review a prepared draft and confirm changed permissions. Its tools are then on the Live tools page.",
                    ],
                    [
                      "Connect",
                      "After publishing, the MCP link is on the Overview page. Your app gets a signed pass with every call: see Check the pass. Customer sign-in still uses development passes.",
                    ],
                    [
                      "Check each call",
                      "The runtime verifies the pass, live tool, current permission, inputs and required confirmation in order.",
                    ],
                  ].map(([name, desc], i) => (
                    <div key={name}>
                      <b>
                        {i + 1}. {name}
                      </b>
                      <p>{desc}</p>
                    </div>
                  ))}
                </section>
              )}
            </>
          )}
        </article>
      </main>
      <dialog
        ref={dialog}
        onCancel={(e) => {
          if (busy) e.preventDefault();
          else setModal("");
        }}
      >
        <div className="line">
          <h2>{modal}</h2>
          <button disabled={busy} aria-label="Close" onClick={() => setModal("")}>
            <X size={20} />
          </button>
        </div>
        {modal === "Your projects" && (
          <>
            <Projects current={slug} open={open} />
            <button type="button" className="text example" onClick={() => (slug ? open("") : setModal(""))}>
              {slug ? "Look at the example with made-up data" : "Keep looking at the example"}
            </button>
          </>
        )}
        <form
          key={modal}
          onSubmit={(e) => {
            e.preventDefault();
            save(new FormData(e.currentTarget));
          }}
        >
          {modal === "Change access" && (
            <>
              <p>
                {slug
                  ? "This affects the customer’s next request."
                  : "Preview only. Changes stay in this tab."}
              </p>
              <label>
                Customer ID
                <input required name="customer" readOnly={!!grant} defaultValue={grant?.customer_id} />
              </label>
              <label>
                Tool
                <select name="tool" required defaultValue={grant?.tool_name}>
                  {tools
                    .filter((t) => !grant || grant.tool_name === t.tool_name)
                    .map((t) => (
                      <option key={t.tool_name}>{t.tool_name}</option>
                    ))}
                </select>
              </label>
              <label>
                Permission
                <select name="access" defaultValue={grant?.allowed === false ? "deny" : "allow"}>
                  <option value="allow">Allow</option>
                  <option value="deny">Deny</option>
                </select>
              </label>
              {actorInput}
              <label>
                Reason (optional)
                <input name="reason" maxLength={500} />
              </label>
              <button disabled={busy} className="primary">
                Save permission
              </button>
            </>
          )}
          {modal === "Access history" &&
            (data?.changes.length ? (
              data.changes.map((g, i) => (
                <div className="entry" key={i}>
                  <b>
                    {g.changed_by} {g.allowed ? "allowed" : "denied"} {g.customer_id}
                  </b>
                  <p>
                    {g.tool_name} · {new Date(g.created_at).toLocaleString()}
                  </p>
                  {g.reason}
                </div>
              ))
            ) : (
              <p>No changes on this version.</p>
            ))}
          {modal === "Tool details" && tool && (
            <>
              <h3>{tool.tool_name}</h3>
              <code>
                {tool.api_method} {tool.api_path}
              </code>
              <p>{tool.effect}</p>
              <b>Confirmation {tool.needs_confirmation ? "required" : "not required"}</b>
              <p>{tool.safe_to_repeat ? "Safe to repeat" : "Repeat protection enabled"}</p>
            </>
          )}
          {modal === "Call details" && call && (
            <>
              <h3>{call.tool_name}</h3>
              <p>{new Date(call.created_at).toLocaleString()}</p>
              <b>Customer · {call.customer_id || "Unknown"}</b>
              <p>Outcome · {call.outcome}</p>
              <p>Application called · {call.app_called ? "Yes" : "No"}</p>
            </>
          )}
          {modal.startsWith("Version ") && version && (
            <>
              <p>
                {version.status} ·{" "}
                {version.published_at ? new Date(version.published_at).toLocaleString() : "Unpublished"}
              </p>
              {draftTools.map((t) => (
                <div className="entry" key={t.tool_name}>
                  <b>{t.tool_name}</b>
                  <p>
                    {t.api_method} {t.api_path} · {t.effect}
                  </p>
                  <p>
                    {t.needs_confirmation ? "Confirmation required" : "No confirmation required"} ·{" "}
                    {t.safe_to_repeat ? "Repeatable" : "Repeat protected"}
                  </p>
                  {slug && (
                    <p>
                      Allowed customers ·{" "}
                      {reviewAccess.data?.access
                        .filter((a) => a.tool_name === t.tool_name && a.allowed)
                        .map((a) => a.customer_id)
                        .join(", ") ||
                        (reviewAccess.isError
                          ? "Failed to load permissions"
                          : reviewAccess.isPending
                            ? "Loading…"
                            : "None")}
                    </p>
                  )}
                  {t.access_review === "pending" && (
                    <span className="badge refused">Access review required</span>
                  )}
                </div>
              ))}
              {version.status === "draft" && stops.length > 0 && (
                <p className="warning">
                  Live now, but not in this version. Publishing takes them away: {stops.join(", ")}.
                </p>
              )}
              {slug && version.status === "draft" && !data?.project.identity_chosen && (
                <ChooseFirst go={() => go("settings")} />
              )}
              {!slug ? (
                <p>This is example data. Open one of your projects to publish or roll back.</p>
              ) : !reviewAccess.isSuccess || reviewAccess.isFetching ? (
                <p>Permissions must load before release actions are available.</p>
              ) : version.status === "draft" || (version.status === "live" && previous) ? (
                <>
                  {actorInput}
                  <label className="flex! items-center">
                    <input type="checkbox" required className="w-auto!" />I reviewed this version and its
                    permissions.
                  </label>
                  {version.status === "live" ? (
                    <>
                      <input type="hidden" name="action" value="rollback" />
                      <button className="primary" disabled={busy}>
                        Roll back to v{previous?.number}
                      </button>
                    </>
                  ) : !version.access_prepared ? (
                    <>
                      <p>
                        Preparation compares this draft with the live version. An unchanged tool keeps its
                        permissions; a new or changed one starts with none.
                      </p>
                      <input type="hidden" name="action" value="prepare" />
                      <button className="primary" disabled={busy}>
                        Prepare access
                      </button>
                    </>
                  ) : draftTools.some((t) => t.access_review === "pending") ? (
                    <>
                      <input type="hidden" name="action" value="confirm" />
                      <select name="tool">
                        {draftTools
                          .filter((t) => t.access_review === "pending")
                          .map((t) => (
                            <option key={t.tool_name}>{t.tool_name}</option>
                          ))}
                      </select>
                      <button className="primary" disabled={busy}>
                        Confirm access review
                      </button>
                    </>
                  ) : (
                    <>
                      <input type="hidden" name="action" value="publish" />
                      <button
                        className="primary"
                        disabled={busy || !draftTools.length || !data?.project.identity_chosen}
                      >
                        Publish v{version.number}
                      </button>
                    </>
                  )}
                </>
              ) : null}
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </form>
      </dialog>
      {message && (
        <div className="toast" role="status">
          <Check size={17} />
          {message}
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
