import type { MessageId, RuntimeRequestId } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { SessionPhase, Thread } from "../../types";
import {
  ACCEPTED_SEND_SHOWN_WITHIN_MS,
  createLocalDispatchSnapshot,
  hasServerAcknowledgedLocalDispatch,
  type LocalDispatchSnapshot,
} from "../ChatView.logic";

/** A message on its way: from pressing Send until the chat shows it, or the send fails. */
export function useLocalDispatchState(input: {
  activeThread: Thread | undefined;
  activeLatestRun: Thread["latestRun"] | null;
  latestUserMessageId: MessageId | null;
  serverUserItems: ReadonlyArray<{ readonly messageId: MessageId }>;
  phase: SessionPhase;
  activePendingApproval: RuntimeRequestId | null;
  activePendingUserInput: RuntimeRequestId | null;
  threadError: string | null | undefined;
}) {
  const [localDispatch, setLocalDispatch] = useState<LocalDispatchSnapshot | null>(null);

  const resetLocalDispatch = useCallback((messageId?: MessageId) => {
    setLocalDispatch((current) =>
      messageId === undefined || current?.messageId === messageId ? null : current,
    );
  }, []);

  /** Ends the send, but keeps showing it until the chat does. */
  const acceptLocalDispatch = useCallback((messageId: MessageId) => {
    setLocalDispatch((current) =>
      current?.messageId === messageId ? { ...current, accepted: true } : current,
    );
  }, []);
  const acceptedMessageId = localDispatch?.accepted ? localDispatch.messageId : undefined;
  useEffect(() => {
    if (acceptedMessageId === undefined) return;
    const timeout = setTimeout(
      () => resetLocalDispatch(acceptedMessageId),
      ACCEPTED_SEND_SHOWN_WITHIN_MS,
    );
    return () => clearTimeout(timeout);
  }, [acceptedMessageId, resetLocalDispatch]);

  const serverAcknowledgedLocalDispatch = useMemo(
    () =>
      hasServerAcknowledgedLocalDispatch({
        localDispatch,
        phase: input.phase,
        latestRun: input.activeLatestRun,
        latestUserMessageId: input.latestUserMessageId,
        serverUserItems: input.serverUserItems,
        runtime: input.activeThread?.runtime ?? null,
        hasPendingApproval: input.activePendingApproval !== null,
        hasPendingUserInput: input.activePendingUserInput !== null,
        threadError: input.threadError,
      }),
    [
      input.activeLatestRun,
      input.latestUserMessageId,
      input.activePendingApproval,
      input.activePendingUserInput,
      input.activeThread?.runtime,
      input.phase,
      input.serverUserItems,
      input.threadError,
      localDispatch,
    ],
  );
  const activeLocalDispatch = serverAcknowledgedLocalDispatch ? null : localDispatch;
  // A later steer or a history window change must not revive a cleared dispatch.
  if (localDispatch !== null && serverAcknowledgedLocalDispatch) setLocalDispatch(null);
  const beginLocalDispatch = useCallback(
    (options?: {
      messageId?: MessageId;
      preparingWorktree?: boolean;
      submissionIntent?: ComposerSubmissionIntent;
    }) => {
      const preparingWorktree = Boolean(options?.preparingWorktree);
      setLocalDispatch((current) => {
        if (current && current.messageId === options?.messageId) {
          const submissionIntent = options?.submissionIntent ?? current.submissionIntent;
          return current.preparingWorktree === preparingWorktree &&
            current.submissionIntent === submissionIntent
            ? current
            : { ...current, preparingWorktree, submissionIntent };
        }
        return createLocalDispatchSnapshot(input.activeThread, {
          ...options,
          latestUserMessageId: input.latestUserMessageId,
        });
      });
    },
    [input.activeThread, input.latestUserMessageId],
  );

  return {
    beginLocalDispatch,
    acceptLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt: activeLocalDispatch?.startedAt ?? null,
    localDispatchAccepted: activeLocalDispatch?.accepted === true,
    isPreparingWorktree: activeLocalDispatch?.preparingWorktree ?? false,
    isSendBusy: activeLocalDispatch !== null,
    backgroundSubmissionPending: activeLocalDispatch?.submissionIntent === "background",
  };
}
