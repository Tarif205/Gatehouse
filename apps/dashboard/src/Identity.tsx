import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useState } from "react";
import { api } from "./data";
import { CHECK_THE_OWNER, checkThePass, PASS_DEFAULTS } from "./pass-example";
import type { ProjectSettings } from "./Projects";
import type { Identity } from "./review";

type Facts = Pick<ProjectSettings, "slug" | "identity" | "identityChosen" | "liveIdentity">;
const signed = (i: Identity | null) => (i?.type === "signed_token" ? i : null);
const words = (i: Identity) =>
  i.type === "signed_token"
    ? `a pass signed by Gatehouse, in the header ${i.header}, for "${i.audience}"`
    : i.type === "forwarded_token"
      ? `the customer’s own token, in the header ${i.header}`
      : `the plain header ${i.name}`;

/** How the app learns who the customer is. It starts with nothing chosen, and nothing is published before. */
export function IdentityChoice({
  settings: s,
  save,
  learn,
}: {
  settings: Facts;
  save: (body: Record<string, unknown>) => Promise<unknown>;
  /** To the page that explains how to check the pass. */
  learn: () => void;
}) {
  const [kind, setKind] = useState(signed(s.identity) ? "signed_token" : "");
  const send = useMutation({
    mutationFn: (form: FormData) => {
      const text = (name: string) => String(form.get(name) ?? "").trim();
      return save({
        ...(form.has("type") && { type: text("type") }),
        header: text("header"),
        audience: text("audience"),
        appChecks: form.has("appChecks"),
        by: text("by"),
      });
    },
  });
  const isLive = s.liveIdentity && s.identity && words(s.liveIdentity) === words(s.identity);
  return (
    <section className="card" id="identity">
      <h3>How your app learns who the customer is</h3>
      {s.identity ? (
        <p>
          Chosen: {words(s.identity)}.
          {s.identityChosen &&
            ` By ${s.identityChosen.by}, ${new Date(s.identityChosen.at).toLocaleString()}.`}
        </p>
      ) : (
        <p className="warning">Nothing is chosen yet. You cannot publish before you choose.</p>
      )}
      {s.liveIdentity && !isLive && (
        <p>
          Your live version sends {words(s.liveIdentity)}. It keeps doing that until you publish another
          version.
        </p>
      )}
      <form
        className="projectForm"
        onSubmit={(e) => {
          e.preventDefault();
          send.mutate(new FormData(e.currentTarget));
        }}
      >
        <label className="tick">
          <input
            type="radio"
            name="type"
            value="signed_token"
            required
            checked={kind === "signed_token"}
            onChange={() => setKind("signed_token")}
          />
          <span>
            <b>A pass signed by Gatehouse</b> (recommended). It says who the customer is, for one minute. Your
            app checks the signature, so nobody can fake it.
          </span>
        </label>
        <label className="tick">
          <input type="radio" name="type" value="forwarded_token" disabled />
          <span>
            <b>The customer’s own token, passed on.</b> Not possible yet: it needs your customers’ real
            sign-in.
          </span>
        </label>
        <button type="button" className="text" onClick={learn}>
          How your app checks the pass
        </button>
        {kind && (
          <>
            <div className="pair">
              <label>
                Header
                <input
                  name="header"
                  required
                  maxLength={64}
                  defaultValue={signed(s.identity)?.header ?? PASS_DEFAULTS.header}
                />
              </label>
              <label>
                Name of your app in the pass
                <input
                  name="audience"
                  required
                  maxLength={100}
                  defaultValue={signed(s.identity)?.audience ?? s.slug}
                />
              </label>
            </div>
            <label className="tick">
              <input type="checkbox" name="appChecks" required />
              <span>
                I made sure that my app checks this pass on every call, and refuses the call without a valid
                one.
              </span>
            </label>
            <label>
              Your name
              <input name="by" required maxLength={100} placeholder="Recorded with the choice" />
            </label>
            {send.isError && <p role="alert">{send.error.message}</p>}
            {send.isSuccess && <p role="status">Saved. It counts from the next version you publish.</p>}
            <button className="primary" disabled={send.isPending}>
              Save this choice
            </button>
          </>
        )}
      </form>
    </section>
  );
}

