import { PinIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Toggle } from "../components/ui/toggle";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";

/**
 * Keeps a chat's own window above the others. It stands where the main window has the button for
 * its chat list, so every header already leaves room for it.
 */
export function KeepOnTopToggle() {
  const bridge = window.desktopBridge?.chatWindow;
  const [keepOnTop, setKeepOnTop] = useState(false);
  useEffect(() => {
    void bridge?.getKeepOnTop().then(setKeepOnTop, () => undefined);
  }, [bridge]);
  if (!bridge) return null;
  return (
    <div className="pointer-events-none fixed top-[var(--workspace-controls-top)] left-[var(--workspace-controls-left)] z-50 ml-px flex h-[var(--workspace-topbar-height)] items-center">
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="pointer-events-auto flex shrink-0 [-webkit-app-region:no-drag]" />
          }
        >
          <Toggle
            pressed={keepOnTop}
            onPressedChange={(next) => {
              setKeepOnTop(next);
              bridge.setKeepOnTop(next).catch(() => setKeepOnTop(!next));
            }}
            aria-label="Keep on top"
            variant="ghost"
            size="sm"
          >
            <PinIcon className="size-4" />
          </Toggle>
        </TooltipTrigger>
        <TooltipPopup side="bottom">Keep on top</TooltipPopup>
      </Tooltip>
    </div>
  );
}
