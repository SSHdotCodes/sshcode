import { useSyncExternalStore } from "react";

import { everySecond } from "~/lib/everySecond";

/**
 * One shared one-second clock for elapsed labels. It only ticks while some live
 * label is mounted and the window can be seen, and only those labels re-render.
 */
const listeners = new Set<() => void>();
let clock = () => Date.now();
let now = clock();
let stopClock: (() => void) | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (stopClock === null) {
    now = clock();
    stopClock = everySecond(() => {
      now = clock();
      for (const entry of listeners) entry();
    });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopClock?.();
      stopClock = null;
    }
  };
}

const idleSubscribe = () => () => {};
const read = () => now;

export function useNow(live: boolean): number {
  return useSyncExternalStore(live ? subscribe : idleSubscribe, read);
}

/** Dev fixture only: pin the clock so frozen runs show matching elapsed times. */
export function setWorkflowClock(next: (() => number) | null) {
  clock = next ?? (() => Date.now());
  now = clock();
  for (const listener of listeners) listener();
}
