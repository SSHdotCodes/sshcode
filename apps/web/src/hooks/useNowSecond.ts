import { useSyncExternalStore } from "react";

import { everySecond } from "~/lib/everySecond";

/**
 * Second-quantized UI clock (epoch ms). One module-level reading feeds every
 * mounted consumer through useSyncExternalStore and stops completely when
 * no consumers are mounted or the window is hidden.
 */

let nowMs = Date.now();
let stopClock: (() => void) | null = null;
const listeners = new Set<() => void>();

function tick(): void {
  nowMs = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    nowMs = Date.now();
    stopClock = everySecond(tick);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopClock?.();
      stopClock = null;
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

/**
 * The same clock for a label that writes its own text on every tick instead of rendering.
 * Every running time in the window counts from one clock, so the chat list and the chat
 * never show different seconds for the same turn.
 */
export function subscribeNowSecond(listener: (nowMs: number) => void): () => void {
  const notify = () => listener(nowMs);
  const unsubscribe = subscribe(notify);
  notify();
  return unsubscribe;
}

/** What `subscribeNowSecond` reports first, for the text painted before it subscribes. */
export function readNowSecond(): number {
  return stopClock === null ? Date.now() : nowMs;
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
