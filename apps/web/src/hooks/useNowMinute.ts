import { useSyncExternalStore } from "react";
import { onClockResume } from "../lib/onClockResume";

/** Minute-quantized UI clock in milliseconds. One module-level timer
    feeds every consumer through useSyncExternalStore. */

function currentMinute(): number {
  return Math.floor(Date.now() / 60_000) * 60_000;
}

let nowMinute = currentMinute();
let timerId: ReturnType<typeof setTimeout> | null = null;
let stopWatching: (() => void) | undefined;
const listeners = new Set<() => void>();

function tick(): void {
  const next = currentMinute();
  if (next !== nowMinute) {
    nowMinute = next;
    for (const listener of listeners) listener();
  }
}

function startTimer(): void {
  // Align again after a late tick or a sleep that stopped the browser's timers.
  timerId = globalThis.setTimeout(
    () => {
      startTimer();
      tick();
    },
    60_000 - (Date.now() % 60_000),
  );
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    startTimer();
    stopWatching = onClockResume(() => {
      if (timerId !== null) globalThis.clearTimeout(timerId);
      startTimer();
      tick();
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timerId !== null) {
      stopWatching?.();
      stopWatching = undefined;
      globalThis.clearTimeout(timerId);
      timerId = null;
    }
  };
}

function getSnapshot(): number {
  // With no timer running (no subscribers yet — e.g. the first render after
  // a full unmount), the stored minute may be stale; re-read it so a fresh
  // mount renders the current minute instead of waiting for the first tick.
  // While the timer runs the cached value is returned untouched, as
  // useSyncExternalStore requires between change notifications.
  if (timerId === null) {
    nowMinute = currentMinute();
  }
  return nowMinute;
}

export function useNowMinute(): string {
  return new Date(useNowMinuteMs()).toISOString().slice(0, 16);
}

const idle = () => 0;
const skip = () => () => {};

/** Returns zero without subscribing when there is no time-dependent content. */
export function useNowMinuteMs(enabled = true): number {
  const read = enabled ? getSnapshot : idle;
  return useSyncExternalStore(enabled ? subscribe : skip, read, read);
}

/** Subscribe to a display value that changes less often than the minute. */
export function useNowMinuteValue<T extends string | number | boolean>(
  select: (nowMs: number) => T,
): T {
  const snapshot = () => select(getSnapshot());
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Local midnight that began today. Changes only when the day does, for "Today" and "Yesterday". */
export function useTodayStartMs(enabled = true): number {
  const read = enabled ? () => new Date(getSnapshot()).setHours(0, 0, 0, 0) : idle;
  return useSyncExternalStore(enabled ? subscribe : skip, read, read);
}

/** Short dates gain a year at the viewer's local New Year. */
export function useLocalYear(): number {
  return useNowMinuteValue((nowMs) => new Date(nowMs).getFullYear());
}
