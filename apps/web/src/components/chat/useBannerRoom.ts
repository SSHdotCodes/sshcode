import { useLayoutEffect, useState } from "react";
import { type StoreApi, useStore } from "zustand";

import { observeResize } from "~/lib/observeResize";

/**
 * The height to keep clear above a chat's first line while a banner lies over it. A long chat
 * scrolls out from under the banner. One that fits its screen has nothing to scroll, so its
 * first message and buttons would stay hidden. Room once given stays until the banner closes:
 * a chat never jumps because its answer grows.
 */
export function useBannerRoom(
  bannerLane: HTMLElement | null,
  chatKey: string,
  overflow: StoreApi<boolean>,
): number {
  const [height, setHeight] = useState(0);
  const overflows = useStore(overflow, (value) => height > 0 && value);
  const [clearedChat, setClearedChat] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!bannerLane) return;
    const measure = () => setHeight(bannerLane.offsetHeight);
    measure();
    return observeResize(bannerLane, measure);
  }, [bannerLane]);

  useLayoutEffect(() => {
    if (height === 0) setClearedChat(null);
    // The list can report a newer measurement earlier in this same commit.
    else if (!overflow.getState()) setClearedChat(chatKey);
  }, [chatKey, height, overflow, overflows]);

  return clearedChat === chatKey ? height : 0;
}
