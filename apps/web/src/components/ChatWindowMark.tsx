import type { ScopedThreadRef } from "@t3tools/contracts";
import { AppWindowIcon } from "lucide-react";

import { bringChatWindowForward } from "../chatWindow/chatWindows";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/** On a chat's row while the chat has a window of its own: brings that window forward. */
export function ChatWindowMark({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-thread-selection-safe
            aria-label="Open in its own window"
            className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              bringChatWindowForward(threadRef);
            }}
          />
        }
      >
        <AppWindowIcon aria-hidden className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Open in its own window</TooltipPopup>
    </Tooltip>
  );
}
