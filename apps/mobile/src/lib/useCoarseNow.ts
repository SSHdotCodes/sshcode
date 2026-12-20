import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";

type AppStateSubscriber = (active: boolean) => void;
type TickSubscriber = (nowMs: number) => void;

const appStateSubscribers = new Set<AppStateSubscriber>();
let appStateSubscription: { remove(): void } | null = null;

function subscribeAppActive(listener: AppStateSubscriber): () => void {
  if (appStateSubscribers.size === 0) {
    appStateSubscription = AppState.addEventListener("change", (state) => {
      const active = state === "active";
      for (const subscriber of appStateSubscribers) {
        subscriber(active);
      }
    });
  }
  appStateSubscribers.add(listener);
  return () => {
    appStateSubscribers.delete(listener);
    if (appStateSubscribers.size === 0) {
      appStateSubscription?.remove();
      appStateSubscription = null;
    }
  };
}

interface SharedIntervalBucket {
  readonly subscribers: Set<TickSubscriber>;
  readonly timerId: ReturnType<typeof setInterval>;
}

const intervalBuckets = new Map<number, SharedIntervalBucket>();

function subscribeSharedInterval(intervalMs: number, listener: TickSubscriber): () => void {
  let bucket = intervalBuckets.get(intervalMs);
  if (!bucket) {
    const subscribers = new Set<TickSubscriber>();
    const timerId = setInterval(() => {
      const now = Date.now();
      for (const subscriber of subscribers) {
        subscriber(now);
      }
    }, intervalMs);
    bucket = { subscribers, timerId };
    intervalBuckets.set(intervalMs, bucket);
  }
  bucket.subscribers.add(listener);
  return () => {
    const current = intervalBuckets.get(intervalMs);
    if (!current) return;
    current.subscribers.delete(listener);
    if (current.subscribers.size === 0) {
      clearInterval(current.timerId);
      intervalBuckets.delete(intervalMs);
    }
  };
}

/**
 * Shared wall clock backed by a single AppState listener and one interval per
 * cadence across all active subscribers. Pauses when `enabled` is false or the
 * app is not active, and refreshes before paint when ticking resumes.
 */
export function useActiveClock(
  enabled: boolean,
  intervalMs: number,
  project?: (now: number) => number,
): number {
  const [nowMs, setNowMs] = useState(() => (project ? project(Date.now()) : Date.now()));
  const reconcileRef = useRef<AppStateSubscriber | null>(null);

  useLayoutEffect(() => {
    if (!enabled) {
      reconcileRef.current = null;
      return;
    }
    const publish = project ? (now: number) => setNowMs(project(now)) : setNowMs;
    let unsubscribeInterval: (() => void) | null = null;
    const reconcile = (active: boolean) => {
      if (active) {
        if (unsubscribeInterval === null) {
          unsubscribeInterval = subscribeSharedInterval(intervalMs, publish);
          publish(Date.now());
        }
      } else if (unsubscribeInterval !== null) {
        unsubscribeInterval();
        unsubscribeInterval = null;
      }
    };
    reconcileRef.current = reconcile;
    const unsubscribeAppState = subscribeAppActive(reconcile);
    reconcile(AppState.currentState === "active");
    return () => {
      reconcileRef.current = null;
      unsubscribeAppState();
      unsubscribeInterval?.();
      unsubscribeInterval = null;
    };
  }, [enabled, intervalMs, project]);

  useEffect(() => {
    if (!enabled) return;
    // Re-read AppState after passive effects mount in case currentState changed
    // without emitting an event between layout and subscription.
    reconcileRef.current?.(AppState.currentState === "active");
  }, [enabled]);

  return nowMs;
}

/**
 * The time, refreshed every `everyMs` while the app is active. For choices that
 * drift slowly, such as which of two accounts has the most left: reading the
 * clock during render would give every render its own answer.
 */
export function useCoarseNow(everyMs = 5 * 60_000): number {
  return useActiveClock(true, everyMs);
}
