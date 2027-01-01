/** The pages a customer sees here. There is no field for a password, and no script. */
import type { ServerResponse } from "node:http";

const safe = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A name that somebody else chose, made safe to show: short, on one line, and in one direction. */
export const shownName = (name: unknown): string => {
  const text = String(name ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
};

export function sendPage(
  res: ServerResponse,
  status: number,
  o: { title: string; body: string /** Where a form may lead in the end. */; to?: string[] },
) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // Not "no-referrer": then a browser does not say that our own form was sent from our own page.
    "referrer-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      // A login may lead on to another one, such as a company's. Browsers check each step of the way.
      `form-action 'self' https: ${(o.to ?? []).join(" ")}`.trim(),
    ].join("; "),
  });
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safe(o.title)}</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1114;color:#e8f0f2;font:16px/1.5 system-ui,sans-serif}
main{box-sizing:border-box;width:min(440px,100%);padding:28px}
h1{font-size:24px;line-height:1.25;margin:0 0 16px;overflow-wrap:anywhere}
p,li{color:#a9b9be}b{color:#e8f0f2;overflow-wrap:anywhere}ul{padding-left:20px}
.note{border:1px solid #6b4a24;background:#2c2015;color:#f4c690;border-radius:8px;padding:10px 14px}
form{display:flex;gap:10px;margin-top:22px}
button{flex:1;font:inherit;font-weight:600;padding:11px;border-radius:8px;border:1px solid #33444b;background:#131c20;color:#e8f0f2;cursor:pointer}
button.yes{background:#3ce6c4;border-color:#3ce6c4;color:#06211b}button:focus-visible{outline:3px solid #fff}
small{color:#8298a0}</style></head><body><main>${o.body}</main></body></html>`);
}

export function askPage(o: {
  appName: string;
  assistant: string;
  /** The website that vouches for the name, or null when nobody does. */
  vouched: string | null;
  /** Where the answer goes, in words. */
  goesTo: string;
  uid: string;
}): string {
  const [app, assistant] = [safe(o.appName), safe(o.assistant)];
  return `<h1>${assistant} wants to use ${app} for you</h1>
<p>If you allow it, ${assistant} can use the tools that ${app} has given you, as you.</p>
<ul><li>Next, you sign in on <b>${app}</b>’s own page. Gatehouse never sees your password.</li>
<li>The answer goes to <b>${safe(o.goesTo)}</b>.</li>
<li>${
    o.vouched
      ? `<b>${safe(o.vouched)}</b> says that this is its assistant.`
      : `The assistant chose its name itself. Nobody checked it.`
  }</li></ul>
<p class="note">Allow this only if you started it yourself just now.</p>
<form method="post" action="/interaction/${safe(o.uid)}/answer">
<button name="answer" value="no">Don’t allow</button><button class="yes" name="answer" value="yes">Allow</button>
</form>`;
}

export const sorryPage = (title: string, text: string) => `<h1>${safe(title)}</h1><p>${safe(text)}</p>`;
