import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, LogIn, MessageCircle, Send, Sparkles, Wrench } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { DEMO_LABEL, inputs } from "./analyses";
import {
  type AssistantTool,
  assistant,
  type DemoCustomer,
  type DemoState,
  isBuiltIn,
  type Question,
  rows,
  type Step,
  toArgs,
  verdict,
} from "./assistants";

const NAMES: Record<string, string> = { alice: "Alice", bob: "Bob" };
const nameOf = (id: string) => NAMES[id] ?? id;

/** Why the person is back from signing in and nobody is signed in. */
export const signInProblem = (search: string) => {
  const problem = new URLSearchParams(search).get("problem");
  if (problem === "unavailable") {
    return "The customers’ sign-in does not answer. Start everything with: pnpm start:demo";
  }
  return problem ? "Nobody was signed in. Please try again." : "";
};

/** Two customers side by side, using the tools that are live right now. */
export function Customers({ slug }: { slug: string }) {
  const client = useQueryClient();
  const state = useQuery<DemoState>({
    queryKey: ["demo-state", slug],
    queryFn: () => assistant("state?app=" + encodeURIComponent(slug)),
    enabled: !!slug,
    retry: false,
    refetchInterval: 5000, // so access that was just taken away shows by itself
  });
  if (!slug) {
    return (
      <section className="card">
        <h3>This page needs the local demo</h3>
        <p>
          Here two customers sign in and use the published tools side by side. Every call is real, so it works
          only where the tool runtime runs. Start it with <code>pnpm start:demo</code>, then click “Example
          data” at the top and choose HelpDesk.
        </p>
      </section>
    );
  }
  if (state.isPending) return <p>Loading the customers…</p>;
  if (!state.data) {
    return (
      <section className="card">
        <h3>Couldn’t reach the demo assistants</h3>
        <p>{state.error.message}</p>
        <button className="primary" onClick={() => state.refetch()}>
          Retry
        </button>
      </section>
    );
  }
  return (
    <CustomersView
      state={state.data}
      slug={slug}
      changed={() => {
        void state.refetch();
        void client.invalidateQueries({ queryKey: ["dashboard", slug] });
      }}
    />
  );
}

