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

  return {
    ...composerFloatingLayerProps,
    finalFocus: composerRef
      ? () => {
          const activeElement = document.activeElement;
          if (activeElement !== document.body && !isInsideComposerFloatingLayer(activeElement)) {
            return false;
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
