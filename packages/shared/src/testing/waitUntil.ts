// @effect-diagnostics nodeBuiltinImport:off - real time, also in tests that run on a test clock.
import * as NodeTimersPromises from "node:timers/promises";

/**
 * Ends once something outside the test has happened, such as another program writing a file. Looks
 * for itself every 20 ms, as `fs.watch` cannot be relied on: on a Mac it starts a moment after the
 * call returns, and a change before that is never reported.
 */
export async function waitUntil(happened: () => boolean): Promise<void> {
  while (!happened()) await NodeTimersPromises.setTimeout(20);
}
