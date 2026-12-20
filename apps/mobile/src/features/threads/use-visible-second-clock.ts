import { useIsFocused } from "@react-navigation/native";
import { QUIET_TURN_AFTER_MS, type TurnWait } from "@t3tools/shared/chatControls";
import { useCallback } from "react";

import { useActiveClock } from "../../lib/useCoarseNow";

/**
 * Wall clock for elapsed-time labels, advanced once a second only while
 * `enabled`, the screen is focused, and the app is active. Retained routes stay
 * mounted when hidden, so an ungated interval would keep re-rendering them.
 * All active subscribers share one AppState listener and one timer per cadence,
 * and re-read the time before paint when ticking resumes.
 */
export function useVisibleSecondClock(enabled: boolean, intervalMs = 1_000): number {
  const focused = useIsFocused();
  return useActiveClock(enabled && focused, intervalMs);
}

/** Ticks in step with this row's elapsed label. A 38h timer only commits once a
 * minute, including when it switches to showing time since the last update. */
export function useWorkingRowClock(
  enabled: boolean,
  startedAt: string | null,
  lastActivityAt: string | null,
): number {
  const focused = useIsFocused();
  const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
  const last = lastActivityAt === null ? Number.NaN : Date.parse(lastActivityAt);
  const displayedTime = useCallback(
    (now: number) => {
      const origin = now - last >= QUIET_TURN_AFTER_MS ? last : started;
      if (!Number.isFinite(origin)) return Number.isFinite(last) ? last : 0;
      const elapsed = Math.max(0, now - origin);
      const unit = elapsed >= 60_000 ? 60_000 : 1_000;
      return origin + Math.floor(elapsed / unit) * unit;
    },
    [last, started],
  );
  return useActiveClock(enabled && focused, 1_000, displayedTime);
}

/** Countdown clock shared by usage limits, paused off screen and in the background. */
export function useVisibleMinuteClock(enabled = true): number {
  return useVisibleSecondClock(enabled, 60_000);
}

/** Ticks in step with a waiting turn's clock (`turnWaitClock`): time left on a sleep, else waited. */
export function useTurnWaitClock(enabled: boolean, wait: TurnWait | null): number {
  const focused = useIsFocused();
  const endsAt = wait?.endsAtMs ?? null;
  const since = wait?.sinceMs ?? null;
  const displayedTime = useCallback(
    (now: number) => {
      const span = endsAt !== null ? endsAt - now : since !== null ? now - since : Number.NaN;
      if (!Number.isFinite(span)) return 0;
      const shown = Math.max(0, span);
      const unit = shown >= 60_000 ? 60_000 : 1_000;
      const step = Math.floor(shown / unit) * unit;
      return endsAt !== null ? endsAt - step : (since ?? 0) + step;
    },
    [endsAt, since],
  );
  return useActiveClock(enabled && focused && wait !== null, 1_000, displayedTime);
}
