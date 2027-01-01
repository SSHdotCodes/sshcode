import type { RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";

/** A run a restart cut that the server did not continue. */
export interface StoppedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** `limit`: restarted too many times in a row. `setting`: continuing after updates is off. */
  readonly reason: "limit" | "setting";
  readonly at: DateTime.Utc;
}

/** A monitor a restart ended before it reported a result. */
export interface DiedMonitor {
  readonly threadId: ThreadId;
  readonly monitorId: string;
  readonly description: string;
  readonly at: DateTime.Utc;
}

/** Each list keeps at most this many; the oldest goes first. */
export const NEEDS_YOU_TRACKER_LIMIT = 50;

export interface NeedsYouTrackerShape {
  readonly recordStoppedRun: (entry: StoppedRun) => void;
  /** Hears of each stopped run as it is recorded. Returns how to stop listening. */
  readonly onStoppedRun: (listener: (entry: StoppedRun) => void) => () => void;
  readonly recordDiedMonitor: (entry: DiedMonitor) => void;
  readonly stoppedRuns: () => ReadonlyArray<StoppedRun>;
  readonly diedMonitors: () => ReadonlyArray<DiedMonitor>;
  readonly forgetStoppedRun: (threadId: ThreadId) => void;
  readonly forgetDiedMonitor: (monitorId: string) => void;
}

const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
  map.delete(key);
  map.set(key, value);
  while (map.size > NEEDS_YOU_TRACKER_LIMIT) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
};

/**
 * Overview prunes entries the person has dealt with. Stops at the restart limit
 * also have a durable chat notice so a later restart does not hide them.
 */
export function makeNeedsYouTracker(): NeedsYouTrackerShape {
  const stopped = new Map<ThreadId, StoppedRun>();
  const monitors = new Map<string, DiedMonitor>();
  const listeners = new Set<(entry: StoppedRun) => void>();
  return {
    recordStoppedRun: (entry) => {
      remember(stopped, entry.threadId, entry);
      for (const listener of listeners) listener(entry);
    },
    onStoppedRun: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    recordDiedMonitor: (entry) => remember(monitors, entry.monitorId, entry),
    stoppedRuns: () => [...stopped.values()],
    diedMonitors: () => [...monitors.values()],
    forgetStoppedRun: (threadId) => void stopped.delete(threadId),
    forgetDiedMonitor: (monitorId) => void monitors.delete(monitorId),
  };
}

/** One per process, shared by restart recovery, monitors and the Overview RPC. */
export class NeedsYouTracker extends Context.Reference<NeedsYouTrackerShape>(
  "t3/overview/NeedsYouTracker",
  { defaultValue: makeNeedsYouTracker },
) {}
