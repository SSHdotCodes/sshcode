import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ComposerSubmissionIntent } from "../../composer-logic";
import { useStableCallback } from "../../hooks/useStableCallback";

interface HeldFollowUp {
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
  readonly draftFingerprint: string;
  /** The message before it arrived. */
  readonly ready: boolean;
}

/** Why a held message is still in the composer. */
export type FollowUpNotSent = "changed" | "left";

/**
 * A send pressed while the message before it is still on its way. It waits until the computer
 * has that one, so the two keep their order, and then goes out by itself. The draft stays in the
 * composer meanwhile, and stays there when the earlier message fails.
 */
export function useFollowUpSend(input: {
  readonly threadKey: string;
  /** The earlier send still blocks this one. */
  readonly busy: boolean;
  readonly readDraftFingerprint: () => string;
  readonly send: (mode: ComposerDispatchMode, intent: ComposerSubmissionIntent) => void;
  readonly onNotSent: (reason: FollowUpNotSent) => void;
}) {
  const { threadKey, busy } = input;
  const readDraftFingerprint = useStableCallback(input.readDraftFingerprint);
  const send = useStableCallback(input.send);
  const onNotSent = useStableCallback(input.onNotSent);
  const [held, setHeld] = useState<HeldFollowUp | null>(null);
  const isHeldRef = useRef(false);

  useEffect(() => {
    if (held === null || !held.ready || busy) return;
    isHeldRef.current = false;
    setHeld(null);
    if (readDraftFingerprint() === held.draftFingerprint)
      send(held.dispatchMode, held.submissionIntent);
    else onNotSent("changed");
  }, [busy, held, onNotSent, readDraftFingerprint, send]);

  useEffect(
    () => () => {
      if (!isHeldRef.current) return;
      isHeldRef.current = false;
      setHeld(null);
      onNotSent("left");
    },
    [onNotSent, threadKey],
  );

  return {
    waiting: held !== null,
    hold: useCallback(
      (dispatchMode: ComposerDispatchMode, submissionIntent: ComposerSubmissionIntent) => {
        isHeldRef.current = true;
        const draftFingerprint = readDraftFingerprint();
        setHeld({ dispatchMode, submissionIntent, draftFingerprint, ready: false });
      },
      [readDraftFingerprint],
    ),
    /** The earlier send is over. */
    settle: useCallback((delivered: boolean) => {
      if (!isHeldRef.current) return;
      if (delivered) {
        setHeld((current) => current && { ...current, ready: true });
        return;
      }
      // The notice about the earlier message says that this one was kept.
      isHeldRef.current = false;
      setHeld(null);
    }, []),
  };
}
