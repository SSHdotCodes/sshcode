import * as Schema from "effect/Schema";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";

import { isChatWindow } from "../chatWindow/chatWindowRole";
import { useLocalStorage, writeLocalStorageValue } from "./useLocalStorage";
import { useResizeDrag } from "./useResizeDrag";

// Null while no width is saved, so an unsaved width survives a responsive default changing.
const StoredWidthSchema = Schema.NullOr(Schema.Finite);

/**
 * Custom property the host element must size itself from. The drag handle sits
 * directly inside the host, and a drag writes this property on it each frame.
 */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width";

export interface UseResizableWidthOptions {
  /** localStorage key the persisted width is stored under. */
  readonly storageKey: string;
  readonly defaultWidth: number;
  readonly minWidth: number;
  readonly maxWidth: number;
  /**
   * Which edge of the host element carries the drag handle:
   *   - "left"  → panel grows leftward (right-anchored panels)
   *   - "right" → panel grows rightward (left-anchored panels)
   */
  readonly edge: "left" | "right";
}

export interface ResizableWidthHandlers {
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly "aria-valuemin": number;
  readonly "aria-valuemax": number;
  readonly "aria-valuenow": number;
}

/**
 * Width state for a side-anchored panel resized via a drag handle on the
 * specified edge. Width is read on mount or storage-key changes and persisted on
 * drag-end (not on every rAF tick — would otherwise be ~60 writes/sec).
 *
 * Panels that share a storage key follow each other's drags in this tab and in
 * others. During a drag the hook writes `RESIZABLE_WIDTH_PROPERTY` on the
 * handle's parent, so the panel follows the cursor in the same frame without
 * re-rendering the owner.
 */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number;
  readonly handlers: ResizableWidthHandlers;
} {
  const { defaultWidth, minWidth, maxWidth, edge } = options;
  // A chat's own window is smaller, so its panels have their own width instead of the main one's.
  const storageKey = isChatWindow() ? `${options.storageKey}:chat-window` : options.storageKey;

  const clamp = useCallback(
    (value: number): number => {
      if (!Number.isFinite(value)) return defaultWidth;
      return Math.max(minWidth, Math.min(maxWidth, value));
    },
    [defaultWidth, maxWidth, minWidth],
  );

  const [storedWidth] = useLocalStorage(storageKey, null, StoredWidthSchema);
  const clampedWidth = clamp(storedWidth ?? defaultWidth);
  const latestOptions = useRef({ clamp, storageKey, width: clampedWidth });
  useLayoutEffect(() => {
    latestOptions.current = { clamp, storageKey, width: clampedWidth };
  }, [clamp, clampedWidth, storageKey]);

  const { refresh, ...handlers } = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement;
    // A collapsible host animates width; live drag writes must not. The host
    // renders its own transition-duration, so override a property it leaves alone
    // and mark it so nested panel fade/slide transitions stay inert too.
    host?.style.setProperty("transition-property", "none");
    host?.setAttribute("data-panel-resizing", "true");
    return {
      width: clampedWidth,
      edge,
      resize(value) {
        const nextWidth = latestOptions.current.clamp(value);
        host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${nextWidth}px`);
        return nextWidth;
      },
      finish(finalWidth) {
        // Commit once at drag-end to avoid 60Hz localStorage writes.
        // A width storage rejects still applies for this session.
        writeLocalStorageValue(
          latestOptions.current.storageKey,
          finalWidth,
          null,
          StoredWidthSchema,
          {
            keepRejected: true,
          },
        );
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property");
        host?.removeAttribute("data-panel-resizing");
        // React skips the write when the rendered width did not change.
        if (!committed) {
          host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${latestOptions.current.width}px`);
        }
      },
    };
  }, storageKey);

  // Bounds can change mid-drag (sidebar opens, window narrows) and the render
  // rewrites the committed width, so re-apply the live pointer position.
  useLayoutEffect(refresh, [clamp, clampedWidth, refresh]);

  return {
    width: clampedWidth,
    handlers: {
      ...handlers,
      "aria-valuemin": Math.round(minWidth),
      "aria-valuemax": Math.round(maxWidth),
      "aria-valuenow": Math.round(clampedWidth),
    },
  };
}
