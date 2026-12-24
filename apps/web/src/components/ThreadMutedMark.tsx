import { BellOffIcon } from "lucide-react";

import { cn } from "../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

/** Marks a chat whose notifications the user muted, in chat rows and boxes. */
export function ThreadMutedMark({ className }: { readonly className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label="Notifications muted"
            className={cn("inline-flex shrink-0 items-center text-muted-foreground/65", className)}
          />
        }
      >
        <BellOffIcon aria-hidden className="size-3" />
      </TooltipTrigger>
      <TooltipPopup side="top">Notifications muted</TooltipPopup>
    </Tooltip>
  );
}
