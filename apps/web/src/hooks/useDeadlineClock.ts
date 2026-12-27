import { useLayoutEffect, useState } from "react";
import { atWallTime } from "../lib/atWallTime";

/** Sample wall time when a deadline changes or expires, including after sleep or a throttled timer. */
export function useDeadlineClock(deadlines: ReadonlyArray<number>): number {
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (deadlines.length === 0) return;
    let cancel: (() => void) | undefined;
    const sample = () => {
      const current = Date.now();
      setNow(current);
      let next = Infinity;
      for (const deadline of deadlines) {
        if (deadline > current && deadline < next) next = deadline;
      }
      cancel = Number.isFinite(next) ? atWallTime(next, sample) : undefined;
    };
    sample();
    return () => cancel?.();
  }, [deadlines]);
  return now;
}
