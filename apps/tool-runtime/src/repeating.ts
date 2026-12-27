/**
 * Runs a background job once now, and again after every pause, for as long as the runtime lives.
 * Whatever goes wrong is logged, and there is always a next time.
 */
import { databaseErrorCode } from "./confirmation.js";

/** Only codes and our own IDs are logged: the database's messages quote what it was sent. */
export const errorCode = (err: unknown) => databaseErrorCode(err) ?? "unknown error";

export function startRepeating(
  name: string,
  everyMs: number,
  job: () => Promise<void>,
): { stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const run = async () => {
    try {
      await job();
    } catch (err) {
      console.error(`[tool-runtime] the ${name} check failed and will run again: ${errorCode(err)}`);
    }
    // Set only now, so a slow run is never overtaken by the next one.
    if (!stopped) timer = setTimeout(run, everyMs).unref();
  };
  void run();

  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
