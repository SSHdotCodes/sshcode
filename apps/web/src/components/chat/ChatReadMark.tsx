import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadLastVisitedAt } from "@t3tools/client-runtime/state/chat-order";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";

import { appWindowHasFocus, subscribeAppAttention } from "../../appAttention";
import {
  isMarkedUnreadWhileOpen,
  ThreadVisitContext,
  useThreadVisitWatermark,
  visitDispatchDelayMs,
} from "../../hooks/useThreadVisitWatermark";
import { useThreadShell } from "../../state/entities";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useUiStateStore } from "../../uiStateStore";

interface ChatVisitProps {
  threadRef: ScopedThreadRef;
  loadMissing: boolean;
  connectionPhase: string | null | undefined;
}

/** Reopening refreshes the unread boundary in the timeline without redrawing the whole chat. */
export function ChatVisit({
  children,
  ready,
  ...props
}: ChatVisitProps & {
  children: ReactNode;
  ready: boolean;
}) {
  const registry = use(RegistryContext);
  const key = scopedThreadKey(props.threadRef);
  const { visitWatermark, ...readMark } = useThreadVisitWatermark(key, ready, () => {
    // A kept pane reconnects layout effects before its store subscriptions catch up.
    const shell = registry.get(environmentThreadShells.threadShellAtom(props.threadRef));
    return resolveThreadLastVisitedAt(
      shell?.lastVisitedAt,
      useUiStateStore.getState().threadLastVisitedAtById[key],
    );
  });
  return (
    <ThreadVisitContext value={visitWatermark}>
      {children}
      <ChatReadMark {...props} {...readMark} />
    </ThreadVisitContext>
  );
}

/** The soonest an opened chat is marked read, once it is drawn. */
const VISIT_AFTER_PAINT_MS = 50;

interface WaitingVisit {
  readonly send: () => unknown;
  readonly since: number;
  readonly painted: (() => unknown) | undefined;
}

// A newer step can arrive just as the person leaves. Keep the last one they had time to see.
function paintedVisit(waiting: WaitingVisit | null) {
  return waiting && Date.now() - waiting.since >= VISIT_AFTER_PAINT_MS
    ? waiting.send
    : waiting?.painted;
}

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
}: ChatVisitProps & {
  visible: boolean;
  lastDispatchedVisitRef: RefObject<string | null>;
  lastVisitDispatchAtRef: RefObject<number>;
  failedVisitRef: RefObject<string | null>;
  seenCompletedAtRef: RefObject<number | null>;
}) {
  const threadKey = scopedThreadKey(threadRef);
  const registry = use(RegistryContext);
  const focused = useSyncExternalStore(subscribeAppAttention, appWindowHasFocus);
  const thread = useThreadShell(threadRef, loadMissing);
  const markThreadVisited = useUiStateStore((store) => store.markThreadVisited);
  const localLastVisitedAt = useUiStateStore((store) => store.threadLastVisitedAtById[threadKey]);
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });

  const waitingVisitRef = useRef<WaitingVisit | null>(null);

  // Leaving drops the timer below, and the steps read since the last mark would come back as new.
  useEffect(
    () => () => {
      const send = paintedVisit(waitingVisitRef.current);
      waitingVisitRef.current = null;
      void send?.();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each of them ends the look at this chat.
    [threadKey, visible, focused],
  );

  useEffect(() => {
    const previous = waitingVisitRef.current;
    waitingVisitRef.current = null;
    if (!thread?.id || !visible || !focused) return;
    // On reveal the first effect can still see the old read receipt. Wait for its
    // subscription to catch up before counting that reply as seen on this visit.
    if (seenCompletedAtRef.current === null) {
      const current = registry.get(environmentThreadShells.threadShellAtom(threadRef));
      if (current && current.lastVisitedAt !== thread.lastVisitedAt) return;
      if (
        thread.lastVisitedAt === undefined &&
        useUiStateStore.getState().threadLastVisitedAtById[threadKey] !== localLastVisitedAt
      )
        return;
    }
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
      const visit = () =>
        visitThreadMutation({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, visitedAt: thread.updatedAt },
        });
      const dispatch = () => {
        waitingVisitRef.current = null;
        if (!appWindowHasFocus()) return;
        lastDispatchedVisitRef.current = dispatchKey;
        lastVisitDispatchAtRef.current = Date.now();
        seenCompletedAtRef.current = latestRunCompletedAtMs;
        void Promise.resolve(visit()).then(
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
      // The chat was on screen when its reply ended: waiting now would count it as unread for a blink.
      if (delayMs === 0 && hasUnseenCompletion && seenCompletedAtRef.current !== null) {
        dispatch();
        return;
      }
      // Only after a first mark in this visit: passing through a chat does not read it.
      if (!hasUnseenCompletion && lastVisitDispatchAtRef.current > 0)
        waitingVisitRef.current = {
          send: visit,
          since: Date.now(),
          painted: paintedVisit(previous),
        };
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
    failedVisitRef,
    focused,
    lastDispatchedVisitRef,
    lastVisitDispatchAtRef,
    localLastVisitedAt,
    markThreadVisited,
    registry,
    seenCompletedAtRef,
    threadKey,
    threadRef,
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
