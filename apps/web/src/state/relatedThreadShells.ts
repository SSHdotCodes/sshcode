import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ThreadShell, ScopedThreadRef } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { useMemo } from "react";

import { environmentThreadShells } from "./threads";

const sameInstant = (
  left: DateTime.Utc | null | undefined,
  right: DateTime.Utc | null | undefined,
) =>
  left === right ||
  (left != null && right != null && DateTime.toEpochMillis(left) === DateTime.toEpochMillis(right));

/** What a list of related chats orders, groups and names its rows by, and its lead's own switch. */
function sameListEntry(left: OrchestrationV2ThreadShell, right: OrchestrationV2ThreadShell) {
  return (
    left === right ||
    (left.id === right.id &&
      left.title === right.title &&
      left.status === right.status &&
      // Cancelling or exhausting a retry leaves the run itself marked failed.
      left.providerRetryAt === right.providerRetryAt &&
      left.activityRunStatus === right.activityRunStatus &&
      left.latestRunId === right.latestRunId &&
      sameInstant(left.latestRunCompletedAt, right.latestRunCompletedAt) &&
      left.deletedAt === right.deletedAt &&
      left.lineage.parentThreadId === right.lineage.parentThreadId &&
      left.lineage.relationshipToParent === right.lineage.relationshipToParent &&
      left.pendingRuntimeRequest?.id === right.pendingRuntimeRequest?.id &&
      left.limitRecovery?.autoResume === right.limitRecovery?.autoResume &&
      left.limitRecovery?.delegated?.resetAt === right.limitRecovery?.delegated?.resetAt &&
      left.subagentsEnabled === right.subagentsEnabled &&
      left.modelSelection.model === right.modelSelection.model &&
      left.providerInstanceId === right.providerInstanceId &&
      backgroundWorkHoldsCompletion(left.pendingBackgroundTasks ?? []) ===
        backgroundWorkHoldsCompletion(right.pendingBackgroundTasks ?? []))
  );
}

/**
 * Selects a chat's parent, forks and subagents, plus the chats in `alsoThreadIds`, and keeps the
 * same array while only their current step, words or read state change. A lead's working
 * subagents publish those several times a second, and its list can hold thousands of rows.
 * When filtering by activity, also track the line the search actually reads.
 */
export function createRelatedThreadShellsSelector(
  ref: ScopedThreadRef,
  alsoThreadIds: ReadonlySet<string>,
  activity?: (thread: EnvironmentThreadShell) => string | null,
) {
  let previous: ReadonlyArray<EnvironmentThreadShell> = [];
  return (
    threads: ReadonlyArray<EnvironmentThreadShell>,
  ): ReadonlyArray<EnvironmentThreadShell> => {
    const next = threads.filter(
      (thread) =>
        alsoThreadIds.has(thread.id) ||
        (thread.environmentId === ref.environmentId &&
          (thread.id === ref.threadId ||
            thread.lineage.parentThreadId === ref.threadId ||
            (thread.forkedFrom?.type === "run" && thread.forkedFrom.threadId === ref.threadId))),
    );
    if (
      next.length === previous.length &&
      next.every((thread, index) => {
        const before = previous[index]!;
        return (
          before.environmentId === thread.environmentId &&
          sameListEntry(before.source, thread.source) &&
          (!activity ||
            before === thread ||
            !alsoThreadIds.has(thread.id) ||
            activity(before) === activity(thread))
        );
      })
    ) {
      return previous;
    }
    previous = next;
    return next;
  };
}

export function useRelatedThreadShells(
  ref: ScopedThreadRef,
  alsoThreadIds: ReadonlySet<string>,
  activity?: (thread: EnvironmentThreadShell) => string | null,
): ReadonlyArray<EnvironmentThreadShell> {
  const { environmentId, threadId } = ref;
  const select = useMemo(
    () => createRelatedThreadShellsSelector({ environmentId, threadId }, alsoThreadIds, activity),
    [alsoThreadIds, environmentId, threadId, activity],
  );
  return useAtomValue(environmentThreadShells.threadShellsAtom, select);
}
