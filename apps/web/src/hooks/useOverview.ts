import { useAtomValue } from "@effect/atom-react";
import {
  currentOverviewThread,
  makeOverviewThreadId,
  OVERVIEW_ENABLED_STORAGE_KEY,
  overviewRetryMessageId,
  overviewConversation,
  overviewFailure,
  overviewMessageText,
  type OverviewEntry,
} from "@t3tools/client-runtime/overview";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  OVERVIEW_THREAD_TITLE,
  isLiveSubagentShell,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import { stoppableRunId } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useComposerDraftStore } from "../composerDraftStore";
import { overviewDraftTarget, returnOverviewQuestion } from "../lib/overviewComposer";
import { newMessageId, randomUUID } from "../lib/utils";
import { useThreadProjection } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useLocalStorage } from "./useLocalStorage";
import { useNowMinute } from "./useNowMinute";
import { useScratchProject } from "./useScratchProject";

const NO_SNAPSHOT_ATOM = Atom.make<OrchestrationV2ShellSnapshot | null>(null).pipe(
  Atom.withLabel("overview:no-snapshot"),
);

export function useOverviewEnabled() {
  return useLocalStorage(OVERVIEW_ENABLED_STORAGE_KEY, true, Schema.Boolean);
}

/**
 * The machine's Overview conversation, which keeps its history, and sending to
 * it on `selection`. A conversation started on another account is left alone.
 */
export function useOverview(
  environmentId: EnvironmentId | null,
  selection: ModelSelection | null,
  fallback?: ModelSelection,
) {
  const snapshot = useAtomValue(
    environmentId === null ? NO_SNAPSHOT_ATOM : threadEnvironment.snapshotAtom(environmentId),
  );
  const thread = useMemo(() => currentOverviewThread(snapshot?.threads ?? []), [snapshot]);
  const projection = useThreadProjection(
    environmentId === null || thread === null ? null : { environmentId, threadId: thread.id },
  )?.projection;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const interruptTurn = useOrchestrationCommand(threadEnvironment.interruptTurn);
  const { openScratchProject } = useScratchProject();
  // Shown until the server echoes the message back.
  const [pending, setPending] = useState<{
    id: MessageId;
    text: string;
    retry: boolean;
    instanceId: ModelSelection["instanceId"];
    context?: OrchestrationMessageContext;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const conversation = useMemo(
    () => overviewConversation(projection ?? { messages: [] }),
    [projection],
  );
  const stored = conversation.entries;
  const awaitingEcho =
    pending !== null &&
    error === null &&
    !projection?.messages.some((message) => message.id === pending.id);
  const entries: ReadonlyArray<OverviewEntry> =
    awaitingEcho && !pending.retry
      ? [
          ...stored,
          {
            id: pending.id,
            role: "user",
            text: overviewMessageText(pending.text, pending.context),
            streaming: false,
          },
        ]
      : stored;
  const working =
    awaitingEcho ||
    (projection
      ? conversation.working
      : thread !== null && (thread.activeRunId !== null || isLiveSubagentShell(thread)));

  const submit = useCallback(
    async (
      text: string,
      context: OrchestrationMessageContext | undefined,
      messageId: MessageId,
      chosen: ModelSelection,
      retry: boolean,
    ) => {
      const trimmed = text.trim();
      if (environmentId === null || trimmed.length === 0) return;
      const createdAt = new Date().toISOString();
      const message = {
        messageId,
        role: "user" as const,
        text: trimmed,
        attachments: [],
        ...(context ? { context } : {}),
      };
      // The failed first try put its words back in the box; this try sends them after all.
      const drafts = useComposerDraftStore.getState();
      const target = overviewDraftTarget(environmentId);
      if (retry && drafts.getComposerDraft(target)?.prompt === trimmed)
        drafts.clearComposerContent(target);
      setError(null);
      setPending({
        id: messageId,
        text: trimmed,
        retry,
        instanceId: chosen.instanceId,
        ...(context === undefined ? {} : { context }),
      });
      let result;
      if (thread !== null) {
        result = await startTurn({
          environmentId,
          input: {
            threadId: thread.id,
            message,
            modelSelection: chosen,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt,
            resendAfterSocketLoss: true,
          },
        });
      } else {
        const project = await openScratchProject(environmentId, "Could not start Overview");
        if (project === null) {
          returnOverviewQuestion(environmentId, trimmed, context);
          setError("Could not start Overview.");
          return;
        }
        result = await startTurn({
          environmentId,
          input: {
            threadId: makeOverviewThreadId(randomUUID()),
            message,
            modelSelection: chosen,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: project.id,
                title: OVERVIEW_THREAD_TITLE,
                modelSelection: chosen,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdAt,
              },
            },
            createdAt,
            resendAfterSocketLoss: true,
          },
        });
      }
      if (result._tag === "Failure") {
        returnOverviewQuestion(environmentId, trimmed, context);
        const cause = squashAtomCommandFailure(result);
        setError(cause instanceof Error ? cause.message : "Overview couldn't send that.");
      }
    },
    [environmentId, openScratchProject, startTurn, thread],
  );

  const nowMinute = useNowMinute();
  const retrySelection = selection?.model === "gemini-4-neon" ? selection : fallback;
  const mayFallback =
    pending !== null &&
    !pending.retry &&
    retrySelection !== undefined &&
    pending.instanceId !== retrySelection.instanceId &&
    (error !== null ||
      projection?.runs.some(
        (run) => run.userMessageId === pending.id && run.status === "failed",
      ) === true);
  useEffect(() => {
    if (!mayFallback || pending === null || retrySelection === undefined) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) {
        void submit(
          pending.text,
          pending.context,
          overviewRetryMessageId(pending.id),
          retrySelection,
          true,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [mayFallback, pending, retrySelection, submit]);

  const send = useCallback(
    (text: string, context?: OrchestrationMessageContext) =>
      selection === null ? undefined : submit(text, context, newMessageId(), selection, false),
    [selection, submit],
  );

  const stoppableRun = thread === null ? null : stoppableRunId(thread);
  const stop =
    environmentId === null || thread === null || stoppableRun === null
      ? null
      : () =>
          interruptTurn({
            environmentId,
            input: { threadId: thread.id, runId: stoppableRun },
          });

  // A run that fails inside the conversation says why instead of going quiet.
  const failure =
    !working && conversation.questionFailed
      ? overviewFailure(thread, Date.parse(`${nowMinute}:00.000Z`))
      : null;

  return {
    ...conversation,
    threadId: thread?.id ?? null,
    entries,
    working: working || mayFallback,
    error: mayFallback ? null : error,
    failure: mayFallback ? null : failure,
    send,
    /** Ends the answer at work, so one that never comes does not keep the next question waiting. */
    stop,
  };
}