export function CustomersView({
  state,
  slug,
  changed,
}: {
  state: DemoState;
  slug: string;
  changed: () => void;
}) {
  // One list for both, so that a tool only one may use can still be tried as the other.
  const real = state.customers.flatMap((c) => c.tools.filter((t) => !isBuiltIn(t)));
  const all = [...new Map(real.map((t) => [t.name, t])).values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return (
    <>
      <div className="demoStrip" role="note">
        <span className="badge warning demoLabel">{DEMO_LABEL}</span>
        <small>
          {state.model
            ? `The assistants are simulated: ${state.model}, a free AI model, or no AI at all when you pick a tool. `
            : "The assistants are simulated and no AI is involved: you pick the tool. "}
          The sign-in, the tools, the permission checks, the confirmation and the records are the real ones.
        </small>
      </div>
      {all.length === 0 && state.customers.some((c) => c.id) && (
        <section className="card">
          <h3>No tool to use yet</h3>
          <p>
            Nobody who is signed in here may use a live tool. Publish a version, then give them access on
            Access control.
          </p>
        </section>
      )}
      <div className="customers">
        {state.customers.map((c, i) =>
          c.id ? (
            <Customer
              key={c.slot + c.id}
              slot={c.slot}
              id={c.id}
              all={all}
              builtIn={c.tools.find(isBuiltIn)}
              allowed={new Set(c.tools.map((t) => t.name))}
              model={state.model}
              slug={slug}
              changed={changed}
            />
          ) : (
            <NotSignedIn key={c.slot} slot={c.slot} number={i + 1} slug={slug} />
          ),
        )}
      </div>
      <small>
        Give or take away access on the Access control page: it counts from the next call. Every call is
        listed on the Activity page.
      </small>
    </>
  );
}

function NotSignedIn({ slot, number, slug }: { slot: DemoCustomer["slot"]; number: number; slug: string }) {
  return (
    <section className="card customer" aria-label={`Customer ${number}`}>
      <h3>Customer {number}</h3>
      <p>
        Nobody is signed in here. A customer signs in on the app’s own login page, as with any AI assistant.
        {slug === "helpdesk" &&
          ` For HelpDesk use ${number === 1 ? "alice" : "bob"}. The password is ${number === 1 ? "ALICE" : "BOB"}_PASSWORD in .env. If the other name is filled in already, click the round arrow next to it first.`}
      </p>
      <a className="button primary" href={`/demo/sign-in?${new URLSearchParams({ app: slug, slot })}`}>
        <LogIn size={16} /> Sign in as customer {number}
      </a>
    </section>
  );
}

type Line =
  | { kind: "said"; who: "customer" | "assistant"; text: string }
  | { kind: "step"; step: Step; answered?: string }
  | { kind: "problem"; text: string };

function Customer({
  slot,
  id,
  all,
  builtIn,
  allowed,
  model,
  slug,
  changed,
}: {
  slot: string;
  id: string;
  all: AssistantTool[];
  /** Listed for a customer who may use nothing. */
  builtIn?: AssistantTool;
  allowed: Set<string>;
  model: string | null;
  slug: string;
  changed: () => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string>();
  const log = useRef<HTMLDivElement>(null);
  const tool = all.find((t) => t.name === picked);
  const who = nameOf(id);
  const add = (...more: Line[]) => setLines((before) => [...before, ...more]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolls when a line is added
  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [lines, busy]);

  async function attempt(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      add({ kind: "problem", text: (err as Error).message });
    } finally {
      setBusy(false);
      changed();
    }
  }
  const call = (tool: string, args: Record<string, unknown>) =>
    attempt(async () => {
      add({
        kind: "step",
        step: await assistant<Step>("call", { app: slug, slot, tool, args }),
      });
    });
  const ask = (message: string) => {
    add({ kind: "said", who: "customer", text: message });
    return attempt(async () => {
      const { steps, text } = await assistant<{ steps: Step[]; text: string | null }>("ask", {
        app: slug,
        slot,
        message,
      });
      add(...steps.map((step): Line => ({ kind: "step", step })));
      if (text) add({ kind: "said", who: "assistant", text });
    });
  };
  const answer = (at: number, step: Step, question: Question, option: Question["options"][number]) =>
    attempt(async () => {
      setLines((before) =>
        before.map((l, i) => (i === at && l.kind === "step" ? { ...l, answered: option.label } : l)),
      );
      // A no is final here. Sending it would only make the runtime ask the same thing again.
      if (!option.content) return add({ kind: "said", who: "assistant", text: "Fine. Nothing was done." });
      add({
        kind: "step",
        step: await assistant<Step>("call", {
          app: slug,
          slot,
          tool: step.tool,
          args: step.args,
          chosenBy: step.chosenBy,
          answer: { key: question.key, state: question.state, content: option.content },
        }),
      });
    });

  return (
    <section className="card customer" aria-label={who}>
      <div className="line">
        <h3>
          <span className="avatar">{who[0]}</span>
          {who}
        </h3>
        <small>
          may use {all.filter((t) => allowed.has(t.name)).length} of {all.length}{" "}
          {all.length === 1 ? "tool" : "tools"}{" "}
          <button
            type="button"
            className="text"
            disabled={busy}
            aria-label={`Sign ${who} out`}
            onClick={() =>
              void attempt(async () => {
                await assistant("sign-out", { app: slug, slot });
              })
            }
          >
            Sign out
          </button>
        </small>
      </div>
      <div className="log" ref={log} role="log" aria-label={`What happened for ${who}`}>
        {lines.length === 0 && <p>Nothing yet. Pick a tool below{model && ", or write a message"}.</p>}
        {lines.map((l, i) => (
          <LineView
            // Lines are only ever added at the end.
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            key={i}
            line={l}
            busy={busy}
            answer={(question, option) => l.kind === "step" && answer(i, l.step, question, option)}
          />
        ))}
        {busy && <p>Working…</p>}
      </div>
      {builtIn && (
        <p>
          {who} may use nothing yet, so an assistant sees only <code>{builtIn.name}</code>. It is Gatehouse’s
          own and tells {who} whom to ask for access.
        </p>
      )}
      <div className="picks">
        {builtIn && (
          <button className="secondary" disabled={busy} onClick={() => void call(builtIn.name, {})}>
            <MessageCircle size={14} />
            {builtIn.name}
          </button>
        )}
        {all.map((t) => (
          <button
            key={t.name}
            className="secondary"
            aria-pressed={picked === t.name}
            title={
              allowed.has(t.name) ? t.description : `${who} has no access. Try it anyway: it is refused.`
            }
            onClick={() => setPicked(picked === t.name ? undefined : t.name)}
          >
            {allowed.has(t.name) ? <Wrench size={14} /> : <Lock size={14} />}
            {t.name}
          </button>
        ))}
      </div>
      {tool && (
        <ToolForm
          key={tool.name}
          tool={tool}
          who={who}
          allowed={allowed.has(tool.name)}
          busy={busy}
          send={(args) => {
            setPicked(undefined);
            void call(tool.name, args);
          }}
        />
      )}
      {model && !tool && (
        <form
          className="ask"
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const message = String(new FormData(form).get("message") ?? "").trim();
            if (!message) return;
            form.reset();
            void ask(message);
          }}
        >
          <input
            name="message"
            maxLength={500}
            autoComplete="off"
            aria-label={`Message from ${who}`}
            placeholder={`Write as ${who}, in your own words`}
          />
          <button className="primary" aria-label="Send" disabled={busy}>
            <Send size={16} />
          </button>
        </form>
      )}
    </section>
  );
}

