/**
 * Records sends whose runtime died, without waiting for the customer to come back.
 *
 * Runs once at startup, because a restart after a crash is when there is most likely to be one,
 * and then again after every pause. What it does to a claim is in repeat-guard.ts. This file is
 * only about never stopping: whatever goes wrong is logged, and there is always a next time.
 */
import { positive } from "./app-caller.js";
import { databaseErrorCode } from "./confirmation.js";
import type { Db } from "./db/client.js";
import { recordAbandoned } from "./repeat-guard.js";

export function startAbandonedCheck(
  db: Db,
  everyMs = positive(process.env.ABANDONED_CHECK_MS, 30_000),
): { stop: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // Only codes and our own IDs are logged: the database's messages quote what it was sent.
  const code = (err: unknown) => databaseErrorCode(err) ?? "unknown error";

  const run = async () => {
    try {
      const recorded = await recordAbandoned(db, (claimId, err) =>
        console.error(`[tool-runtime] could not record abandoned claim ${claimId}: ${code(err)}`),
      );
      if (recorded > 0) console.log(`[tool-runtime] recorded ${recorded} abandoned action(s) as unknown`);
    } catch (err) {
      console.error(`[tool-runtime] the abandoned-action check failed and will run again: ${code(err)}`);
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
