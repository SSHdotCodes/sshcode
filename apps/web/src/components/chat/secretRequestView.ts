import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/** Key requests whose card elements can be seen now. The message box points only to the others. */
const seenCards = new Map<string, Set<HTMLElement>>();
const listeners = new Set<() => void>();
/** The request whose card takes the cursor as soon as it can be seen. */
let focusWhenSeen: string | null = null;
let stopFocusCancel: (() => void) | null = null;

/** Long enough for the timeline to draw the card or scroll it by. */
const HIDDEN_AFTER_MS = 300;
/** Enough visible pixels for a tall card (e.g. at 200% zoom) to count as in sight. */
const MIN_VISIBLE_PX = 80;

function isSeen(id: string): boolean {
  return (seenCards.get(id)?.size ?? 0) > 0;
}

function setSeen(id: string, card: HTMLElement, visible: boolean) {
  const wasSeen = isSeen(id);
  if (visible) {
    let cards = seenCards.get(id);
    if (!cards) {
      cards = new Set();
      seenCards.set(id, cards);
    }
    cards.add(card);
  } else {
    const cards = seenCards.get(id);
    if (cards) {
      cards.delete(card);
      if (cards.size === 0) seenCards.delete(id);
    }
  }
  if (isSeen(id) === wasSeen) return;
  for (const listener of listeners) listener();
}

function clearPendingFocus() {
  focusWhenSeen = null;
  stopFocusCancel?.();
  stopFocusCancel = null;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** For the card: keeps track of whether it can be seen above the message box. */
export function useSecretRequestCardRef(id: string) {
  return useCallback(
    (card: HTMLElement | null) => {
      if (!card) return;
      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries.at(-1);
          const ratio = entry?.intersectionRatio ?? 0;
          const visible =
            ratio >= 0.5 ||
            (entry?.isIntersecting !== false &&
              ratio > 0 &&
              (entry?.intersectionRect?.height ?? 0) >= MIN_VISIBLE_PX);
          setSeen(id, card, visible);
          if (!visible || focusWhenSeen !== id) return;
          clearPendingFocus();
          card
            .querySelector<HTMLElement>("input:enabled:not([type=radio]), button:enabled")
            ?.focus({ preventScroll: true });
        },
        { threshold: [0, 0.25, 0.5], rootMargin: "0px 0px -120px 0px" },
      );
      observer.observe(card);
      return () => {
        observer.disconnect();
        setSeen(id, card, false);
      };
    },
    [id],
  );
}

/**
 * Puts the cursor in the card once it can be seen. A paste would otherwise land in the message
 * box, which keeps and sends what it holds. Cancelled if the user types or clicks elsewhere first.
 */
export function focusSecretRequestWhenSeen(id: string) {
  clearPendingFocus();
  focusWhenSeen = id;
  if (typeof window === "undefined") return;
  const cancel = () => clearPendingFocus();
  window.addEventListener("keydown", cancel, true);
  window.addEventListener("pointerdown", cancel, true);
  stopFocusCancel = () => {
    window.removeEventListener("keydown", cancel, true);
    window.removeEventListener("pointerdown", cancel, true);
  };
}

/** Whether a pending request's card is out of sight. False while there is no request. */
export function useSecretRequestHidden(id: string | null): boolean {
  const visible = useSyncExternalStore(subscribe, () => id !== null && isSeen(id));
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  useEffect(() => {
    if (id === null || visible) return;
    const timer = setTimeout(() => setHiddenId(id), HIDDEN_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setHiddenId(null);
    };
  }, [id, visible]);
  return id !== null && !visible && hiddenId === id;
}
