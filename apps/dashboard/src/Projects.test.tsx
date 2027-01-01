import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type ProjectSettings, Projects, Settings, SettingsView, shortName } from "./Projects";
import { type Connection, ConnectionsView } from "./CustomerLogin";
import { PassGuide } from "./Identity";
import { Proposals } from "./Proposals";

const show = (page: ReactNode, data: [string[], unknown][] = []) => {
  const client = new QueryClient();
  for (const [key, value] of data) client.setQueryData(key, value);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
};
const settings: ProjectSettings = {
  slug: "my-shop",
  name: "My Shop",
  address: "https://api.example.com",
  contact: null,
  policy: "Own orders only.",
  keyName: "APP_KEY_MY_SHOP",
  source: null,
  changed: { by: "sara", at: "2026-01-02T03:04:05.000Z" },
  identity: null,
  identityChosen: null,
  liveIdentity: null,
  issuer: "https://gatehouse.example",
  customerLogin: null,
  loginReturnUrl: "https://sign-in.example/signed-in",
  loginSecretName: "LOGIN_SECRET_MY_SHOP",
};
const nothing = async () => {};
const view = (over: Partial<ProjectSettings> = {}) =>
  show(
    <SettingsView
      settings={{ ...settings, ...over }}
      save={nothing}
      saveIdentity={nothing}
      saveLogin={nothing}
      learn={() => {}}
    />,
  );
const signed = (over = {}) => ({
  type: "signed_token" as const,
  header: "X-Who",
  audience: "shop-7",
  ttlSeconds: 60,
  ...over,
});

it("makes a short name out of the app name", () => {
  expect(shortName("Sara's Shop 2")).toBe("sara-s-shop-2");
  expect(shortName("  Café — Zürich! ")).toBe("cafe-zurich");
  expect(shortName("আমার দোকান")).toBe(""); // so the developer types one
  expect(shortName(`${"a".repeat(39)} b`)).toBe("a".repeat(39)); // cut, and no hyphen at the end
});

describe("the list of projects", () => {
  it("shows each one, whether it is live, and the way to a new one", () => {
    const html = show(<Projects current="helpdesk" open={() => {}} />, [
      [
        ["projects"],
        {
          projects: [
            { slug: "helpdesk", name: "HelpDesk", live: 3 },
            { slug: "my-shop", name: "My Shop", live: null },
          ],
        },
      ],
    ]);
    for (const text of ["HelpDesk", "Version 3 is live · open now", "Nothing published yet", "New project"]) {
      expect(html).toContain(text);
    }
    expect(html.split("open now")).toHaveLength(2);
    expect(show(<Projects open={() => {}} />, [[["projects"], { projects: [] }]])).toContain(
      "no projects yet",
    );
  });
  it("the form for a new one asks for everything except a name, and says who sees it", () => {
    const html = show(<Projects open={() => {}} creating />);
    for (const name of ["name", "slug", "address", "contact", "policy"]) {
      expect(html).toContain(`name="${name}"`);
    }
    expect(html).not.toContain('name="by"');
    expect(html).toContain("It cannot be changed later");
    expect(html).toContain("The AI service reads this");
    expect(html).toContain("Create project");
  });
});

describe("the settings", () => {
  it("start from what is there, and the short name is not among the fields", () => {
    const html = view();
    expect(html).toContain('value="https://api.example.com"');
    expect(html).toContain("Own orders only.");
    expect(html).not.toContain('name="slug"');
    expect(html).toContain("a change counts from the next call");
    expect(html).toContain("Last changed by sara");
  });
  it("name the setting for the key, and say when there is no code", () => {
    const html = view();
    expect(html).toContain("APP_KEY_MY_SHOP");
    expect(html).toContain("Not connected yet");
    const source = { ref: "main", subpath: null, repository: "sara/shop", repositoryId: "7" };
    expect(view({ source })).not.toContain("Not connected");
  });
  it("of the example lead to the developer's own projects", () => {
    const html = show(<Settings slug="" choose={() => {}} learn={() => {}} />);
    expect(html).toContain("This is example data");
    expect(html).not.toContain("<form");
  });
});

it("a project without code says so, instead of asking for a click that cannot work", () => {
  const page = (source: object | null) =>
    show(<Proposals slug="my-shop" />, [
      [["analyses", "my-shop"], { analyses: [], source, worker: null, service: null, agreed: null }],
    ]);
  expect(page(null)).toContain("No code connected yet");
  expect(page(null)).not.toContain("Click Analyze to start");
  expect(page({ ref: "HEAD", subpath: null })).toContain("Click Analyze to start");
});

