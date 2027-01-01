/**
 * Slice 16: where an import leads to, by the shortcuts of a tsconfig.json and of those it extends.
 *
 * What these tests prove:
 *   - what a tsconfig.json does not say itself is taken from the ones it extends, and the last of them wins
 *   - a path counts from the file it is written in, or from the `baseUrl` that is used there
 *   - one that is not there, that was left out for safety or that extends itself stops nothing
 *   - a name that is only a nickname for the app's own code is never taken for a package
 */
import { describe, expect, it } from "vitest";
import type { EvidenceFile } from "../src/analyse.js";
import { Modules } from "../src/modules.js";

const file = (path: string, text?: string): EvidenceFile => ({
  path,
  ...(text !== undefined && { text }),
  bytes: 1,
  scan: text === undefined ? "excluded" : "clean",
  untrusted: true,
});
const config = (options: object, extend?: string | string[]) =>
  JSON.stringify({ ...(extend && { extends: extend }), compilerOptions: options });
const to = (folder: string) => ({ paths: { "@/*": [`${folder}/*`] } });
/** In each of these folders there is an `x.ts`, so where an import leads to says which one was meant. */
const TARGETS = ["src", "lib", "config/src", "lib/src"].map((folder) => file(`${folder}/x.ts`, "export {};"));

describe("a tsconfig.json that extends another", () => {
  it.each<[string, Record<string, string | undefined>, string, string | undefined]>([
    [
      "has the shortcuts of that one, also when `.json` is left out",
      { "tsconfig.json": config({}, "./base"), "base.json": config(to("./src")) },
      "@/x",
      "src/x.ts",
    ],
    [
      "has its own instead, when it says any",
      { "tsconfig.json": config(to("./src"), "./base.json"), "base.json": config(to("./lib")) },
      "@/x",
      "src/x.ts",
    ],
    [
      "has those of the last one that has any",
      {
        "tsconfig.json": config({}, ["./a.json", "./b.json", "./c.json"]),
        "a.json": config(to("./lib")),
        "b.json": config(to("./src")),
        "c.json": config({}),
      },
      "@/x",
      "src/x.ts",
    ],
    [
      "has the base of the last one that has any",
      {
        "tsconfig.json": config({}, ["./a.json", "./b.json", "./c.json"]),
        "a.json": config({ baseUrl: "./lib" }),
        "b.json": config({ baseUrl: "./src" }),
        "c.json": config({}),
      },
      "x",
      "src/x.ts",
    ],
    [
      "takes a path from the folder it is written in",
      { "tsconfig.json": config({}, "./config/base.json"), "config/base.json": config(to("./src")) },
      "@/x",
      "config/src/x.ts",
    ],
    [
      "takes it from its own base, when it has one",
      {
        "tsconfig.json": config({ baseUrl: "./lib" }, "./config/base.json"),
        "config/base.json": config(to("./src")),
      },
      "@/x",
      "lib/src/x.ts",
    ],
    [
      "finds the other one from where it is itself",
      { "app/tsconfig.json": config({}, "../base.json"), "base.json": config(to("./src")) },
      "@/x",
      "src/x.ts",
    ],
    [
      "does not take a package for a folder of the app with that name",
      { "tsconfig.json": config({}, "config/base.json"), "config/base.json": config(to("./src")) },
      "@/x",
      undefined,
    ],
    [
      "comes to an end when they extend each other",
      { "tsconfig.json": config({}, "./b.json"), "b.json": config(to("./src"), "./tsconfig.json") },
      "@/x",
      "src/x.ts",
    ],
    [
      "does without one that is not there, and one that was left out for safety",
      {
        "tsconfig.json": config({ baseUrl: "./src" }, ["./gone.json", "./unsafe.json"]),
        "unsafe.json": undefined,
      },
      "x",
      "src/x.ts",
    ],
  ])("%s", (_what, configs, spec, path) => {
    const files = [...TARGETS, ...Object.entries(configs).map(([p, text]) => file(p, text))];
    expect(new Modules(files).locate("app/main.ts", spec)?.path).toBe(path);
  });
});

it.each([
  ["./auth", true],
  ["@/auth", true],
  ["~/auth", true],
  ["#auth", true],
  ["src/auth", true],
  ["srcset", false],
  ["@acme/auth", false],
  ["express", false],
])("%s is the app's own code: %s", (spec, isOwn) => {
  expect(new Modules([]).isOwn("app/main.ts", spec)).toBe(isOwn);
});
