import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type ProjectSettings, Projects, Settings, SettingsView, shortName } from "./Projects";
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
};
const nothing = async () => {};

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
  it("the form for a new one asks for everything, and says who sees it", () => {
    const html = show(<Projects open={() => {}} creating />);
    for (const name of ["name", "slug", "address", "contact", "policy", "by"]) {
      expect(html).toContain(`name="${name}"`);
    }
    expect(html).toContain("It cannot be changed later");
    expect(html).toContain("The AI service reads this");
    expect(html).toContain("Create project");
  });
});

describe("the settings", () => {
  it("start from what is there, and the short name is not among the fields", () => {
    const html = show(<SettingsView settings={settings} save={nothing} />);
    expect(html).toContain('value="https://api.example.com"');
    expect(html).toContain("Own orders only.");
    expect(html).not.toContain('name="slug"');
    expect(html).toContain("a change counts from the next call");
    expect(html).toContain("Last changed by sara");
  });
  it("name the setting for the key, and say when there is no code", () => {
    const html = show(<SettingsView settings={settings} save={nothing} />);
    expect(html).toContain("APP_KEY_MY_SHOP");
    expect(html).toContain("Not connected yet");
    const source = { ref: "main", subpath: null, repository: "sara/shop", repositoryId: "7" };
    expect(show(<SettingsView settings={{ ...settings, source }} save={nothing} />)).not.toContain(
      "Not connected",
    );
  });
  it("of the example lead to the developer's own projects", () => {
    const html = show(<Settings slug="" choose={() => {}} />);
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