describe("how the app learns who the customer is", () => {
  it("starts with nothing chosen, and says what that means", () => {
    const html = view();
    expect(html).toContain("You cannot publish before you choose");
    const choices = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
    expect(choices).toHaveLength(2);
    expect(choices.join()).not.toContain("checked");
    expect(choices[1]).toContain("disabled"); // the customer's own token does not work yet
    expect(html).not.toContain('name="appChecks"'); // comes with the choice
  });
  it("shows the choice, and asks again whether the app checks the pass", () => {
    const html = view({ identity: signed(), identityChosen: { by: "tom", at: "2026-01-02T03:04:05.000Z" } });
    expect(html).toContain("in the header X-Who");
    expect(html).toContain("By tom");
    expect(html).toContain('value="shop-7"');
    const tick = html.match(/<input[^>]*name="appChecks"[^>]*>/)?.[0];
    expect(tick).toContain('required=""');
    expect(tick).not.toContain("checked");
    expect(html).not.toContain("Your live version sends");
  });
  it("says when the live version still does something else", () => {
    const live = view({ identity: signed(), liveIdentity: signed({ header: "X-Old" }) });
    expect(live).toContain("Your live version sends");
    expect(live).toContain("X-Old");
    expect(view({ identity: signed(), liveIdentity: signed() })).not.toContain("Your live version sends");
  });
  it("the page for checking the pass uses the project's own values", () => {
    const own = show(<PassGuide slug="my-shop" settings={{ ...settings, identity: signed() }} />);
    for (const text of ["X-Who", "x-who", "shop-7", "https://gatehouse.example", "APP_KEY_MY_SHOP"]) {
      expect(own).toContain(text);
    }
    const usual = show(<PassGuide slug="my-shop" settings={settings} />);
    expect(usual).toContain("Nothing is chosen for this project yet");
    expect(usual).toContain("X-Platform-Identity");
    expect(show(<PassGuide slug="my-shop" />)).toContain("This is an example");
  });
});

describe("the customers' sign-in", () => {
  it("says what to enter at the login, and never asks for the secret", () => {
    const none = view();
    expect(none).toContain("no customer can connect an assistant");
    expect(none).toContain("Nothing is entered yet");
    expect(none).toContain("https://sign-in.example/signed-in");
    expect(none).toContain("LOGIN_SECRET_MY_SHOP");
    expect(none).toContain("must never change or be reused");
    expect(none).not.toMatch(/<input[^>]*name="[^"]*secret/i);
    expect(none).not.toContain("A change ends every connected assistant");
    expect(none).toMatch(/name="idField"[^>]*value="sub"/);
  });
  it("shows what is entered, and warns before a change", () => {
    const login = { issuer: "https://login.shop.example", clientId: "gate-7", idField: "customer_no" };
    const some = view({ customerLogin: login });
    for (const v of Object.values(login)) expect(some).toContain(`value="${v}"`);
    expect(some).toContain("A change ends every connected assistant");
    expect(some).not.toContain("no customer can connect an assistant");
  });
  const connection = (over: Partial<Connection>): Connection => ({
    id: "1",
    customerId: "alice",
    assistant: "Claude Code",
    vouchedBy: null,
    since: "2026-09-01T10:00:00Z",
    lastUsed: "2026-09-01T11:00:00Z",
    ...over,
  });
  const list = (connections?: Connection[], search = "", problem?: string) =>
    show(
      <ConnectionsView
        connections={connections}
        problem={problem}
        search={search}
        busy={false}
        end={() => {}}
      />,
    );
  it("lists the connected assistants, with who vouches for a name", () => {
    const both = list([connection({}), connection({ id: "2", customerId: "bob", vouchedBy: "claude.ai" })]);
    expect(both).toContain("Claude Code (its own claim)");
    expect(both).toContain("Claude Code (claude.ai)");
    expect(both).toContain("End the connection of alice with Claude Code");
    expect(both).not.toContain("Yes, end it"); // asked first
    const bob = list([connection({}), connection({ id: "2", customerId: "bob" })], "BOB");
    expect(bob).toContain("<b>bob</b>");
    expect(bob).not.toContain("<b>alice</b>");
    expect(list([connection({ assistant: "" })])).toContain("An assistant without a name");
  });
  it("tells none, no match, and not known apart", () => {
    expect(list([])).toContain("None yet.");
    expect(list([connection({})], "zoe")).toContain("No customer or assistant matches");
    expect(list()).toContain("Loading");
    const failed = list(undefined, "", "It broke.");
    expect(failed).toContain("It broke.");
    expect(failed).not.toMatch(/None yet|Loading/);
  });
});
