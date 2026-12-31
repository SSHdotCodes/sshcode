import { localDateTimeFormatter } from "./dayTime.ts";
import { MAX_AUTOMATIC_PROVIDER_RETRIES } from "@t3tools/contracts";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Only a failed root turn of the current run owns the thread's failure state. */
export function latestRootProviderFailure(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): OrchestrationV2ProviderFailure | null {
  return latestRootProviderFailureItem(run, turnItems)?.failure ?? null;
}

/** The error item that holds `latestRootProviderFailure`. */
export function latestRootProviderFailureItem(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): Extract<OrchestrationV2TurnItem, { type: "error" }> | null {
  if (run?.status !== "failed") return null;
  let latest: Extract<OrchestrationV2TurnItem, { type: "error" }> | null = null;
  for (const item of turnItems) {
    if (
      item.type !== "error" ||
      item.status !== "failed" ||
      item.runId !== run.id ||
      item.nodeId !== run.rootNodeId
    )
      continue;
    if (
      latest === null ||
      DateTime.toEpochMillis(item.updatedAt) > DateTime.toEpochMillis(latest.updatedAt) ||
      (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(latest.updatedAt) &&
        (item.ordinal > latest.ordinal || (item.ordinal === latest.ordinal && item.id > latest.id)))
    ) {
      latest = item;
    }
  }
  return latest;
}

/** When the failed turn is tried again by itself: until then its failure is not the user's to handle. */
export function providerRetryShellField(item: OrchestrationV2TurnItem | null): {
  readonly providerRetryAt?: string;
  readonly turnWait?: OrchestrationV2ThreadShell["turnWait"];
} {
  if (item?.type !== "error") return {};
  const retry = item.automaticProviderRetry;
  if (retry?.status !== "scheduled" || retry.scheduledAt === null) return {};
  return {
    providerRetryAt: retry.scheduledAt,
    ...(retry.networkDeadline === undefined
      ? {}
      : {
          turnWait: {
            connection: true,
            since: DateTime.formatIso(item.completedAt ?? item.updatedAt),
          },
        }),
  };
}

/**
 * What a chat's turn is doing, for a list or card. A failed try that is followed by another one by
 * itself is still work in progress.
 */
export function shownRunStatus(
  thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status" | "providerRetryAt">,
): OrchestrationV2ThreadShell["status"] {
  return (
    thread.activityRunStatus ??
    (thread.status === "failed" && thread.providerRetryAt !== undefined ? "running" : thread.status)
  );
}

/** The run Stop ends: the one at work, or the failed one that is tried again by itself. */
export function stoppableRunId(
  thread: Pick<OrchestrationV2ThreadShell, "activeRunId" | "latestRunId" | "providerRetryAt">,
) {
  return thread.activeRunId ?? (thread.providerRetryAt === undefined ? null : thread.latestRunId);
}

/** A distinct session failure supersedes the turn's classification. */
export function threadErrorSummary(
  failure: OrchestrationV2ProviderFailure | null,
  sessionError: string | null,
) {
  const currentFailure =
    sessionError !== null && sessionError !== failure?.message ? null : failure;
  return {
    usageLimitResetAt:
      currentFailure?.class === "usage_limit" ? (currentFailure.resetAt ?? null) : null,
    lastError: sessionError ?? failure?.message ?? null,
    lastErrorClass:
      sessionError !== null && sessionError !== failure?.message ? null : (failure?.class ?? null),
  };
}

export function latestExecutedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    if (latest === null || runRanAfter(run, latest)) latest = run;
  }
  return latest;
}

/**
 * Whether started `run` ran after `other`. Ordinals follow submission, but a
 * run can start ahead of a held queue (a restart continuation, or a message
 * sent while the queue is held), so a queued run resumed later can have a
 * lower ordinal than one that already ended. An unfinished run is the latest.
 */
export function runRanAfter(
  run: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
  other: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
): boolean {
  const end = (candidate: typeof run) =>
    !candidate.completedAt
      ? Number.POSITIVE_INFINITY
      : DateTime.toEpochMillis(candidate.completedAt);
  return end(run) === end(other) ? run.ordinal > other.ordinal : end(run) > end(other);
}

