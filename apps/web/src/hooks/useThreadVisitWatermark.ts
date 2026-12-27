import {
  createContext,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const isVisible = () => document.visibilityState !== "hidden";

const VISIT_DISPATCH_THROTTLE_MS = 10_000;

/**
 * How long a read mark waits. An unseen reply is marked at once, streaming updates ride the
 * throttle, and so does a mark that failed: taking it back makes the chat unread again, so
 * retrying at once would loop without end.
 */
export function visitDispatchDelayMs(input: {
  readonly hasUnseenCompletion: boolean;
  readonly failed: boolean;
  readonly elapsedMs: number;
}): number {
  if (input.hasUnseenCompletion && !input.failed) return 0;
  return Math.max(0, VISIT_DISPATCH_THROTTLE_MS - input.elapsedMs);
}

/**
 * Whether the chat on screen was marked unread by hand: this visit already saw its last reply,
 * and the read mark now sits just before it, which is what Mark unread writes. Changes that are
 * not a new reply (a pin, a rename) must not read it again; a new reply or reopening does.
 */
export function isMarkedUnreadWhileOpen(input: {
  readonly lastVisitedAtMs: number;
  readonly latestCompletedAtMs: number;
  readonly seenCompletedAtMs: number | null;
}): boolean {
  return (
    input.seenCompletedAtMs === input.latestCompletedAtMs &&
    input.lastVisitedAtMs === input.latestCompletedAtMs - 1
  );
}

export const ThreadVisitContext =
  createContext<ReturnType<typeof useThreadVisitWatermark>["visitWatermark"]>(null);

/** Hold the unread boundary that was visible when this thread opened. */
export function useThreadVisitWatermark(
  threadKey: string,
  ready: boolean,
  readLastVisitedAt: () => string | null | undefined,
) {
  const lastDispatchedVisitRef = useRef<string | null>(null);
  const lastVisitDispatchAtRef = useRef(0);
  const failedVisitRef = useRef<string | null>(null);
  /** When the last reply read during this visit finished. */
  const seenCompletedAtRef = useRef<number | null>(null);
  const [watermark, setWatermark] = useState<{
    threadKey: string;
    openedAt: string;
    lastVisitedAt: string | null;
  } | null>(null);
  const visible = useSyncExternalStore(subscribeVisibility, isVisible, () => true);
  const capture = useEffectEvent((key: string) => {
    setWatermark({
      threadKey: key,
      lastVisitedAt: readLastVisitedAt() ?? null,
      openedAt: new Date().toISOString(),
    });
  });
  // Activity reconnects layout effects when a kept chat is shown again. Capture
  // before the read receipt goes out, without resetting on its acknowledgement.
  useLayoutEffect(() => {
    if (!ready || !visible) return;
    lastDispatchedVisitRef.current = null;
    lastVisitDispatchAtRef.current = 0;
    seenCompletedAtRef.current = null;
    capture(threadKey);
  }, [threadKey, ready, visible]);
  return {
    visible,
    visitWatermark: visible && watermark?.threadKey === threadKey ? watermark : null,
    lastDispatchedVisitRef,
    lastVisitDispatchAtRef,
    failedVisitRef,
    seenCompletedAtRef,
  };
}
