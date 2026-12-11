import { useIsFocused } from "@react-navigation/native";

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

/** Countdown clock shared by usage limits, paused off screen and in the background. */
export function useVisibleMinuteClock(enabled = true): number {
  return useVisibleSecondClock(enabled, 60_000);
}
