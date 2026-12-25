import type { ScopedThreadRef } from "@t3tools/contracts";

import { savePopupBounds } from "./chatWindows";
import { onWindowMessage, postToOtherWindows } from "./windowMessages";

/** Says which chat this popup shows, and that it is gone once it closes. Returns the way out. */
export function tellPopupPresence({ environmentId, threadId }: ScopedThreadRef): () => void {
  const { name } = window;
  let isLeaving = false;
  const say = () => {
    // A closing window can still lose the focus after it said goodbye.
    if (isLeaving) return;
    postToOtherWindows({
      type: "chat-popup",
      name,
      environmentId,
      threadId,
      focused: document.hasFocus(),
      place: { left: window.screenX, top: window.screenY },
    });
  };
  const leave = () => {
    isLeaving = true;
    savePopupBounds();
    postToOtherWindows({ type: "chat-popup-gone", name });
  };
  const comeBack = () => {
    isLeaving = false;
    say();
  };
  // Kept from the moment it opens, and as it was left: the next popup goes beside this one.
  const settle = () => {
    savePopupBounds();
    say();
  };
  settle();
  window.addEventListener("focus", say);
  window.addEventListener("blur", settle);
  window.addEventListener("pageshow", comeBack);
  window.addEventListener("pagehide", leave);
  const unsubscribe = onWindowMessage((message) => {
    if (message.type === "chat-popup-who") say();
  });
  return () => {
    window.removeEventListener("focus", say);
    window.removeEventListener("blur", settle);
    window.removeEventListener("pageshow", comeBack);
    window.removeEventListener("pagehide", leave);
    unsubscribe();
  };
}
