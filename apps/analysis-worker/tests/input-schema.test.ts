/**
 * A draft whose inputs the product cannot use does not get through.
 *
 * Three of the four drafts in the first saved demo run named their inputs with no `properties`
 * around them. That is valid JSON, it reads well, and it means nothing: such a tool accepts
 * any input. All three passed our checks.
 */
import { inputSchemaProblems } from "@packages/shared";
import { describe, expect, it } from "vitest";
import type { EvidenceFile } from "../src/analyse.js";
import type { DraftRecord } from "../src/draft-schema.js";
import { draftAndValidate, MAX_ATTEMPTS } from "../src/review.js";
import { validateDraft } from "../src/validator.js";
import type { Candidate } from "../src/work-list.js";
import { RECORDED, recordedModel } from "./recorded-model.js";

// One route from line 146 to 220, so that every line the recorded answers cite is one of its own.
const text = Array.from({ length: 300 }, (_, i) => {
  if (i + 1 === 146) return 'if (path === "/tickets" && method === "POST") {';
  if (i + 1 === 220) return "}";
  return `step(${i + 1});`;
}).join("\n");
const files: EvidenceFile[] = [
  { path: "src/server.ts", bytes: text.length, text, scan: "clean", untrusted: true },
];
const candidate: Candidate = {
  method: "POST",
  path: "/tickets",
  foundIn: "code",
  notInOpenApi: false,
  evidence: { file: "src/server.ts", line: 146, rawPath: "/tickets" },
};
const good = RECORDED["POST /tickets"] as DraftRecord;
const withInputs = (inputSchema: Record<string, unknown>, over: Partial<DraftRecord> = {}) => ({
  ...good,
  inputSchema,
  ...over,
});
/** What the free model really wrote. */
const FLAT = { title: { type: "string" }, description: { type: "string" } };

describe("what counts as usable", () => {
  const usable: [string, unknown, string?][] = [
    ["ordinary inputs", good.inputSchema],
    ["no inputs, said properly", { type: "object", properties: {} }],
    ["a choice instead of a type", { type: "object", properties: { size: { enum: ["s", "m"] } } }],
    ["a format", { type: "object", properties: { day: { type: "string", format: "date" } } }],
    [
      "a path with its input",
      { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
      "/things/{id}",
    ],
  ];
  it.each(usable)("usable: %s", (_name, schema, path) => {
    expect(inputSchemaProblems(schema, path)).toEqual([]);
  });

  const unusable: [string, unknown, RegExp, string?][] = [
    ["names without properties", FLAT, /"properties"/],
    ["nothing at all", {}, /takes no inputs/],
    ["null", null, /"properties"/],
    ["a list", [], /"properties"/],
    ["properties without the type", { properties: { a: { type: "string" } } }, /top level/],
    ["properties as a list", { type: "object", properties: ["a"] }, /top level/],
    [
      "an input that says nothing",
      { type: "object", properties: { ticketId: {} } },
      /"ticketId" does not say/,
    ],
    ["an input that is only a word", { type: "object", properties: { a: "string" } }, /"a" does not say/],
    ["a type that does not exist", { type: "object", properties: { a: { type: "text" } } }, /not valid JSON/],
    [
      "required, but never described",
      { type: "object", properties: {}, required: ["title"] },
      /names "title", which is not/,
    ],
    ["a path without its input", { type: "object", properties: {} }, /needs "id"/, "/things/{id}"],
    [
      "a path whose input may be left out",
      { type: "object", properties: { id: { type: "integer" } } },
      /needs "id"/,
      "/things/{id}",
    ],
  ];
  it.each(unusable)("unusable: %s", (_name, schema, why, path) => {
    expect(inputSchemaProblems(schema, path).join("\n")).toMatch(why);
  });
});

describe("what the validator does with one", () => {
  const check = (draft: DraftRecord) =>
    validateDraft({
      draft: { ...draft, operation: { method: "POST", path: "/tickets" } },
      candidate,
      files,
    });

  it("rejects it, with the problem named", () => {
    const out = check(withInputs(FLAT));
    if (out.ok) throw new Error("it passed");
    expect(out.problems.map((p) => p.kind)).toEqual(["unusable-input-schema"]);
  });

  it("compares the inputs with the path of the operation", () => {
    const out = validateDraft({
      draft: { ...good, operation: { method: "GET", path: "/tickets/{id}" } },
      candidate: { ...candidate, method: "GET", path: "/tickets/{id}" },
      files,
    });
    if (out.ok) throw new Error("it passed");
    expect(out.problems.map((p) => p.message).join()).toContain('/tickets/{id} needs "id"');
  });

  it("does not ask it of something that becomes no tool", () => {
    expect(check(withInputs({}, { notACustomerAction: true })).ok).toBe(true);
  });

  const run = async (answers: DraftRecord[]) => {
    const rec = recordedModel(answers.map((object) => ({ object })));
    return { rec, out: await draftAndValidate({ model: rec.model, candidate, files, policy: "" }) };
  };

  it("sends it back with the reason, and accepts the corrected answer", async () => {
    const { rec, out } = await run([withInputs(FLAT), good]);
    expect(out).toMatchObject({ ok: true, attempts: 2 });
    expect(rec.prompts[1]?.text).toContain("The inputSchema cannot be used: its top level must be");
  });

  it("stops at the usual limit, and shows it as rejected", async () => {
    const { rec, out } = await run([withInputs(FLAT)]);
    expect(out).toMatchObject({ ok: false, rejected: true, attempts: MAX_ATTEMPTS });
    expect(rec.calls()).toBe(MAX_ATTEMPTS);
  });
});
