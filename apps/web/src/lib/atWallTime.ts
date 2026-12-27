import { onClockResume } from "./onClockResume";

const LONGEST_WAIT_MS = 15_000;

/** Calls `done` once the clock shows `at`. Returns a cancel.
 * Timers stand still while the computer sleeps, so none waits longer than fifteen seconds, and
 * coming back to the window looks at the clock at once. */
export function atWallTime(at: number, done: () => void): () => void {
  let timer: number | undefined;
  const stop = () => {
    window.clearTimeout(timer);
    stopWatching();
  };
  const look = () => {
    window.clearTimeout(timer);
    const left = at - Date.now();
    if (left > 0) {
      timer = window.setTimeout(look, Math.min(left, LONGEST_WAIT_MS));
      return;
    }
    stop();
    done();
  };
  const stopWatching = onClockResume(look);
  look();
  return stop;
}
