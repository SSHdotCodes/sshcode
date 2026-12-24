// @effect-diagnostics globalTimers:off - Display timing for a React hook, outside an Effect runtime.
import { useEffect, useState } from "react";

/** The first connection of a launch usually finishes sooner than this. */
const FIRST_CONNECTION_GRACE_MS = 800;
/** A dropped connection that returns within this time is never mentioned. */
const DROP_GRACE_MS = 2_000;

/**
 * Whether a connection problem has lasted long enough to show. `connected` says that a
 * computer answers right now, which makes the next problem a drop. A new label for the same
 * problem does not start the wait again.
 */
export function useConnectionGrace(
  problem: boolean,
  connected: boolean,
  firstGraceMs = FIRST_CONNECTION_GRACE_MS,
): boolean {
  const [wasConnected, setWasConnected] = useState(connected);
  if (connected && !wasConnected) setWasConnected(true);
  const [passed, setPassed] = useState(false);
  if (!problem && passed) setPassed(false);
  const graceMs = wasConnected ? DROP_GRACE_MS : firstGraceMs;
  useEffect(() => {
    if (!problem) return;
    const timer = setTimeout(() => setPassed(true), graceMs);
    return () => clearTimeout(timer);
  }, [problem, graceMs]);
  return problem && (passed || graceMs === 0);
}
