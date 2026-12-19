/**
 * Starting an HTTP server and saying something useful when the port will not open.
 *
 * Shared because every app needs it and a silent `EACCES` costs real time: on Windows,
 * Hyper-V reserves blocks of ports at boot, and those blocks MOVE. A port that worked
 * yesterday can be gone today through no change of ours (this happened to 4555 on
 * 19 Dec 2026). The fix is never a new hard-coded number - it is saying plainly what
 * happened and how to pick another.
 */
import type { Server } from "node:http";

/** Reads a port from the environment, preferring `PORT`, then the app's own name for it. */
export function resolvePort(opts: {
  /** The app's own variable, e.g. TOOL_RUNTIME_PORT. Kept so existing set-ups keep working. */
  fallbackEnvName: string;
  default: number;
  env?: NodeJS.ProcessEnv;
}): { port: number; from: string } {
  const env = opts.env ?? process.env;
  if (env.PORT) return { port: Number(env.PORT), from: "PORT" };
  const own = env[opts.fallbackEnvName];
  if (own) return { port: Number(own), from: opts.fallbackEnvName };
  return { port: opts.default, from: "the default" };
}

/**
 * The message a failed listen produces. Exported so it can be tested directly: a real
 * reserved port cannot be forced on every machine, and this is the part that matters.
 */
export function explainListenError(code: string | undefined, port: number, envName: string): string {
  const pick = `Set PORT (or ${envName}) to a free port and start again.`;
  if (code === "EADDRINUSE") {
    return [
      `Port ${port} is already in use - something else is listening on it.`,
      pick,
      `To see what: netstat -ano | findstr :${port}`,
    ].join("\n  ");
  }
  if (code === "EACCES") {
    return [
      `Port ${port} is blocked: this machine will not let us listen on it.`,
      "On Windows this is almost always a reserved port range, not a permissions problem.",
      "Ranges are assigned at boot and change, so a port that worked before can stop working.",
      "  List them:  netsh interface ipv4 show excludedportrange protocol=tcp",
      "  Then pick a port that falls outside EVERY range listed.",
      pick,
    ].join("\n  ");
  }
  return `Could not listen on port ${port} (${code ?? "unknown error"}).\n  ${pick}`;
}

/**
 * Starts listening, or fails with an explanation instead of a bare error code.
 * Resolves once the port is open, so a caller knows the service is really up.
 */
export function startListening(
  server: Server,
  args: { port: number; envName: string; label: string; onReady?: (port: number) => void },
): Promise<Server> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      reject(new Error(`[${args.label}] ${explainListenError(err.code, args.port, args.envName)}`));
    };
    const onListening = () => {
      server.removeListener("error", onError);
      args.onReady?.(args.port);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(args.port);
  });
}
