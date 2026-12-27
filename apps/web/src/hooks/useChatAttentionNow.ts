import { useEffect, useMemo, useState } from "react";
import { atWallTime } from "../lib/atWallTime";
import { useNowMinuteMs } from "./useNowMinute";

/** Failures age out by the minute, but a snooze ends at its exact wake time.
 * Each surface also runs alone, including the badge when the list isn't mounted. */
export function useChatAttentionNow(threads: readonly { readonly snoozedUntil?: string | null }[]) {
  const [lastWake, setLastWake] = useState(Date.now);
  const now = Math.max(useNowMinuteMs(), lastWake);
  const nextWake = useMemo(() => {
    let next = Infinity;
    for (const thread of threads) {
      if (thread.snoozedUntil == null) continue;
      const wake = Date.parse(thread.snoozedUntil);
      if (wake > now && wake < next) next = wake;
    }
    return next;
  }, [now, threads]);

  useEffect(() => {
    if (!Number.isFinite(nextWake)) return;
    return atWallTime(nextWake, () => setLastWake(Date.now()));
  }, [nextWake]);

  return now;
}
