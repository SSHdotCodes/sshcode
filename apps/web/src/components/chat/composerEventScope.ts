import { type FocusEvent, type KeyboardEvent, useRef } from "react";
import { useComposerHandleContext } from "../../composerHandleContext";

const COMPOSER_FLOATING_LAYER_SELECTOR = [
  '[data-composer-drawer-layer="true"]',
  '[data-chat-composer-floating-layer="true"]',
].join(",");

export const composerFloatingLayerProps = {
  "data-chat-composer-floating-layer": "true",
} as const;

export function useComposerMenuProps() {
  const composerRef = useComposerHandleContext();
  const opener = useRef<HTMLElement | null>(null);
  const cancelled = useRef(false);

  return {
    ...composerFloatingLayerProps,
    // A shortcut can open the menu while a draft has a selection. Tab reaches
    // the trigger first. Escape should return to whichever one we left.
    onFocusCapture: ({ relatedTarget }: FocusEvent) => {
      if (isInsideComposerFloatingLayer(relatedTarget)) return;
      opener.current = relatedTarget instanceof HTMLElement ? relatedTarget : null;
      cancelled.current = false;
    },
    onKeyDownCapture: (event: KeyboardEvent) => {
      cancelled.current = event.key === "Escape" && !event.nativeEvent.isComposing;
    },
    onPointerDownCapture: () => {
      cancelled.current = false;
    },
    finalFocus: composerRef
      ? () => {
          // The model shortcut also toggles the picker off without an Escape.
          const target =
            cancelled.current || opener.current?.dataset.testid === "composer-editor"
              ? opener.current
              : null;
          opener.current = null;
          cancelled.current = false;
          const activeElement = document.activeElement;
          if (activeElement !== document.body && !isInsideComposerFloatingLayer(activeElement)) {
            return false;
          }
          if (target?.isConnected && target !== document.body && !target.matches(":disabled")) {
            return target;
          }
          composerRef.current?.focusAtEnd();
          return false;
        }
      : undefined,
  };
}

/** For a dialog opened from the message box: closing it puts you back there, not on the Add button. */
export function useComposerDialogFinalFocus() {
  const composerRef = useComposerHandleContext();
  return composerRef
    ? () => {
        composerRef.current?.focusAtEnd();
        return false;
      }
    : undefined;
}

export function isInsideComposerFloatingLayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(COMPOSER_FLOATING_LAYER_SELECTOR) !== null;
}

// Banners, the approval row, and the tasks badge dock above the surface. A
// pointer or focus landing on one of them acts on that control and must not
// expand a resting or collapsed composer.
export function isInsideCollapsedComposerControls(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('[data-chat-composer-collapsed-controls="true"]') !== null
  );
}

export function isInsideRestingComposerControlScope(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.closest('[data-chat-composer-resting-controls="true"]') !== null ||
      target.closest('[data-chat-composer-resting-images="true"]') !== null ||
      target.closest("[data-composer-context-control]") !== null ||
      isInsideComposerFloatingLayer(target))
  );
}

/**
 * Whether a letter typed on the right panel's launcher is one of the shortcuts it shows.
 * Typing anywhere else, or any other letter, still goes to the composer.
 */
export function isSurfaceLauncherShortcut(target: EventTarget | null, key: string): boolean {
  const launcher =
    target instanceof Element ? target.closest("[data-surface-launcher-keys]") : null;
  const keys = launcher?.getAttribute("data-surface-launcher-keys") ?? "";
  return key.length === 1 && keys.toLowerCase().includes(key.toLowerCase());
}
