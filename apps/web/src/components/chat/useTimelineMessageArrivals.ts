import { useState } from "react";
import { observeTimelineMessageArrivals } from "./MessagesTimeline.logic";

export function useTimelineMessageArrivals(
  input: Parameters<typeof observeTimelineMessageArrivals>[1],
): number {
  // Recording the first message window after mount would render all of ChatView twice.
  const [previous, setPrevious] = useState(() => observeTimelineMessageArrivals(null, input));
  const next = observeTimelineMessageArrivals(previous, input);
  if (next !== previous) setPrevious(next);
  return next.count;
}
