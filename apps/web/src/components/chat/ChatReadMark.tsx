import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadLastVisitedAt } from "@t3tools/client-runtime/state/chat-order";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type RefObject, useEffect } from "react";

import { isMarkedUnreadWhileOpen, visitDispatchDelayMs } from "../../hooks/useThreadVisitWatermark";
import { useThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";

/** The soonest an opened chat is marked read, once it is drawn. */
const VISIT_AFTER_PAINT_MS = 50;

/**
 * Marks the open chat read for as long as it is on screen. A working chat's time moves with every
 * step, several times a second; this follows it on its own, so ChatView need not draw for it.
 */
export function ChatReadMark({
  threadRef,
  loadMissing,
  connectionPhase,
  visible,
  lastDispatchedVisitRef,
  lastVisitDispatchAtRef,
  failedVisitRef,
  seenCompletedAtRef,
}: {
  threadRef: ScopedThreadRef;
  loadMissing: boolean;
  connectionPhase: string | null | undefined;
  visible: boolean;
  lastDispatchedVisitRef: RefObject<string | null>;
  lastVisitDispatchAtRef: RefObject<number>;
  failedVisitRef: RefObject<string | null>;
  seenCompletedAtRef: RefObject<number | null>;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const thread = useThreadShell(threadRef, loadMissing);
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const localLastVisitedAt = useUiStateStore((store) => store.threadLastVisitedAtById[threadKey]);
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });

  useEffect(() => {
    if (!thread?.id || !visible) return;
    const threadUpdatedAt = Date.parse(thread.updatedAt);
    if (Number.isNaN(threadUpdatedAt)) return;
    const effectiveLastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAt,
    );
    const lastVisitedAt = effectiveLastVisitedAt ? Date.parse(effectiveLastVisitedAt) : NaN;
    const latestRunCompletedAtMs = thread.latestRun?.completedAt
      ? Date.parse(thread.latestRun.completedAt)
      : NaN;
    if (!Number.isNaN(lastVisitedAt) && lastVisitedAt >= threadUpdatedAt) {
      seenCompletedAtRef.current = latestRunCompletedAtMs;
      return;
    }
    if (
      isMarkedUnreadWhileOpen({
        lastVisitedAtMs: lastVisitedAt,
        latestCompletedAtMs: latestRunCompletedAtMs,
        seenCompletedAtMs: seenCompletedAtRef.current,
      })
    ) {
      return;
    }

    if (thread.lastVisitedAt !== undefined) {
      // Server-tracked visited state: record the watermark server-side so it
      // syncs across every device connected to the environment. Dedupe per
      // watermark — the effect re-runs before the command's echo lands. The
      // dedupe also keeps a mark-unread on the open thread sticky: the rewind
      // leaves updatedAt untouched, so the already-dispatched key skips a
      // fresh visit until new activity lands or the thread is reopened.
      const dispatchKey = `${threadKey}:${thread.updatedAt}`;
      if (lastDispatchedVisitRef.current === dispatchKey) return;
      // A computer that is away refuses the mark at once; reconnecting runs this again.
      if (connectionPhase !== "connected") return;
      const dispatch = () => {
        if (document.visibilityState === "hidden") return;
        lastDispatchedVisitRef.current = dispatchKey;
        lastVisitDispatchAtRef.current = Date.now();
        seenCompletedAtRef.current = latestRunCompletedAtMs;
        void Promise.resolve(
          visitThreadMutation({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, visitedAt: thread.updatedAt },
          }),
        ).then(
          (result) => {
            if (result._tag === "Failure" && lastDispatchedVisitRef.current === dispatchKey) {
              failedVisitRef.current = dispatchKey;
              lastDispatchedVisitRef.current = null;
              seenCompletedAtRef.current = null;
            }
          },
          () => {
            if (lastDispatchedVisitRef.current === dispatchKey) {
              failedVisitRef.current = dispatchKey;
              lastDispatchedVisitRef.current = null;
              seenCompletedAtRef.current = null;
            }
          },
        );
      };
      // Unread prominence only flips on run completions (hasUnseenCompletion),
      // so an unseen completion publishes immediately; mid-turn activity bumps
      // — several per second while a turn streams — ride a trailing throttle,
      // each rerun swapping the timer so the trailing dispatch carries the
      // newest watermark.
      const hasUnseenCompletion =
        !Number.isNaN(latestRunCompletedAtMs) &&
        (Number.isNaN(lastVisitedAt) || latestRunCompletedAtMs > lastVisitedAt);
      const delayMs = visitDispatchDelayMs({
        hasUnseenCompletion,
        failed: failedVisitRef.current === dispatchKey,
        elapsedMs: Date.now() - lastVisitDispatchAtRef.current,
      });
      const timer = setTimeout(dispatch, Math.max(delayMs, VISIT_AFTER_PAINT_MS));
      return () => clearTimeout(timer);
    }

    seenCompletedAtRef.current = latestRunCompletedAtMs;
    markThreadVisited(
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      thread.updatedAt,
    );
  }, [
    connectionPhase,
    localLastVisitedAt,
    markThreadVisited,
    threadKey,
    thread?.environmentId,
    thread?.id,
    thread?.lastVisitedAt,
    thread?.latestRun?.completedAt,
    thread?.updatedAt,
    visible,
    visitThreadMutation,
  ]);

  return null;
}
