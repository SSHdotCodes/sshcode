/** How long the pointer rests on a control before its content is fetched; links wait about as long. */
const REST_MS = 60;

/** There is one pointer, so at most one control waits for it to rest. */
let resting: ReturnType<typeof setTimeout> | undefined;

/**
 * Handlers for a control whose content takes a moment to load: `prepare` runs once the pointer
 * rests on it or the keyboard reaches it, so the click finds the content there. A pointer that
 * only passes over starts nothing. `prepare` may run again, so it must be cheap when all is ready.
 */
export function prepareOnHover(prepare: () => void) {
  const cancel = () => clearTimeout(resting);
  return {
    onPointerEnter: (event?: { readonly pointerType: string }) => {
      // A finger also enters before a scroll, without hovering.
      if (event?.pointerType === "touch") return;
      cancel();
      resting = setTimeout(prepare, REST_MS);
    },
    onPointerLeave: cancel,
    onFocus: () => {
      cancel();
      prepare();
    },
  };
}
