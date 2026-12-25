import { formatLiveElapsed } from "@t3tools/shared/orchestrationTiming";
import { useEffect, useRef } from "react";

import { readNowSecond, subscribeNowSecond } from "../../hooks/useNowSecond";

/** Counts from the window's shared clock, so it shows the same second as the chat list. */
export function WorkingTimer({ createdAt }: { createdAt: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const startedAtMs = Date.parse(createdAt);
  const initialText = formatLiveElapsed((readNowSecond() - startedAtMs) / 1_000);

  useEffect(
    () =>
      subscribeNowSecond((nowMs) => {
        if (textRef.current) {
          textRef.current.textContent = formatLiveElapsed((nowMs - startedAtMs) / 1_000);
        }
      }),
    [startedAtMs],
  );

  return (
    <span ref={textRef} className="tabular-nums">
      {initialText}
    </span>
  );
}
