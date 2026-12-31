/**
 * The fixed rules about a tool: its risk level, whether it may be a tool at all, and what a test
 * file is. None of them reads a word the AI wrote about what the tool does.
 */
import { isTestFile, notSuitable, riskOf } from "@packages/shared";
import { describe, expect, it } from "vitest";

const risk = (method: string, path: string, over: { toolName?: string; safeToRepeat?: boolean } = {}) =>
  riskOf({ method, path, toolName: "a_tool", safeToRepeat: method === "GET", ...over }).level;

describe("the risk level", () => {
  it.each([
    ["GET", "/tickets", "low"],
    ["GET", "/payments/{id}", "low"], // looking at one moves no money
    ["GET", "/orders/closed", "low"],
    ["POST", "/tickets", "medium"],
    ["PUT", "/profile", "medium"],
    ["DELETE", "/tickets/{id}", "high"],
    ["POST", "/tickets/close", "high"],
    ["POST", "/orders/{id}/cancelOrder", "high"],
    ["GET", "/tickets/{id}/delete", "high"], // some apps do this
    ["POST", "/payments", "high"],
    ["POST", "/orders/{id}/refund", "high"],
    ["POST", "/checkout", "high"],
    ["POST", "/displays", "medium"], // "pay" inside a word is not paying
    ["POST", "/closets", "medium"],
  ])("%s %s is %s", (method, path, level) => {
    expect(risk(method, path)).toBe(level);
  });
  it("a filled-in part of the address is not a word in it", () => {
    expect(risk("POST", "/notes/{close}")).toBe("medium");
  });
  it("what somebody answered can raise it, and never lower it", () => {
    expect(risk("GET", "/report", { safeToRepeat: false })).toBe("medium");
    expect(risk("POST", "/tickets/{id}", { toolName: "close_ticket" })).toBe("high");
    expect(risk("DELETE", "/tickets/{id}", { toolName: "look_at_ticket", safeToRepeat: true })).toBe("high");
    expect(risk("POST", "/tickets", { safeToRepeat: true })).toBe("medium");
  });
});

const why = (method: string, path: string, schemas: unknown[] = [{ type: "object", properties: {} }]) =>
  notSuitable({ method, path, schemas });
const input = (properties: object) => [{ type: "object", properties }];

describe("what is not suitable as a tool", () => {
  it.each([
    ["POST", "/login"],
    ["POST", "/api/v1/users/login"],
    ["POST", "/logIn"],
    ["POST", "/auth/sign_in"],
    ["GET", "/signin"],
    ["GET", "/oauth/callback"],
    ["POST", "/auth/verify-otp"],
    ["POST", "/users/logout"],
    ["POST", "/sign-out"],
    ["POST", "/signup"],
    ["POST", "/users/register"],
    ["DELETE", "/users/me/token"],
    ["POST", "/auth/refresh-token"],
    ["POST", "/sessions"],
    ["DELETE", "/api/session"],
    ["POST", "/forgot-password"],
    ["PUT", "/account/changePassword"],
  ])("%s %s", (method, path) => {
    expect(why(method, path)).toEqual(expect.any(String));
  });

  it.each([
    ["GET", "/tickets"],
    ["POST", "/users"],
    ["GET", "/users/me"],
    ["GET", "/login-history"],
    ["GET", "/blogs/inbox"],
    ["POST", "/events/{id}/signup"], // joining an event is something a customer does
    ["POST", "/events/{id}/register"],
    ["POST", "/webinars/register"],
    ["GET", "/sessions"],
    ["POST", "/yoga/sessions"],
    ["POST", "/documents/{id}/sign-off"],
    ["GET", "/devices"],
  ])("but %s %s may be one", (method, path) => {
    expect(why(method, path)).toBeNull();
  });

  it("any route that takes a password, also one inside another object", () => {
    for (const name of ["password", "newPassword", "password_confirmation", "pwd", "passcode"]) {
      expect(why("POST", "/users", input({ [name]: { type: "string" } })), name).toContain("password");
    }
    const nested = input({ user: { type: "object", properties: { password: { type: "string" } } } });
    expect(why("POST", "/users", nested)).toContain("password");
    expect(why("POST", "/users", input({ name: { type: "string" } }))).toBeNull();
  });
  it("any of the schemas counts, and so does what the code reads", () => {
    const [clean] = input({});
    expect(why("POST", "/users", [clean, ...input({ password: {} })])).toContain("password");
    const needed = [{ name: "password", required: true, file: "a.ts", line: 1 }];
    expect(notSuitable({ method: "POST", path: "/users", schemas: [clean], needed })).toContain("password");
  });
  it("a text that only mentions a password does not", () => {
    const note = input({ note: { type: "string", description: "Never put a password here" } });
    expect(why("POST", "/notes", note)).toBeNull();
  });
});

describe("a test file", () => {
  it.each([
    "test/user.js",
    "src/__tests__/a.ts",
    "tests/fixtures/keys.json",
    "Spec/login.rb",
    "src/user.test.ts",
    "src/user-spec.js",
    "api_test.go",
    "test_login.py",
    "cypress/a.ts",
    "test\\db.js",
  ])("%s", (file) => expect(isTestFile(file)).toBe(true));
  it.each([
    "src/config.ts",
    "src/contest/a.ts",
    "src/latest.ts",
    "src/testing-ground.ts",
    "src/attest.js",
    "config/test-keys/a.json",
    "Your policy text",
    "test",
  ])("not %s", (file) => expect(isTestFile(file)).toBe(false));
});
