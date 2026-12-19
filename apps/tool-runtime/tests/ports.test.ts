/**
 * Choosing a port, and saying something useful when it will not open.
 *
 * This exists because a bare `EACCES` cost a real afternoon: 4555 was agreed as the dev
 * port and then Windows reserved the range it sits in, with no change of ours. The lesson
 * is not "pick a better number" - it is that the message has to explain itself.
 */
import { createServer } from "node:http";
import { explainListenError, resolvePort, startListening } from "@packages/shared";
import { describe, expect, it } from "vitest";

describe("picking a port", () => {
  it("prefers PORT, then the app's own variable, then the default", () => {
    const opts = { fallbackEnvName: "TOOL_RUNTIME_PORT", default: 8420 };
    expect(resolvePort({ ...opts, env: { PORT: "1234", TOOL_RUNTIME_PORT: "5678" } })).toEqual({
      port: 1234,
      from: "PORT",
    });
    expect(resolvePort({ ...opts, env: { TOOL_RUNTIME_PORT: "5678" } })).toEqual({
      port: 5678,
      from: "TOOL_RUNTIME_PORT",
    });
    expect(resolvePort({ ...opts, env: {} })).toEqual({ port: 8420, from: "the default" });
  });
});

describe("saying why a port will not open", () => {
  it("explains a port that is already in use, and names the service", async () => {
    const taken = createServer();
    await startListening(taken, { port: 0, envName: "TOOL_RUNTIME_PORT", label: "first" });
    const port = (taken.address() as { port: number }).port;

    await expect(
      startListening(createServer(), { port, envName: "TOOL_RUNTIME_PORT", label: "tool-runtime" }),
    ).rejects.toThrow(/\[tool-runtime\][\s\S]*already in use[\s\S]*Set PORT/);

    taken.close();
  });

  it("explains a blocked port, including how to find the reserved ranges", () => {
    // A reserved range cannot be forced on every machine (Windows even lets this user bind
    // port 1), so the message itself is checked rather than the operating system.
    const text = explainListenError("EACCES", 4555, "TOOL_RUNTIME_PORT");
    expect(text).toMatch(/Port 4555 is blocked/);
    expect(text).toMatch(/reserved port range, not a permissions problem/);
    expect(text).toMatch(/netsh interface ipv4 show excludedportrange protocol=tcp/);
    expect(text).toMatch(/outside EVERY range listed/);
    expect(text).toMatch(/Set PORT \(or TOOL_RUNTIME_PORT\)/);
  });

  it("names an unknown failure instead of swallowing it", () => {
    expect(explainListenError("ENETDOWN", 8420, "TOOL_RUNTIME_PORT")).toMatch(
      /Could not listen on port 8420 \(ENETDOWN\)/,
    );
    expect(explainListenError(undefined, 8420, "TOOL_RUNTIME_PORT")).toMatch(/unknown error/);
  });

  it("resolves only once the port is really open", async () => {
    const server = createServer();
    const started = await startListening(server, {
      port: 0,
      envName: "TOOL_RUNTIME_PORT",
      label: "tool-runtime",
    });
    expect(started.listening).toBe(true);
    server.close();
  });
});
