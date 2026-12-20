import { useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

const subscribeVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const isVisible = () => document.visibilityState !== "hidden";

/** Hold the unread boundary that was visible when this thread opened. */
export function useThreadVisitWatermark(
  threadKey: string,
  lastVisitedAt: string | null | undefined,
) {
  const lastDispatchedVisitRef = useRef<string | null>(null);
  const lastVisitDispatchAtRef = useRef(0);
  const [watermark, setWatermark] = useState<{
    threadKey: string;
    openedAt: string;
    lastVisitedAt: string | null;
  } | null>(null);
  const visible = useSyncExternalStore(subscribeVisibility, isVisible, () => true);
  const ready = lastVisitedAt !== undefined;
  const capture = useEffectEvent((key: string) => {
    setWatermark({
      threadKey: key,
      lastVisitedAt: lastVisitedAt ?? null,
      openedAt: new Date().toISOString(),
    });
  });
  // Activity reconnects layout effects when a kept chat is shown again. Capture
  // before the read receipt goes out, without resetting on its acknowledgement.
  useLayoutEffect(() => {
    if (!ready || !visible) return;
    lastDispatchedVisitRef.current = null;
    lastVisitDispatchAtRef.current = 0;
    capture(threadKey);
  }, [threadKey, ready, visible]);
  return {
    visible,
    visitWatermark: visible && watermark?.threadKey === threadKey ? watermark : null,
    lastDispatchedVisitRef,
    lastVisitDispatchAtRef,
  };
}
