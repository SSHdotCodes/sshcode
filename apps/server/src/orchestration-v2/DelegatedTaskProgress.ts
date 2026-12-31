import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  RunId,
  OrchestrationV2Run,
  ThreadId,
} from "@t3tools/contracts";
import { delegatedTaskProgress } from "@t3tools/provider-core/server/subagentProjection";
import {
  latestExecutedRun,
  usageLimitBlockedRun,
} from "@t3tools/shared/orchestrationV2ThreadError";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProjectionRecordField, ProjectionStoreV2Shape } from "./ProjectionStore.ts";

/** Whether subagents outlasted this turn and were cut, or finished and nobody read their results. */
export const leftSubagentsUnheard = (
  run: Pick<OrchestrationV2Run, "completedAt">,
  subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "status" | "completedAt" | "completionDelivery">
  >,
) =>
  subagents.some(
    (task) =>
      task.completionDelivery?.withNextTurn === true ||
      ((task.status === "interrupted" || task.status === "cancelled") &&
        run.completedAt != null &&
        task.completedAt != null &&
        DateTime.isGreaterThanOrEqualTo(task.completedAt, run.completedAt)),
  );

/** The latest of `runs` that started, when it ended at a usage limit of `account`. */
export function usageLimitOn(
  account: ProviderInstanceId,
  runs: ReadonlyArray<OrchestrationV2Run>,
  records: Pick<OrchestrationV2ThreadProjection, "turnItems" | "providerSessions">,
): OrchestrationV2Run | null {
  const sessionError =
    records.providerSessions
      .filter((session) => session.providerInstanceId === account)
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0]?.lastError ?? null;
  const limited = usageLimitBlockedRun(runs, records.turnItems, sessionError);
  return limited?.providerInstanceId === account ? limited : null;
}

const waitsUnheld = (run: OrchestrationV2Run) => run.status === "queued" && run.queueHeld !== true;

/**
 * A child as its lead should read it. A queued turn that a usage limit keeps from starting stays
 * unheld, so it goes on after the reset, but it is no work under way: a lead that counted it
 * would wait for days. A message the user wrote is still the child's next work.
 */
export function withLimitedRunsHeld<
  Child extends Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
>(
  child: Child,
  records: Pick<OrchestrationV2ThreadProjection, "turnItems" | "providerSessions">,
): Child {
  if (!child.runs.some(waitsUnheld)) return child;
  const messages = new Map(child.messages.map((message) => [message.id, message]));
  return {
    ...child,
    runs: child.runs.map((run) => {
      if (!waitsUnheld(run)) return run;
      const message = messages.get(run.userMessageId);
      const written =
        message?.createdBy === "user" &&
        message.notification === undefined &&
        message.delegatedCompletion === undefined &&
        message.scheduledTaskId === undefined;
      const own = child.runs.filter((other) => other.providerInstanceId === run.providerInstanceId);
      return written || usageLimitOn(run.providerInstanceId, own, records) === null
        ? run
        : { ...run, queueHeld: true };
    }),
  };
}

/** `withLimitedRunsHeld`, reading the failures only when a queued turn waits behind one. */
export const readWithLimitedRunsHeld = <
  Child extends Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  E,
