"use client";

import { Dialog as SheetPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useElementState } from "~/hooks/useElementState";
import { useKeptViewHidden } from "~/lib/keptViewHidden";
import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";

const Sheet = SheetPrimitive.Root;

const SheetPortal = SheetPrimitive.Portal;

// Sheets are docked panels, not dialogs: their layer (--z-sheet) sits under dialogs that open
// from inside them and under anything the app floats above panels.
function SheetBackdrop({ className, ...props }: SheetPrimitive.Backdrop.Props) {
  return (
    <SheetPrimitive.Backdrop
      className={cn(
        "fixed inset-0 z-(--z-sheet) bg-background/60 backdrop-blur-xs transition-opacity duration-200 ease-out motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0",
        className,
      )}
      data-slot="sheet-backdrop"
      {...props}
    />
  );
}

function SheetViewport({
  className,
  side,
  variant = "default",
  ...props
}: SheetPrimitive.Viewport.Props & {
  side?: "right" | "left" | "top" | "bottom";
  variant?: "default" | "inset";
}) {
  return (
    <SheetPrimitive.Viewport
      className={cn(
        "fixed inset-0 z-(--z-sheet) grid",
        side === "bottom" && "grid grid-rows-[1fr_auto] pt-12",
        side === "top" && "grid grid-rows-[auto_1fr] pb-12",
        side === "left" && "flex justify-start",
        side === "right" && "flex justify-end",
        variant === "inset" && "sm:p-4",
        className,
      )}
      data-slot="sheet-viewport"
      {...props}
    />
  );
}

/** True for an element in the sheet, or in a menu or dialog opened from it. */
function inSheetScope(element: Element | null, scope: string) {
  return !!element?.closest(`[data-sheet-scope="${scope}"]`);
}

/** In a row the closed modal must leave its arrow keys, Home and End to the app. */
function keepKeys(event: { preventBaseUIHandler: () => void }) {
  event.preventBaseUIHandler();
}

function SheetPopup({
  className,
  children,
  showCloseButton = true,
  scope,
  inline = false,
  keepMounted = false,
  transitionDurationMs,
  side = "right",
  variant = "default",
  style,
  ...props
}: SheetPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  /** Names a sheet that is also a panel of the page and draws where it stands in the tree. */
  scope?: string;
  /** Let such a panel take its place in the row without replacing its children. */
  inline?: boolean;
  keepMounted?: boolean;
  transitionDurationMs?: number;
  side?: "right" | "left" | "top" | "bottom";
  variant?: "default" | "inset";
}) {
  const transitionStyle =
    transitionDurationMs === undefined
      ? undefined
      : ({ transitionDuration: `${transitionDurationMs}ms` } satisfies CSSProperties);
  const instant = transitionDurationMs === 0;

  const viewHidden = useKeptViewHidden();
  const [place, setPlace] = useElementState<HTMLDivElement>();
  // Keep the popup's place and descendants stable. With the modal closed Base UI releases
  // focus and hides both wrappers. In a row they must still pass through the child's layout
  // and pointer events.
  const popup = (
    <>
      {!inline && (
        <SheetBackdrop
          className={
            instant
              ? "transition-none! data-ending-style:opacity-100! data-starting-style:opacity-100!"
              : undefined
          }
          style={transitionStyle}
        />
      )}
      <SheetViewport
        side={side}
        variant={variant}
        {...(inline && { hidden: false, className: "contents", style: { pointerEvents: "auto" } })}
      >
        <SheetPrimitive.Popup
          className={
            inline
              ? "contents"
              : cn(
                  "relative flex max-h-full min-h-0 w-full min-w-0 flex-col bg-popover not-dark:bg-clip-padding text-popover-foreground shadow-lg/5 transition-[opacity,translate] duration-200 ease-drawer motion-reduce:transition-none will-change-transform before:pointer-events-none before:absolute before:inset-0 before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:opacity-0 data-starting-style:opacity-0 max-sm:before:hidden dark:before:shadow-[0_-1px_--theme(--color-white/6%)] [-webkit-app-region:no-drag]",
                  side === "bottom" &&
                    "row-start-2 border-t data-ending-style:translate-y-8 data-starting-style:translate-y-8",
                  side === "top" &&
                    "data-ending-style:-translate-y-8 data-starting-style:-translate-y-8 border-b",
                  side === "left" &&
                    "data-ending-style:-translate-x-8 data-starting-style:-translate-x-8 w-[calc(100%-(--spacing(12)))] max-w-md border-e",
                  side === "right" &&
                    "col-start-2 w-[calc(100%-(--spacing(12)))] max-w-md border-s data-ending-style:translate-x-8 data-starting-style:translate-x-8",
                  variant === "inset" &&
                    "before:hidden sm:rounded-2xl sm:border sm:before:rounded-[calc(var(--radius-2xl)-1px)] sm:**:data-[slot=sheet-footer]:rounded-b-[calc(var(--radius-2xl)-1px)]",
                  instant &&
                    "transition-none! will-change-auto! data-ending-style:translate-x-0! data-starting-style:translate-x-0! data-ending-style:translate-y-0! data-starting-style:translate-y-0! data-ending-style:opacity-100! data-starting-style:opacity-100!",
                  className,
                )
          }
          data-slot={inline ? "sheet-inline" : "sheet-popup"}
          style={{ ...transitionStyle, ...style }}
          {...props}
          {...(inline && {
            hidden: false,
            role: undefined,
            "aria-label": undefined,
            tabIndex: undefined,
            onKeyDown: keepKeys,
          })}
        >
          {children}
          {showCloseButton && (
            <SheetPrimitive.Close
              aria-label="Close"
              className="absolute end-2 top-2"
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon />
            </SheetPrimitive.Close>
          )}
        </SheetPrimitive.Popup>
      </SheetViewport>
    </>
  );
  if (scope === undefined) {
    return (
      <SheetPortal hidden={viewHidden} keepMounted={keepMounted}>
        {popup}
      </SheetPortal>
    );
  }
  // The popup stands outside its own portal: Base UI takes what a closed modal's portal holds
  // out of the Tab order whenever focus leaves it. That leaves the portal to the menus and
  // dialogs opened from the panel, above everything else in the window.
  return (
    <>
      <div ref={setPlace} className="contents" data-sheet-scope={scope} />
      <SheetPortal data-sheet-scope={scope} hidden={viewHidden} keepMounted={keepMounted}>
        {place && createPortal(popup, place)}
        {/* Base UI hides the page behind an open sheet from screen readers, except around live
            regions. Menus that open from the sheet later land here and must stay readable. */}
        <span aria-live="off" hidden />
      </SheetPortal>
    </>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2 p-6 in-[[data-slot=sheet-popup]:has([data-slot=sheet-panel])]:pb-3 max-sm:pb-4",
        className,
      )}
      data-slot="sheet-header"
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
  return (
    <SheetPrimitive.Title
      className={cn("font-semibold text-xl leading-none", className)}
      data-slot="sheet-title"
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: SheetPrimitive.Description.Props) {
  return (
    <SheetPrimitive.Description
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="sheet-description"
      {...props}
    />
  );
}

export {
  inSheetScope,
  Sheet,
  SheetPortal,
  SheetBackdrop,
  SheetBackdrop as SheetOverlay,
  SheetPopup,
  SheetPopup as SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
};
