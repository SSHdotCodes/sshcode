import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { useEffect, useState } from "react";

import type { ComposerSubmissionIntent } from "../../composer-logic";
import { SEND_DEADLINE_MS } from "./sendInFlight";

interface HeldSend {
  readonly threadKey: string;
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly draftFingerprint: string;
  readonly heldAtMs: number;
}

/**
 * A send pressed before its chat has loaded waits here and goes out once the chat is ready. The
 * draft stays in the composer meanwhile. It does not go out when it changed, or when the chat was
 * not ready in time (also one left before it loaded and opened again much later); `onNotSent`
 * says so.
 */
export function useSendWhenLoaded(input: {
  readonly threadKey: string;
  readonly ready: boolean;
  readonly readDraftFingerprint: () => string;
  readonly send: (mode: ComposerDispatchMode, intent: ComposerSubmissionIntent) => void;
  readonly onNotSent: (reason: "changed" | "late") => void;
}) {
  const { threadKey, ready, readDraftFingerprint, send, onNotSent } = input;
  const [held, setHeld] = useState<HeldSend | null>(null);
  const waiting = held !== null && held.threadKey === threadKey;
  useEffect(() => {
    if (held === null || !waiting) return;
    const giveUp = () => {
      setHeld(null);
      onNotSent("late");
    };
    const leftMs = held.heldAtMs + SEND_DEADLINE_MS - Date.now();
    if (leftMs <= 0) {
      giveUp();
      return;
    }
    if (!ready) {
      const timer = setTimeout(giveUp, leftMs);
      return () => clearTimeout(timer);
    }
    setHeld(null);
    if (readDraftFingerprint() === held.draftFingerprint)
      send(held.dispatchMode, held.submissionIntent);
    else onNotSent("changed");
  }, [held, onNotSent, readDraftFingerprint, ready, send, waiting]);
  return {
    waiting,
    hold: (dispatchMode: ComposerDispatchMode, submissionIntent: ComposerSubmissionIntent) =>
      setHeld({
        threadKey,
        dispatchMode,
        submissionIntent,
        draftFingerprint: readDraftFingerprint(),
        heldAtMs: Date.now(),
      }),
  };
}
