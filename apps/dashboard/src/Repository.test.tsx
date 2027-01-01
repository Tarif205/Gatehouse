import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Analyze } from "./Analyze";
import type { Analysis, Setup } from "./analyses";
import { AnalysisView } from "./Proposals";
import { type CodeSource, connectProblem, GithubForm, type GithubState, Repository } from "./Repository";
import savedRun from "./saved-run.json";

const nothing = async () => {};
const page = (node: React.ReactNode, github?: GithubState) => {
  const client = new QueryClient();
  if (github) client.setQueryData(["github", "shop"], github);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};
const REPO = { id: "7", fullName: "sara/shop", defaultBranch: "main", private: true };
const ready = (repositories = [REPO]): GithubState => ({
  state: "ready",
  login: "sara-gh",
  name: "My Gatehouse",
  accessUrl: "https://github.com/apps/mine/installations/new",
  repositories,
});
const connected: CodeSource = {
  ref: "main",
  subpath: "apps/api",
  repository: "sara/shop",
  repositoryId: "7",
};
const form = (github: GithubState, source: CodeSource | null = null) =>
  page(
    <GithubForm
      slug="shop"
      github={github}
      source={source}
      again={nothing}
      connect={nothing}
      disconnect={nothing}
      forget={nothing}
    />,
  );

it("without a GitHub App, says how to make one that can only read", () => {
  const html = page(<Repository slug="shop" source={null} />, { state: "none" });
  for (const text of [
    "https://github.com/settings/apps/new",
    "Read-only",
    "pnpm github:key",
    "pnpm github:secret",
    "/auth/github/callback",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain("<form");
});

it("without the client secret, says what to add to the GitHub App", () => {
  const html = form({ state: "no-secret" });
  for (const text of [
    "/auth/github/callback",
    "/auth/github/connect",
    "Redirect on update",
    "github:secret",
  ]) {
    expect(html).toContain(text);
  }
  expect(html).not.toContain("<form");
});

it("has a button to connect an account, for this project", () => {
  const html = form({ state: "not-connected" });
  expect(html).toContain('href="/auth/github/connect?project=shop"');
  expect(html).toContain("Connect GitHub");
  expect(html).not.toContain("Disconnect");
  expect(html).not.toContain("<form");
  const before = form({ state: "not-connected" }, connected);
  expect(before).toContain("cannot read this repository now");
  expect(before).toContain("Disconnect");
});

it("shows whose account it is, and how to refresh, change or forget it", () => {
  for (const html of [form(ready()), form(ready([]))]) {
    expect(html).toContain("<b>sara-gh</b>");
    expect(html).toContain('href="/auth/github/connect?project=shop"');
    expect(html).toContain('href="/auth/github/connect?project=shop&amp;switch=1"');
    expect(html).toContain("Forget it");
  }
});

it("says at once when the code of a connected project cannot be read, and not otherwise", () => {
  const html = page(<Repository slug="shop" source={connected} />, { state: "not-connected" });
  expect(html).toContain("Connect GitHub");
  expect(html).not.toContain("Change or disconnect");
  const unfinished = page(<Repository slug="shop" source={connected} />, { state: "no-secret" });
  expect(unfinished).toContain("pnpm github:secret");
  const fine = page(<Repository slug="shop" source={connected} />, ready());
  expect(fine).toContain("Change or disconnect");
  expect(fine).not.toContain("<form");
});

it("says why somebody is back from GitHub without a connection", () => {
  expect(connectProblem("?project=shop")).toBe("");
  expect(connectProblem("?github=refused")).toContain("did not authorize");
  expect(connectProblem("?github=failed")).toContain("did not work");
});

it("with a problem, says what it is and offers to try again", () => {
  const html = form({ state: "problem", problem: "GitHub cannot be reached right now." });
  expect(html).toContain("GitHub cannot be reached right now.");
  expect(html).toContain("Try again");
  expect(html).not.toContain("<form");
});

it("with no repository allowed yet, leads to GitHub to choose one", () => {
  const html = form(ready([]));
  expect(html).toContain("no access yet to a repository where you are an admin");
  expect(html).toContain("https://github.com/apps/mine/installations/new");
  expect(html).not.toContain("<form");
});

it("offers the allowed repositories, and one to choose", () => {
  const html = form(ready());
  expect(html).toContain('<option value="7">sara/shop (private)</option>');
  for (const name of ["repositoryId", "branch", "folder"]) expect(html).toContain(`name="${name}"`);
  expect(html).toContain(">Connect<");
  expect(html).not.toContain("Disconnect");
  expect(html).not.toContain("another repository");
});

it("shows what is connected, and that it is only read", () => {
  const html = page(<Repository slug="shop" source={connected} />);
  expect(html).toContain("sara/shop");
  expect(html).toContain("apps/api");
  expect(html).toContain("can only read it");
  expect(html).toContain("Change or disconnect");
  expect(form(ready(), connected)).toContain("Disconnect");
});

it("starts from what is connected, or from no choice when access to that was taken away", () => {
  expect(form(ready(), connected)).toContain('<option value="7" selected="">');
  expect(form(ready(), { ...connected, repositoryId: "8" })).toContain('<option value="" selected="">');
});

it("does not offer GitHub to a project that reads this computer", () => {
  const html = page(
    <Repository slug="shop" source={{ ref: "HEAD", subpath: "x", repository: null, repositoryId: null }} />,
  );
  expect(html).toContain("Read from this computer");
  expect(html).not.toContain("<button");
});

it("the analysis dialog and the agreement name the repository", () => {
  const setup: Setup = {
    source: connected,
    worker: { modelId: "m", modelGrade: "demo" },
    service: { name: "FreeAI", notice: ["Code goes to FreeAI."] },
    agreed: null,
  };
  const dialog = (over: Partial<Setup>) =>
    page(<Analyze slug="shop" setup={{ ...setup, ...over }} busy={false} started={nothing} />);
  expect(dialog({})).toContain("<b>sara/shop</b> on GitHub");
  expect(dialog({})).toContain("I agree that the code of sara/shop may be sent to FreeAI");
  const agreed = { service: "FreeAI", by: "Sara", at: "2026-12-29T10:00:00Z" };
  expect(dialog({ agreed })).toContain("the code of sara/shop may be sent to FreeAI");
  const local = { ref: "HEAD", subpath: null, repository: null, repositoryId: null };
  expect(dialog({ source: local })).toContain("this app’s code may be sent to FreeAI");
  expect(dialog({ source: local })).toContain("as last committed");
});

it("an analysis names the repository it read", () => {
  const a = { ...(savedRun.analysis as Analysis), sourceSubpath: null, sourceRepository: "sara/shop" };
  expect(page(<AnalysisView analysis={a} />)).toContain("Read sara/shop, the whole repository");
});