/** Said wherever somebody is on the way to publishing. */
export function ChooseFirst({ go }: { go?: () => void }) {
  return (
    <p className="warning">
      Before you can publish, choose how your app learns who the customer is.{" "}
      <button type="button" className="text" onClick={go}>
        Choose in Project settings
      </button>
    </p>
  );
}

/** The page for the developer who has to change the app. */
export function CheckThePass({ slug }: { slug: string }) {
  const client = useQueryClient();
  const settings = useQuery<ProjectSettings>(
    { queryKey: ["settings", slug], queryFn: () => api(slug, "settings"), enabled: !!slug, retry: false },
    client,
  );
  if (slug && settings.isPending) return <p>Loading…</p>;
  if (slug && !settings.data) return <p role="alert">{settings.error?.message}</p>;
  return <PassGuide slug={slug || "my-shop"} settings={settings.data} />;
}

export function PassGuide({
  slug,
  settings,
}: {
  slug: string;
  settings?: Pick<ProjectSettings, "identity" | "issuer" | "keyName">;
}) {
  const chosen = signed(settings?.identity ?? null);
  const facts = {
    header: chosen?.header ?? PASS_DEFAULTS.header,
    audience: chosen?.audience ?? slug,
    issuer: settings?.issuer ?? PASS_DEFAULTS.issuer,
    keys: PASS_DEFAULTS.keys,
  };
  return (
    <>
      <section className="card guide">
        <h3>What your app gets</h3>
        <p>
          With every call, Gatehouse sends a pass in the header <code>{facts.header}</code>. It is a signed
          text (a JWT) that says who the customer is. It is made new for each call and ends after one minute.
        </p>
        {!chosen && (
          <p>
            <small>
              {settings
                ? "Nothing is chosen for this project yet, so this page shows the usual values."
                : "This is an example. Open one of your projects to see its own values here."}
            </small>
          </p>
        )}
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>In the pass</th>
                <th>What your app must check</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>The signature</td>
                <td>
                  It was made with Gatehouse’s key (EdDSA). The public key is at <code>{facts.keys}</code>
                </td>
              </tr>
              <tr>
                <td className="code">iss</td>
                <td>
                  It is exactly <code>{facts.issuer}</code>
                </td>
              </tr>
              <tr>
                <td className="code">aud</td>
                <td>
                  It is exactly <code>{facts.audience}</code>, so a pass for another app does not work in
                  yours
                </td>
              </tr>
              <tr>
                <td className="code">exp</td>
                <td>The time is not over</td>
              </tr>
              <tr>
                <td className="code">sub</td>
                <td>
                  This is the customer’s ID. Use only this one, never an ID from the address or the body
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>If one of these is wrong or the pass is missing, refuse the call.</p>
      </section>
      <Sample title="1. Check the pass" code={checkThePass(facts)}>
        For Node, for example with Express. Install the library first: <code>npm install jose</code>. Other
        languages have JWT libraries that check the same things.
      </Sample>
      <Sample title="2. Check whose data it is" code={CHECK_THE_OWNER}>
        The pass says who is asking. Only your app knows what belongs to whom, so it must compare the two each
        time, also when Gatehouse filled in the customer’s ID in the address.
      </Sample>
      <section className="card guide">
        <h3>Good to know</h3>
        <p>
          Gatehouse also sends your app’s key, as <code>Authorization: Bearer …</code>
          {settings && (
            <>
              . It is the value of <code>{settings.keyName}</code>
            </>
          )}
          . The key says that the call comes from Gatehouse. It does not say who the customer is.
        </p>
        <p>
          The address of the public key works on this computer only. An app on the internet cannot reach it
          until Gatehouse has a public address.
        </p>
      </section>
    </>
  );
}

function Sample({ title, code, children }: { title: string; code: string; children: React.ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <section className="card">
      <div className="line">
        <h3>{title}</h3>
        <button
          className="secondary"
          onClick={async () => {
            await navigator.clipboard.writeText(code).then(
              () => setCopied(true),
              () => {},
            );
          }}
        >
          <Copy size={14} /> {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <p>{children}</p>
      <pre className="sample">{code}</pre>
    </section>
  );
}
