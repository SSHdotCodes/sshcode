import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  currentOverviewThread,
  makeOverviewThreadId,
  overviewRetryMessageId,
  overviewConversation,
  overviewFailure,
  type OverviewEntry,
} from "@t3tools/client-runtime/overview";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  MessageId,
  OVERVIEW_THREAD_TITLE,
  isLiveSubagentShell,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts";
import { stoppableRunId } from "@t3tools/shared/orchestrationV2ThreadError";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useEffect, useMemo, useState } from "react";

import { uuidv4 } from "../../lib/uuid";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadProjection } from "../../state/use-thread-detail";
import { useWorkspaceState } from "../../state/workspace";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

const NO_SNAPSHOT_ATOM = Atom.make<OrchestrationV2ShellSnapshot | null>(null).pipe(
  Atom.withLabel("mobile-overview:no-snapshot"),
);

/** On unless switched off; off until preferences load, so the row never flashes. */
export function useOverviewEnabled(): readonly [boolean, (enabled: boolean) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const enabled = AsyncResult.isSuccess(preferences) && preferences.value.overviewEnabled !== false;
  const setEnabled = useCallback((value: boolean) => save({ overviewEnabled: value }), [save]);
  return [enabled, setEnabled];
}

/** Overview looks at the machine the phone is connected to. */
export function useOverviewEnvironmentId(): EnvironmentId | null {
  const { environments } = useWorkspaceState();
  return (
    environments.find((entry) => entry.connectionState === "connected")?.environmentId ??
    environments[0]?.environmentId ??
    null
  );
}

function useOverviewSnapshot(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null ? NO_SNAPSHOT_ATOM : threadEnvironment.snapshotAtom(environmentId),
  );
}

export function useOverviewThread(
  environmentId: EnvironmentId | null,
  instanceId?: ModelSelection["instanceId"],
) {
  const snapshot = useOverviewSnapshot(environmentId);
  return useMemo(
    () => currentOverviewThread(snapshot?.threads ?? [], instanceId),
    [snapshot, instanceId],
  );
}

/**
 * The machine's Overview conversation, which keeps its history, and sending to
 * it on `selection`. A conversation started on another account is left alone.
 */
export function useOverview(
  environmentId: EnvironmentId | null,
  selection: ModelSelection | null,
  now: number,
  fallback?: ModelSelection,
) {
  const snapshot = useOverviewSnapshot(environmentId);
  const thread = useMemo(() => currentOverviewThread(snapshot?.threads ?? []), [snapshot]);
  const projection = useThreadProjection({
    environmentId,
    threadId: thread?.id ?? null,
  })?.projection;
  const startTurn = useAtomCommand(threadEnvironment.startTurn, COMMAND_OPTIONS);
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, COMMAND_OPTIONS);
  // Shown until the server echoes the message back.
  const [pending, setPending] = useState<{
    id: MessageId;
    text: string;
    retry: boolean;
    instanceId: ModelSelection["instanceId"];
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
      ? [...stored, { id: pending.id, role: "user", text: pending.text, streaming: false }]
      : stored;
  const working =
    awaitingEcho ||
    (projection
      ? conversation.working
      : thread !== null && (thread.activeRunId !== null || isLiveSubagentShell(thread)));

  const submit = useCallback(
    async (text: string, messageId: MessageId, chosen: ModelSelection, retry: boolean) => {
      const trimmed = text.trim();
      if (environmentId === null || trimmed.length === 0) return;
      const createdAt = new Date().toISOString();
      const message = { messageId, role: "user" as const, text: trimmed, attachments: [] };
      setError(null);
      setPending({ id: messageId, text: trimmed, retry, instanceId: chosen.instanceId });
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
          },
        });
      } else {
        const project = await openScratch({ environmentId, input: {} });
        if (project._tag === "Failure") {
          if (isAtomCommandInterrupted(project)) setPending(null);
          else setError("Couldn't start Overview. Try again.");
          return;
        }
        result = await startTurn({
          environmentId,
          input: {
            threadId: makeOverviewThreadId(uuidv4()),
            message,
            modelSelection: chosen,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: project.value.id,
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
          },
        });
      }
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) setPending(null);
        else {
          const cause = squashAtomCommandFailure(result);
          setError(cause instanceof Error ? cause.message : "Overview couldn't send that.");
        }
      }
    },
    [environmentId, openScratch, startTurn, thread],
  );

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
        void submit(pending.text, overviewRetryMessageId(pending.id), retrySelection, true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [mayFallback, pending, retrySelection, submit]);

  const send = useCallback(
    (text: string) =>
      selection === null ? undefined : submit(text, MessageId.make(uuidv4()), selection, false),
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
  const failure = !working && conversation.questionFailed ? overviewFailure(thread, now) : null;

  return {
    ...conversation,
    shellsReady: snapshot !== null,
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