>(
  threadId: ThreadId,
  child: Child,
  read: (
    threadId: ThreadId,
    fields: ReadonlyArray<"turnItems" | "providerSessions">,
    filter: Parameters<ProjectionStoreV2Shape["getThreadRecords"]>[2],
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "turnItems" | "providerSessions">, E>,
): Effect.Effect<Child, E> => {
  const failed = new Set(
    child.runs.filter(waitsUnheld).flatMap((run) => {
      const latest = latestExecutedRun(
        child.runs.filter((other) => other.providerInstanceId === run.providerInstanceId),
      );
      return latest?.status === "failed" ? [latest.id] : [];
    }),
  );
  return failed.size === 0
    ? Effect.succeed(child)
    : read(threadId, ["turnItems", "providerSessions"] satisfies ProjectionRecordField[], {
        turnItemTypes: ["error"],
        turnItemRunIds: [...failed],
      }).pipe(Effect.map((records) => withLimitedRunsHeld(child, records)));
};

/**
 * The child run a follow-up task's own message went to. Runs recorded before
 * delegatedTaskId survived stale run updates can have lost a follow-up's
 * binding; the message, sent at the task's start with its prompt, still names
 * the run.
 */
export function followupRunsByMessage(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  task: Pick<OrchestrationV2Subagent, "prompt" | "startedAt">,
): ReadonlyArray<OrchestrationV2Run> {
  if (task.startedAt === null) return [];
  const startedAt = DateTime.toEpochMillis(task.startedAt);
  const message = child.messages.find(
    (candidate) =>
      candidate.role === "user" &&
      candidate.runId !== null &&
      candidate.text === task.prompt &&
      DateTime.toEpochMillis(candidate.createdAt) === startedAt,
  );
  const run = child.runs.find(
    (candidate) => candidate.id === message?.runId && candidate.delegatedTaskId === undefined,
  );
  return run === undefined ? [] : [run];
}

/** A queued follow-up steered into another turn leaves its own run cancelled; that turn answers it. */
export function answeringRun(
  child: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  if (run.status !== "cancelled") return run;
  const runId = child.messages.find(
    (message) => message.role === "user" && message.id === run.userMessageId,
  )?.runId;
  return child.runs.find((candidate) => candidate.id === runId) ?? run;
}

/** Runs a task owns, including automatic turns that finish its awaited work. */
export function delegatedTaskRuns(
  child: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "subagents">>,
  task: Pick<OrchestrationV2Subagent, "id" | "prompt" | "startedAt">,
) {
  const original =
    child.thread.forkedFrom?.type !== "node" || child.thread.forkedFrom.nodeId === task.id;
  const bound = child.runs
    .filter((run) => run.delegatedTaskId === task.id)
    .map((run) => answeringRun(child, run));
  const roots =
    bound.length > 0
      ? bound
      : original
        ? child.runs.filter((run) => run.delegatedTaskId === undefined).slice(0, 1)
        : followupRunsByMessage(child, task);
  const firstOrdinal = Math.min(...roots.map((run) => run.ordinal));
  const nextOrdinal = Math.min(
    ...child.runs
      .filter(
        (run) =>
          run.ordinal > firstOrdinal &&
          run.delegatedTaskId !== undefined &&
          run.delegatedTaskId !== task.id,
      )
      .map((run) => run.ordinal),
  );
  const ids = new Set(roots.map((run) => run.id));
  const messages = new Map(child.messages.map((message) => [message.id, message]));
  const taskRunIds = new Map(child.subagents?.map((task) => [task.id, task.runId]));
  const completionParents = new Map<RunId, Set<RunId>>();
  for (const message of child.messages) {
    if (message.runId === null || message.delegatedCompletion === undefined) continue;
    const parents = completionParents.get(message.runId) ?? new Set<RunId>();
    parents.add(message.delegatedCompletion.parentRunId);
    // A queued wake can take in another run's results and still names only its first run.
    for (const id of message.delegatedCompletion.taskIds) {
      const runId = taskRunIds.get(id);
      if (runId != null) parents.add(runId);
    }
    completionParents.set(message.runId, parents);
  }
  for (const run of child.runs) {
    const message = messages.get(run.userMessageId);
    if (
      run.delegatedTaskId === undefined &&
      run.ordinal >= firstOrdinal &&
      run.ordinal < nextOrdinal &&
      ((original && bound.length === 0) ||
        message?.notification !== undefined ||
        message?.delegatedCompletion !== undefined)
    )
      ids.add(run.id);
  }
  // A completion can arrive after another follow-up started. Its durable
  // parent-run link still belongs to the task that delegated that work.
  let changed = true;
  while (changed) {
    changed = false;
    for (const run of child.runs) {
      if (ids.has(run.id)) continue;
      if (
        (run.restartContinuationOfRunId !== undefined && ids.has(run.restartContinuationOfRunId)) ||
        (run.providerRetryContinuationOfRunId !== undefined &&
          ids.has(run.providerRetryContinuationOfRunId)) ||
        (run.delegatedLimitContinuationOfRunId !== undefined &&
          ids.has(run.delegatedLimitContinuationOfRunId)) ||
        [...(completionParents.get(run.id) ?? [])].some((id) => ids.has(id))
      ) {
        ids.add(run.id);
        changed = true;
      }
    }
  }
  const runs = child.runs.filter((run) => ids.has(run.id));
  return runs;
}

export const WAITING_FOR_INTERNET = "Waiting for internet";

/** A turn an outage cut goes on by itself once the provider answers again. */
export const waitsForInternet = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "automaticProviderRetry">>,
) =>
  runs.some(
    ({ automaticProviderRetry: retry }) =>
      retry?.status === "scheduled" && retry.networkDeadline !== undefined,
  );

export function delegatedTaskProgressForTask(
  child: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "messages" | "subagents" | "providerThreads"
  >,
  task: Pick<OrchestrationV2Subagent, "id" | "prompt" | "startedAt">,
  hasOpenMonitors = false,
) {
  const runs = delegatedTaskRuns(child, task);
  const ids = new Set(runs.map((run) => run.id));
  const original =
    child.thread.forkedFrom?.type !== "node" || child.thread.forkedFrom.nodeId === task.id;
  const subagents = child.subagents.filter((task) =>
    task.runId != null ? ids.has(task.runId) : original,
  );
  const providerThreads = child.providerThreads.map((thread) => {
    const tasks = thread.pendingBackgroundTasks ?? [];
    if (tasks.length === 0) return thread;
    // Older rosters and jobs reported outside a run keep the latest-turn fallback.
    const fallback = tasks.some((task) => task.runId === undefined)
      ? (latestExecutedRun(child.runs.filter((run) => run.providerThreadId === thread.id)) ??
        latestExecutedRun(child.runs))
      : null;
    return {
      pendingBackgroundTasks: tasks.filter((task) => {
        const owner = task.runId ?? fallback?.id;
        return owner === undefined || ids.has(owner);
      }),
    };
  });
  return {
    waitingForInternet: waitsForInternet(runs),
    ...delegatedTaskProgress({
      runs,
      initialRunId: runs.toSorted((a, b) => a.ordinal - b.ordinal)[0]?.id,
      messages: child.messages,
      subagents,
      providerThreads,
      hasOpenMonitors,
    }),
    runs,
  };
}
