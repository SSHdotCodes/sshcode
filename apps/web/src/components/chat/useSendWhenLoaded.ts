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
 * draft stays in the composer meanwhile: if it changed, the person reviews it instead, and a chat
 * left before it loaded keeps its draft unsent when it is opened again much later.
 */
export function useSendWhenLoaded(input: {
  readonly threadKey: string;
  readonly ready: boolean;
  readonly readDraftFingerprint: () => string;
  readonly send: (mode: ComposerDispatchMode, intent: ComposerSubmissionIntent) => void;
  readonly onDraftChanged: () => void;
}) {
  const { threadKey, ready, readDraftFingerprint, send, onDraftChanged } = input;
  const [held, setHeld] = useState<HeldSend | null>(null);
  const waiting = held !== null && held.threadKey === threadKey;
  useEffect(() => {
    if (held === null || !ready || !waiting) return;
    setHeld(null);
    if (Date.now() - held.heldAtMs > SEND_DEADLINE_MS) return;
    if (readDraftFingerprint() === held.draftFingerprint)
      send(held.dispatchMode, held.submissionIntent);
    else onDraftChanged();
  }, [held, onDraftChanged, readDraftFingerprint, ready, send, waiting]);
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
