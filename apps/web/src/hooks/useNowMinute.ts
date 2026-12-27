import { useSyncExternalStore } from "react";
import { onClockResume } from "../lib/onClockResume";

/** Minute-quantized UI clock ("YYYY-MM-DDTHH:MM"). One module-level timer
    feeds every consumer through useSyncExternalStore. */

function currentMinute(): string {
  return new Date().toISOString().slice(0, 16);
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

function getSnapshot(): string {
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
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useNowMinuteMs(): number {
  return Date.parse(`${useNowMinute()}:00.000Z`);
}

/** Subscribe to a display value that changes less often than the minute. */
export function useNowMinuteValue<T extends string | number | boolean>(
  select: (nowMs: number) => T,
): T {
  const snapshot = () => select(Date.parse(`${getSnapshot()}:00.000Z`));
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Local midnight that began today. Changes only when the day does, for "Today" and "Yesterday". */
export function useTodayStartMs(): number {
  return useNowMinuteValue((nowMs) => new Date(nowMs).setHours(0, 0, 0, 0));
}
