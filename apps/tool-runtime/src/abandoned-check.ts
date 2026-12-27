/**
 * Records sends whose runtime died, without waiting for the customer to come back.
 *
 * Runs once at startup, because a restart after a crash is when there is most likely to be one,
 * and then again after every pause. What it does to a claim is in repeat-guard.ts.
 */
import { positive } from "./app-caller.js";
import type { Db } from "./db/client.js";
import { recordAbandoned } from "./repeat-guard.js";
import { errorCode, startRepeating } from "./repeating.js";

export function startAbandonedCheck(
  db: Db,
  everyMs = positive(process.env.ABANDONED_CHECK_MS, 30_000),
): { stop: () => void } {
  return startRepeating("abandoned-action", everyMs, async () => {
    const recorded = await recordAbandoned(db, (claimId, err) =>
      console.error(`[tool-runtime] could not record abandoned claim ${claimId}: ${errorCode(err)}`),
    );
    if (recorded > 0) console.log(`[tool-runtime] recorded ${recorded} abandoned action(s) as unknown`);
  });
}
