import { expect, it } from "vitest";
import { preview, trend } from "./data";

it("keeps refusals separate from app errors and excludes calls outside the selected days", () => {
  const now = new Date();
  const old = new Date(now);
  old.setDate(now.getDate() - 7);
  const calls = ["success", "refused", "app_error", "success"].map((outcome, i) => ({
    outcome,
    customer_id: "alice",
    tool_name: "read",
    app_called: outcome !== "refused",
    created_at: (i === 3 ? old : now).toISOString(),
  }));
  const series = trend(calls, 7);
  expect(series).toHaveLength(7);
  expect(series.at(-1)).toMatchObject({ calls: 3, success: 1, refused: 1 });
  expect(series.reduce((n, d) => n + d.calls, 0)).toBe(3);
});

it("starts a fresh preview without sharing changes across sessions", () => {
  const first = preview();
  first.access.length = 0;
  expect(preview().access.length).toBeGreaterThan(0);
});
