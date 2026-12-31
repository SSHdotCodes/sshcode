import { useSyncExternalStore } from "react";

// Time left and time spent are shown in minutes. Sample all cards on the same
// 15-second tick, and catch up on reveal after a hidden window or sleeping computer.
const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  now = Date.now();
  for (const listener of listeners) listener();
}

function sync() {
  clearInterval(timer);
  timer = undefined;
  if (!document.hidden) {
    timer = setInterval(tick, 15_000);
    tick();
  }
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    document.addEventListener("visibilitychange", sync);
    sync();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      timer = undefined;
      document.removeEventListener("visibilitychange", sync);
    }
  };
}

const skip = () => () => {};

/** Select the displayed unit so a tick that leaves the label alone skips the render. */
export function useProgressClock(enabled: boolean, select?: (nowMs: number) => number) {
  const snapshot = () => (enabled ? (select ? select(now) : now) : 0);
  return useSyncExternalStore(enabled ? subscribe : skip, snapshot, snapshot);
}