/** The inputs of one tool, whatever tool it is. */
export function ToolForm({
  tool,
  who,
  allowed,
  busy,
  send,
}: {
  tool: AssistantTool;
  who: string;
  allowed: boolean;
  busy: boolean;
  send: (args: Record<string, unknown>) => void;
}) {
  const fields = inputs(tool.inputSchema).usable;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        send(toArgs(fields, new FormData(e.currentTarget)));
      }}
    >
      {!allowed && (
        <p>
          {who} has no access to this tool. An assistant would not even see it. You can try to call it anyway.
        </p>
      )}
      {fields.map((f) => (
        <label key={f.name}>
          {f.name}
          {!f.required && " (optional)"}
          <input name={"arg:" + f.name} autoComplete="off" />
        </label>
      ))}
      <button className="primary" disabled={busy}>
        Call {tool.name} as {who}
      </button>
    </form>
  );
}

export function LineView({
  line: l,
  busy,
  answer,
}: {
  line: Line;
  busy: boolean;
  answer: (question: Question, option: Question["options"][number]) => void;
}) {
  if (l.kind === "said") return <p className={l.who === "customer" ? "said mine" : "said"}>{l.text}</p>;
  if (l.kind === "problem") return <p role="alert">{l.text}</p>;
  const { step, answered } = l;
  const { label, tone } = verdict(step);
  const given = Object.entries(step.args)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  return (
    <div className="step">
      <div className="line">
        <code>{step.tool}</code>
        <span className={`badge ${answered ? "" : tone}`}>{answered ? `Answered: ${answered}` : label}</span>
      </div>
      {given && <small>{given}</small>}
      {step.question ? (
        <>
          <p className="asks">{step.question.message}</p>
          {!answered && (
            <div className="picks">
              {step.question.options.map((o, i) => (
                <button
                  key={o.label}
                  className={i === 0 && o.content ? "primary" : "secondary"}
                  disabled={busy}
                  onClick={() => step.question && answer(step.question, o)}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <Answer text={step.text} />
      )}
      <small>
        {step.chosenBy ? (
          <>
            <Sparkles size={12} /> Chosen by {step.chosenBy} ({DEMO_LABEL}).
          </>
        ) : (
          "Picked by hand, no AI."
        )}{" "}
        {step.recorded && `The app was ${step.recorded.appCalled ? "" : "not "}contacted.`}
      </small>
    </div>
  );
}

function Answer({ text }: { text: string }): ReactNode {
  const list = rows(text);
  if (!list) return <p>{text}</p>;
  if (list.length === 0) return <p>The list is empty.</p>;
  return (
    <ul>
      {list.map((record) => (
        <li key={JSON.stringify(record)}>
          {record.map(([k, v]) => (
            <span key={k}>
              <i>{k}</i> {v}
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}
