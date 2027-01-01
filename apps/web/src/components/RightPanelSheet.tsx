import { type ReactNode, useRef, useSyncExternalStore } from "react";

import { inSheetScope, Sheet, SheetPopup } from "./ui/sheet";

const SCOPE = "side-panel";

// A sheet mounted above another modal would make the open dialog inert.
// Wait for focus to leave that popup before enabling the sheet's focus trap.
function outsidePopupFocused() {
  const active = document.activeElement;
  return (
    !!active?.closest('[role="dialog"],[role="alertdialog"],[role="menu"]') &&
    !inSheetScope(active, SCOPE)
  );
}

function watchPopupFocus(update: () => void) {
  const check = () => queueMicrotask(update);
  document.addEventListener("focusin", check);
  document.addEventListener("focusout", check);
  return () => {
    document.removeEventListener("focusin", check);
    document.removeEventListener("focusout", check);
  };
}

const noPopup = () => false;
const skipWatch = () => () => {};

export function RightPanelSheet(props: {
  sheet: boolean;
  animationDurationMs: number;
  children: ReactNode;
  open: boolean;
  onClose: () => void;
}) {
  // The tab tree stays in place at both widths, so opening the sheet must leave
  // focus in it, and in the menus and dialogs opened from it, alone.
  const popup = useRef<HTMLDivElement>(null);
  const requested = props.sheet && props.open;
  const blocked = useSyncExternalStore(
    requested ? watchPopupFocus : skipWatch,
    requested ? outsidePopupFocused : noPopup,
    noPopup,
  );
  return (
    <Sheet
      open={requested && !blocked}
      onOpenChange={(open) => {
        if (props.sheet && !open) {
          props.onClose();
        }
      }}
    >
      <SheetPopup
        scope={SCOPE}
        inline={!props.sheet}
        finalFocus={props.sheet}
        ref={popup}
        // The first button closes a tab, which may even be scrolled out of sight.
        initialFocus={() => {
          if (inSheetScope(document.activeElement, SCOPE)) return false;
          return (
            popup.current?.querySelector<HTMLElement>(
              '[data-right-panel-activate-tab][aria-current="true"]',
            ) ?? true
          );
        }}
        aria-label="Side panel"
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        className="w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0 wco:mt-(--workspace-topbar-height) wco:h-[calc(100%-var(--workspace-topbar-height))] wco:max-h-[calc(100%-var(--workspace-topbar-height))]"
      >
        {props.children}
      </SheetPopup>
    </Sheet>
  );
}
