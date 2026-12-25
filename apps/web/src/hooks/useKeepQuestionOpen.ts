import {
  shouldKeepQuestionOpen,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";

/**
 * Tells the server the user is working on a question card, so it does not answer the card itself
 * meanwhile. Every pick, letter, step and file counts, and so does opening the card.
 */
export function useKeepQuestionOpen(input: {
  readonly question: Pick<
    ThreadPendingUserInput,
    "createdAt" | "questions" | "requestId" | "responseCapability"
  > | null;
  readonly answers: unknown;
  readonly questionIndex: number;
  readonly attachments: unknown;
  /** Null when this server or connection cannot be told. */
  readonly keepOpen: ((requestId: RuntimeRequestId) => void) | null;
}): void {
  const { question, answers, questionIndex, attachments, keepOpen } = input;
  const last = useRef<{ readonly requestId: RuntimeRequestId; readonly at: number } | null>(null);
  const onWork = useEffectEvent(() => {
    if (question === null || keepOpen === null) return;
    const now = Date.now();
    const lastKeptOpenAt =
      last.current?.requestId === question.requestId ? last.current.at : undefined;
    if (!shouldKeepQuestionOpen(question, lastKeptOpenAt, now)) return;
    last.current = { requestId: question.requestId, at: now };
    keepOpen(question.requestId);
  });
  const requestId = question?.requestId;
  const canKeepOpen = keepOpen !== null;
  useEffect(() => {
    if (requestId !== undefined && canKeepOpen) onWork();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The rest is what the user changes.
  }, [requestId, canKeepOpen, answers, questionIndex, attachments]);
}