/**
 * The latest run that actually started, when it stopped because the
 * subscription limit was reached. Queued messages after that run must stay
 * queued instead of being sent into the same limit.
 */
export function usageLimitBlockedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const executed = latestExecutedRun(runs);
  if (executed?.status !== "failed") return null;
  const summary = threadErrorSummary(latestRootProviderFailure(executed, turnItems), sessionError);
  return summary.lastErrorClass === "usage_limit" ? executed : null;
}

/**
 * That limited run, when newer runs were queued or cancelled before starting.
 * Callers that treat the highest-ordinal run as the thread outcome would
 * otherwise hide the limit.
 */
export function usageLimitRunPresentedAsLatest(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const blocked = usageLimitBlockedRun(runs, turnItems, sessionError);
  return blocked !== null && runs.some((run) => run.ordinal > blocked.ordinal) ? blocked : null;
}

/**
 * The newest run that is not waiting in a held queue, or null when only held
 * runs exist. A held queue waits for the user, so its runs never stand for the
 * thread's outcome. The SQL thread shell selects the same run.
 */
export function latestUnheldRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  const neverStarted = (run: OrchestrationV2Run) =>
    run.status === "cancelled" && run.startedAt === null;
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (run.status === "queued" || neverStarted(run) || !run.completedAt) continue;
    lastEnd = Math.max(lastEnd, DateTime.toEpochMillis(run.completedAt));
  }
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    // A queue entry removed while a turn ran cannot hide how that turn ended.
    if (neverStarted(run) && run.completedAt && DateTime.toEpochMillis(run.completedAt) < lastEnd)
      continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  // A queue entry cancelled before it started cannot clear the provider's failure.
  if (latest?.status === "cancelled" && latest.startedAt === null) {
    const executed = latestExecutedRun(runs);
    if (executed?.status === "failed") return executed;
  }
  return latest;
}

const RETRY_CLOCK = localDateTimeFormatter(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

/** A late interrupt is stale on the next request. A second one needs user attention. */
export function automaticProviderRetryLimit(code: string | null) {
  return code === "codex_late_interrupt" ? 1 : MAX_AUTOMATIC_PROVIDER_RETRIES;
}

/** Shared copy for the web and mobile error rows, including persisted retry progress. */
export function automaticProviderRetryPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  formatClockTime?: (at: number) => string,
): { readonly label: string; readonly detail: string } | null {
  const retry = item.automaticProviderRetry;
  if (retry === undefined) return null;
  const limit = automaticProviderRetryLimit(item.failure.code);
  const progress = retry.networkDeadline ? `attempt ${retry.attempt}` : `${retry.attempt}/${limit}`;
  const retryTime =
    retry.scheduledAt === null
      ? "shortly"
      : `at ${
          formatClockTime
            ? formatClockTime(DateTime.toEpochMillis(DateTime.makeUnsafe(retry.scheduledAt)))
            : RETRY_CLOCK.format(DateTime.toEpochMillis(DateTime.makeUnsafe(retry.scheduledAt)))
        }`;
  switch (retry.status) {
    case "scheduled":
      if (retry.networkDeadline)
        return {
          label: `Continuing when the connection is back (${progress})`,
          detail: `${item.failure.message} The chat will keep waiting. Send a message to try now, or press Stop to cancel.`,
        };
      return {
        label: `Automatic provider retry (${progress})`,
        detail: `${item.failure.message} Retrying the same model ${retryTime}. ${limit - retry.attempt} automatic retries remain after this attempt. Send a message to try now, or Stop to cancel.`,
      };
    case "started":
      return { label: `Provider retry started (${progress})`, detail: item.failure.message };
    case "cancelled":
      return { label: "Automatic provider retry cancelled", detail: item.failure.message };
    case "exhausted":
      return {
        label: `Automatic provider retries exhausted (${progress})`,
        detail: `${item.failure.message} Automatic retries have stopped. Send a message to try this model again.`,
      };
  }
}
