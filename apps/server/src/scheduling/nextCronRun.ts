import * as Cron from "effect/Cron";
import * as Result from "effect/Result";

import { followSystemTimeZone } from "./systemTimeZone.ts";

/** When these cron fields next match in the computer's time zone, or null when they never do. */
export function nextCronRun(fields: string, afterMs: number): number | null {
  followSystemTimeZone();
  const cron = Cron.parse(fields, Intl.DateTimeFormat().resolvedOptions().timeZone);
  if (Result.isFailure(cron)) return null;
  try {
    return Cron.next(cron.success, afterMs).getTime();
  } catch {
    return null;
  }
}
