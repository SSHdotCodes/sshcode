import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

interface ResizeSession {
  width: number;
  edge: "left" | "right";
  axis?: "x" | "y";
  resize: (width: number) => number;
  finish: (width: number, moved: boolean) => void;
  /** Runs on every end; `committed` is false when the drag was abandoned without `finish`. */
  cleanup?: (committed: boolean) => void;
}

const KEY_STEP = 16;
const LONG_KEY_STEP = 64;
const KEY_DIRECTIONS: Record<string, readonly ["x" | "y", -1 | 1] | undefined> = {
  ArrowLeft: ["x", -1],
  ArrowRight: ["x", 1],
  ArrowUp: ["y", -1],
  ArrowDown: ["y", 1],
};

/** Shared pointer lifecycle for side panels, including interrupted and sub-frame drags. */
export function useResizeDrag<T extends HTMLElement>(
  start: (event: { readonly currentTarget: T }) => ResizeSession | null,
  resetKey?: string,
) {
  const drag = useRef<{
    session: ResizeSession;
    target: T;
    pointerId: number;
    startX: number;
    pendingX: number;
    width: number;
    moved: boolean;
    frame: number | null;
  } | null>(null);

  const flush = useCallback(() => {
    const active = drag.current;
    if (!active) return;
    const delta = (active.pendingX - active.startX) * (active.session.edge === "left" ? -1 : 1);
    active.moved ||= Math.abs(delta) > 2;
    active.width = active.session.resize(active.session.width + delta);
  }, []);

  const finish = useCallback(
    (commit = true) => {
      const active = drag.current;
      if (!active) return;
      if (active.frame !== null) cancelAnimationFrame(active.frame);
      if (commit) flush();
      // Release can synchronously dispatch lostpointercapture.
      drag.current = null;
      try {
        if (active.target.hasPointerCapture(active.pointerId)) {
          active.target.releasePointerCapture(active.pointerId);
        }
      } catch {
        // Capture may already have been released by the browser.
      }
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      active.session.cleanup?.(commit);
      if (commit) active.session.finish(active.width, active.moved);
    },
    [flush],
  );

  const previousResetKey = useRef(resetKey);
  useLayoutEffect(() => {
    if (previousResetKey.current !== resetKey) {
      finish(false);
      previousResetKey.current = resetKey;
    }
  }, [finish, resetKey]);

  useEffect(() => {
    const onBlur = () => finish();
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("blur", onBlur);
      finish(false);
    };
  }, [finish]);

  const end = (event: PointerEvent<T>, usePosition: boolean) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    if (usePosition) active.pendingX = active.session.axis === "y" ? event.clientY : event.clientX;
    finish();
  };

  return {
    /** Re-applies the pointer position to an active drag, e.g. after its bounds change. */
    refresh: flush,
    onPointerDown(event: PointerEvent<T>) {
      if (event.button !== 0 || drag.current) return;
      const session = start(event);
      if (!session) return;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        session.cleanup?.(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      drag.current = {
        session,
        target: event.currentTarget,
        pointerId: event.pointerId,
        startX: session.axis === "y" ? event.clientY : event.clientX,
        pendingX: session.axis === "y" ? event.clientY : event.clientX,
        width: session.width,
        moved: false,
        frame: null,
      };
      document.body.style.cursor = session.axis === "y" ? "row-resize" : "col-resize";
      document.body.style.userSelect = "none";
    },
    onPointerMove(event: PointerEvent<T>) {
      const active = drag.current;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      active.pendingX = active.session.axis === "y" ? event.clientY : event.clientX;
      active.moved ||= Math.abs(active.pendingX - active.startX) > 2;
      if (active.frame !== null) return;
      active.frame = requestAnimationFrame(() => {
        active.frame = null;
        flush();
      });
    },
    /** For a handle that can have the focus: an arrow key is a short drag, a long one with Shift. */
    onKeyDown(event: KeyboardEvent<T>) {
      const direction = KEY_DIRECTIONS[event.key];
      if (!direction || drag.current) return;
      const session = start(event);
      if (!session) return;
      const [axis, sign] = direction;
      if (axis !== (session.axis ?? "x")) {
        session.cleanup?.(false);
        return;
      }
      event.preventDefault();
      const step = sign * (event.shiftKey ? LONG_KEY_STEP : KEY_STEP);
      const width = session.resize(session.width + (session.edge === "left" ? -step : step));
      session.cleanup?.(true);
      session.finish(width, false);
    },
    onPointerUp: (event: PointerEvent<T>) => end(event, true),
    onPointerCancel: (event: PointerEvent<T>) => end(event, false),
    onLostPointerCapture: (event: PointerEvent<T>) => end(event, false),
  };
}
