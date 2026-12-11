import { useSyncExternalStore } from "react";

/**
 * Second-quantized UI clock (epoch ms). One module-level timer feeds every
 * mounted consumer through useSyncExternalStore and stops completely when
 * no consumers are mounted.
 */

let nowMs = Date.now();
let timerId: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function tick(): void {
  nowMs = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    nowMs = Date.now();
    timerId = globalThis.setInterval(tick, 1_000);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timerId !== null) {
      globalThis.clearInterval(timerId);
      timerId = null;
    }
  };
}

function getSnapshot(): number {
  // Never mutate `nowMs` inside getSnapshot: React reads the snapshot twice in
  // development and warns if two reads differ before subscribe() runs. When the
  // first consumer subscribes after an idle gap, subscribe() refreshes `nowMs`
  // and React's post-subscribe snapshot check reconciles immediately.
  return nowMs;
}

export function useNowSecond(enabled = true, select?: (nowMs: number) => number): number {
  const readSnapshot = () => {
    const value = enabled ? getSnapshot() : 0;
    return select ? select(value) : value;
  };
  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled || select ? readSnapshot : getInactiveSnapshot,
    select ? readSnapshot : getInactiveSnapshot,
  );
}

function noopSubscribe(): () => void {
  return () => undefined;
}

function getInactiveSnapshot(): number {
  return 0;
}

export function __getNowSecondSubscriberCountForTests(): number {
  return listeners.size;
}
