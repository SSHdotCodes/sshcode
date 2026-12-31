import { useEffect, useMemo, useState } from "react";
import { atWallTime } from "../lib/atWallTime";
import { useNowMinuteMs } from "./useNowMinute";

/** Failures age out by the minute, but a snooze ends at its exact wake time.
 * Each surface also runs alone, including the badge when the list isn't mounted. */
export function useChatAttentionNow(threads: readonly { readonly snoozedUntil?: string | null }[]) {
  return useSnoozeNow(threads, useNowMinuteMs());
}

/** Update at the exact wake time even when the list clock moves in whole minutes. */
export function useSnoozeNow(
  threads: readonly { readonly snoozedUntil?: string | null }[],
  minuteMs: number,
) {
  const [wake, setWake] = useState(() => ({ minuteMs, at: Date.now() }));
  // A wake after sleep may beat the minute timer. Once the timer moves, don't let
  // the old sample keep a corrected clock in the future.
  if (minuteMs !== wake.minuteMs && minuteMs < wake.at) setWake({ minuteMs, at: minuteMs });
  const now = Math.max(minuteMs, wake.at);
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
    return atWallTime(nextWake, () => setWake({ minuteMs, at: Date.now() }));
  }, [nextWake, minuteMs]);

  return now;
}
