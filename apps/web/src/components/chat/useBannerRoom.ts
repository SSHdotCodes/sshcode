import { useLayoutEffect, useState } from "react";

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
  /** The timeline's own latest answer, which it gives before a change of it has rendered. */
  readOverflows: () => boolean,
  overflows: boolean,
): number {
  const [height, setHeight] = useState(0);
  const [clearedChat, setClearedChat] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!bannerLane) return;
    const measure = () => setHeight(bannerLane.offsetHeight);
    measure();
    return observeResize(bannerLane, measure);
  }, [bannerLane]);

  useLayoutEffect(() => {
    if (height === 0) setClearedChat(null);
    else if (!readOverflows()) setClearedChat(chatKey);
  }, [chatKey, height, overflows, readOverflows]);

  return clearedChat === chatKey ? height : 0;
}
