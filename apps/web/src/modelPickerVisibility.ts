import { isRenderedElement } from "./components/chat/keptChatViews";

const MODEL_PICKER_CONTENT_SELECTOR = "[data-model-picker-content]";

/**
 * Model-picker visibility is already represented by the mounted popover; one in a hidden
 * kept chat does not count.
 * Shortcut arbitration reads that source directly instead of mirroring it in
 * a second React or external store.
 */
export function isModelPickerOpen(): boolean {
  return (
    typeof document !== "undefined" &&
    Array.from(document.querySelectorAll(MODEL_PICKER_CONTENT_SELECTOR)).some(isRenderedElement)
  );
}
