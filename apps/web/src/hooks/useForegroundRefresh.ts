import { useEffect, useEffectEvent, useRef } from "react";

import { appHasAttention, appWindowHasFocus, subscribeAppAttention } from "../appAttention";

/** Check again on return and occasionally while the panel is in use. A hidden chat stops its effects. */
export function useForegroundRefresh(everyMs: number | null, refresh: () => void) {
  const check = useEffectEvent(refresh);
  const previousInterval = useRef<number | null>(null);
  useEffect(() => {
    // An Activity reveal reconnects the same effect. Opening a file, enabling reads
    // or changing the interval after a read doesn't need another one immediately.
    const returning = previousInterval.current === everyMs;
    previousInterval.current = everyMs;
    if (everyMs === null) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = (checkNow = true) => {
      if (!appWindowHasFocus() || !appHasAttention()) {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        timer = setInterval(check, everyMs);
        if (checkNow) check();
      }
    };
    sync(returning);
    const stop = subscribeAppAttention(() => sync());
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [everyMs]);
}
