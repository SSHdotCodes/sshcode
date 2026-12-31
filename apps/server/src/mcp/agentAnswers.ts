import {
  type OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListItem,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpListScheduledTasksResult,
  OrchestratorMcpScheduledTask,
  OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadTimelineItem,
  OrchestratorMcpThreadWaitResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  shortRate,
  shortTime,
  type UsageLimitsAnswer,
  type UsageLimitsResult,
} from "./OrchestratorUsageLimits.ts";

/**
 * What a chat's agent reads back from a tool. An agent re-reads every answer on each later step,
 * so an answer keeps what an agent acts on and leaves out defaults, repeats and ids no tool takes.
 * `includeDetails` returns the full answer, and callers that are not a chat always get it.
 */
type ThreadRead = OrchestratorMcpThreadReadResult;
type ThreadReadItem = ThreadRead["items"][number];
const { fields: detail } = OrchestratorMcpThreadDetail;
export const ThreadReadAnswer = Schema.Struct({
  ...OrchestratorMcpThreadReadResult.fields,
  thread: Schema.Struct({
    ...detail,
    threadId: Schema.optionalKey(detail.threadId),
    title: Schema.optionalKey(detail.title),
  }),
  items: Schema.Array(
    Schema.Struct({
      ...OrchestratorMcpThreadTimelineItem.fields,
      /** To the minute, and only where it differs from the item above. */
      updatedAt: Schema.optionalKey(OrchestratorMcpThreadTimelineItem.fields.updatedAt),
    }),
  ),
});
type ThreadReadAnswer = typeof ThreadReadAnswer.Type;

/** `2026-12-26T22:07:57.000Z` to the minute, which is as close as an agent needs. */
export const minute = (iso: string) => iso.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d):[\d.]+Z$/u, "$1Z");

function agentThread(thread: ThreadRead["thread"]): ThreadRead["thread"] {
  const {
    createdBy,
    creationSource: _creationSource,
    latestRunId: _latestRunId,
    activeRunId: _activeRunId,
    runtimeMode: _runtimeMode,
    titleRegeneration: _titleRegeneration,
    runCount: _runCount,
    pinned: _pinned,
    createdAt: _createdAt,
    updatedAt,
    interactionMode,
    pendingRequestCount,
    archived,
    settled,
    snoozed,
    ...rest
  } = thread;
  return {
    ...rest,
    ...(updatedAt === undefined ? {} : { updatedAt: minute(updatedAt) }),
    ...(createdBy === "user" ? {} : { createdBy }),
    ...(interactionMode === "default" ? {} : { interactionMode }),
    ...(pendingRequestCount ? { pendingRequestCount } : {}),
    ...(archived ? { archived } : {}),
    ...(settled ? { settled } : {}),
    ...(snoozed ? { snoozed } : {}),
  };
}

/** A person's message needs no source; one the server or another agent wrote does. */
function author({ createdBy, creationSource }: ThreadReadItem) {
  return {
    ...(createdBy === undefined ? {} : { createdBy }),
    ...(creationSource === undefined || creationSource === "web" || creationSource === "mobile"
      ? {}
      : { creationSource }),
  };
}

function agentItem(
  item: ThreadReadItem,
  index: number,
  items: ReadonlyArray<ThreadReadItem>,
): ThreadReadAnswer["items"][number] {
  const {
    itemId,
    runId: _runId,
    messageId: _messageId,
    createdBy: _createdBy,
    creationSource: _creationSource,
    visibility,
    status,
    updatedAt,
    ...rest
  } = item;
  const at = minute(updatedAt);
  const above = items[index - 1];
  return {
    ...rest,
    ...(above !== undefined && minute(above.updatedAt) === at ? {} : { updatedAt: at }),
    ...(visibility === "local" ? {} : { visibility }),
    // The id reads the rest of the text; a whole item has no rest.
    ...(item.textTruncated === true || item.snippet !== undefined ? { itemId } : {}),
    ...(item.type === "user_message" ? author(item) : {}),
    ...(status === "completed" ? {} : { status }),
  };
}

/** A lead knows its own subagent's parent and project: they are its own. */
function ownSubagent({
  projectId: _projectId,
  parentThreadId: _parentThreadId,
  relationshipToParent: _relationship,
  createdBy: _createdBy,
  ...thread
}: ThreadRead["thread"]): ThreadRead["thread"] {
  return thread;
}

/** One page of a chat. Pages after the first don't describe the chat again. */
export function agentThreadRead(
  result: ThreadRead,
  input: OrchestratorMcpThreadReadInput,
  reader: ThreadId,
): ThreadReadAnswer {
  const { thread, recentRuns, items, prevPosition, ...paging } = result;
  const continues =
    input.itemId !== undefined ||
    input.afterPosition !== undefined ||
    input.beforePosition !== undefined;
  const own = thread.parentThreadId === reader && thread.relationshipToParent === "subagent";
  const described = agentThread(thread);
  return {
    thread: continues
      ? {
          ...(input.threadId === thread.threadId ? {} : { threadId: thread.threadId }),
          status: thread.status,
        }
      : own
        ? ownSubagent(described)
        : described,
    ...(recentRuns?.length ? { recentRuns } : {}),
    items: items.map(agentItem),
    ...paging,
    ...(prevPosition == null ? {} : { prevPosition }),
  };
}

/** The chat is the one the agent named; a follow-up to its own subagent has a new `taskId`. */
export function agentThreadSend({
  messageId: _messageId,
  threadId: _threadId,
  ...answer
}: OrchestratorMcpThreadSendResult): OrchestratorMcpThreadSendResult {
  return answer;
}

const { fields: task } = OrchestratorMcpDelegateTaskResult;
/** `workState` only where `status` does not already say it. */
export const DelegateTaskAnswer = Schema.Struct({
  ...task,
  workState: Schema.optionalKey(task.workState),
});

export function agentTask({
  workState,
  ...result
}: OrchestratorMcpDelegateTaskResult): typeof DelegateTaskAnswer.Type {
  const { status } = result;
  const implied =
    status === "paused"
      ? "paused"
      : status === "completed" ||
          status === "failed" ||
          status === "cancelled" ||
          status === "interrupted"
        ? "result_available"
        : "working";
  return workState === implied ? result : { ...result, workState };
}

/** The answers below as tool results: a chat's agent is not sent back what it sent, or defaults. */
const { fields: wait } = OrchestratorMcpThreadWaitResult;
export const ThreadWaitAnswer = Schema.Struct({
  ...wait,
  threadId: Schema.optionalKey(wait.threadId),
  runId: Schema.optionalKey(wait.runId),
  timedOut: Schema.optionalKey(wait.timedOut),
});
const { fields: interrupt } = OrchestratorMcpThreadInterruptResult;
export const ThreadInterruptAnswer = Schema.Struct({
  ...interrupt,
  threadId: Schema.optionalKey(interrupt.threadId),
  runId: Schema.optionalKey(interrupt.runId),
});
const { fields: row } = OrchestratorMcpThreadListItem;
const { fields: list } = OrchestratorMcpThreadListResult;
export const ThreadListAnswer = Schema.Struct({
  ...list,
  threads: Schema.Array(
    Schema.Struct({
      ...row,
      threadId: Schema.optionalKey(row.threadId),
      createdBy: Schema.optionalKey(row.createdBy),
      settled: Schema.optionalKey(row.settled),
      snoozed: Schema.optionalKey(row.snoozed),
    }),
  ),
  nextCursor: Schema.optionalKey(list.nextCursor),
});

/** Only a wait that timed out has a run left to wait for. */
export function agentThreadWait({
  threadId: _threadId,
  runId,
  timedOut,
  ...result
}: typeof OrchestratorMcpThreadWaitResult.Type): typeof ThreadWaitAnswer.Type {
  return { ...result, ...(timedOut ? { timedOut, runId } : {}) };
}

export function agentThreadInterrupt({
  threadId: _threadId,
  runId: _runId,
  ...result
}: typeof OrchestratorMcpThreadInterruptResult.Type): typeof ThreadInterruptAnswer.Type {
  return result;
}

/** One's own subagent goes by `taskId` alone; the handle says who its parent is. */
function agentThreadRow({
  createdBy,
  settled,
  snoozed,
  updatedAt,
  ...row
}: OrchestratorMcpThreadListResult["threads"][number]): (typeof ThreadListAnswer.Type)["threads"][number] {
  const { threadId: _id, parentThreadId: _parent, relationshipToParent: _child, ...own } = row;
  return {
    ...(row.taskId === undefined
      ? { ...row, ...(createdBy === "user" ? {} : { createdBy }) }
      : own),
    ...(settled ? { settled } : {}),
    ...(snoozed ? { snoozed } : {}),
    updatedAt: minute(updatedAt),
  };
}

export function agentThreadList({
  threads,
  nextCursor,
  ...result
}: OrchestratorMcpThreadListResult): typeof ThreadListAnswer.Type {
  return {
    threads: threads.map(agentThreadRow),
    ...(nextCursor === null ? {} : { nextCursor }),
    ...result,
  };
}

// Only old servers sent a webhook URL. This one returns setup instructions.
const { webhookUrl: _legacyUrl, ...scheduled } = OrchestratorMcpScheduledTask.fields;
/** What is left out: on, never run, a new chat per run, no next run, the project asked about. */
export const ScheduledTaskAnswer = Schema.Struct({
  ...scheduled,
  enabled: Schema.optionalKey(scheduled.enabled),
  projectId: Schema.optionalKey(scheduled.projectId),
  boundThreadId: Schema.optionalKey(scheduled.boundThreadId),
  /** In place of boundThreadId when it runs in the caller's own chat. */
  thisChat: Schema.optionalKey(Schema.Literal(true)),
  nextRunAt: Schema.optionalKey(scheduled.nextRunAt),
  lastRunStatus: Schema.optionalKey(
    Schema.Literals([...scheduled.lastRunStatus.literals, "sending", "sent"]),
  ),
});
export const ScheduledTaskListAnswer = Schema.Struct({
  ...OrchestratorMcpListScheduledTasksResult.fields,
  tasks: Schema.Array(ScheduledTaskAnswer),
});

export function agentScheduledTask(
  {
    enabled,
    projectId: _projectId,
    boundThreadId,
    nextRunAt,
    lastRunStatus,
    ...task
  }: OrchestratorMcpScheduledTask,
  reader: ThreadId,
): typeof ScheduledTaskAnswer.Type {
  // Schedules track delivery. The agent's outcome lives in scheduled_task_runs.
  const delivery =
    lastRunStatus === "succeeded"
      ? "sent"
      : lastRunStatus === "running"
        ? "sending"
        : lastRunStatus;
  return {
    ...task,
    ...(enabled ? {} : { enabled }),
    ...(boundThreadId === null
      ? {}
      : boundThreadId === reader
        ? { thisChat: true }
        : { boundThreadId }),
    ...(nextRunAt === null
      ? {}
      : { nextRunAt: nextRunAt.replace(/\.000Z$/u, "Z").replace(/(T\d\d:\d\d):00Z$/u, "$1Z") }),
    ...(delivery === "never" ? {} : { lastRunStatus: delivery }),
  };
}

const letters = (text: string) => text.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");

/** A provider's name, unless its id says the same: `codex_work` is "Codex Work", `claudeAgent` "Claude". */
const unreadName = (id: string, displayName: string | null | undefined) =>
  displayName == null ||
  letters(displayName) ===
    letters(id.replace(/^acpRegistry_/u, "").replace(/^claudeAgent/u, "claude"))
    ? {}
    : { displayName };

/** The only constraint of a provider the user switched off. */
export const PROVIDER_DISABLED = "Provider instance is disabled.";

/** Leaves out names an agent can read off the ids beside them; providers switched off share one list. */
export function agentCapabilities(
  result: OrchestratorMcpCapabilitiesResult,
): OrchestratorMcpCapabilitiesResult {
  const { interactionMode, providers, ...rest } = result;
  const switchedOff = (provider: OrchestratorMcpCapabilitiesResult["providers"][number]) =>
    provider.models.length === 0 &&
    provider.incident === undefined &&
    provider.constraints?.length === 1 &&
    provider.constraints[0] === PROVIDER_DISABLED;
  const disabled = providers.filter(switchedOff);
  return {
    ...rest,
    ...(interactionMode === "default" ? {} : { interactionMode }),
    ...(disabled.length === 0
      ? {}
      : { disabled: disabled.map((provider) => provider.providerInstanceId) }),
    providers: providers
      .filter((provider) => !switchedOff(provider))
      .map(({ driverKind, runtimeModes, models, displayName, ...provider }) => ({
        ...provider,
        ...unreadName(provider.providerInstanceId, displayName),
        ...(driverKind !== undefined && !provider.providerInstanceId.startsWith(driverKind)
          ? { driverKind }
          : {}),
        models: models.map(({ label, family, ...model }) => ({
          ...model,
          ...(label != null && letters(label) !== letters(model.id) ? { label } : {}),
          // `instance:` stands for a family nobody knows.
          ...(family !== undefined &&
          !family.startsWith("instance:") &&
          !family.split(":").every((part) => model.id.includes(part))
            ? { family }
            : {}),
        })),
        // A subagent runs in the caller's own mode unless the user asks otherwise.
        ...(runtimeModes === undefined || runtimeModes.includes(result.runtimeMode)
          ? {}
          : { runtimeModes }),
      })),
  };
}

type Account = Omit<
  UsageLimitsResult["sources"][number]["accounts"][number],
  "accountId" | "driver" | "displayName"
>;
type Window = Account["windows"][number];

/** One decimal, and never a full 100 that the provider did not report. */
const percent = (used: number) => (used < 100 ? Math.min(99.9, Math.round(used * 10) / 10) : used);

/** One limit in a line. The label names the models it covers. */
function limitLine(window: Window): string {
  const { limited, usedPercent, recentPercentPerHour: rate, resetsAt, restartedAt } = window;
  const pace = window.recentPace ?? (rate === undefined ? undefined : shortRate(rate));
  return [
    `${window.label} ${percent(usedPercent)}% used`,
    // Below the edge "not limited" is plain from the number; at it, only the provider knows.
    limited ? "limited" : limited === false && usedPercent >= 99 ? "not limited" : undefined,
    window.modelIds?.length === 0 || window.providerIds?.length === 0
      ? "covers no models"
      : undefined,
    pace,
    restartedAt === undefined ? undefined : `counted since ${shortTime(restartedAt)}`,
    resetsAt === undefined ? undefined : `resets ${shortTime(resetsAt)}`,
    window.announcedResetAt === undefined
      ? undefined
      : `early reset announced by ${shortTime(window.announcedResetAt)}`,
  ]
    .filter((part) => part !== undefined)
    .join(", ");
}

function agentReading<T extends Account>({
  checkedAt,
  stale,
  windows,
  pace: _pace,
  resetCredits,
  externalUsage: _externalUsage,
  ...rest
}: T) {
  return {
    ...rest,
    ...(stale ? { stale, checkedAt } : {}),
    windows: windows.map(limitLine),
    ...(resetCredits?.availableCount
      ? {
          resetCredits: `${resetCredits.availableCount}${
            resetCredits.nextExpiresAt === undefined
              ? ""
              : `, next expires ${shortTime(resetCredits.nextExpiresAt)}`
          }`,
        }
      : {}),
  };
}

/** Limits to choose a provider by. Accounts that report none share one list. */
export function agentUsageLimits(result: UsageLimitsResult): UsageLimitsAnswer {
  const reportsNothing = (provider: UsageLimitsResult["providers"][number]) =>
    provider.windows.length === 0 &&
    provider.unavailable?.reason === "unsupported" &&
    provider.accountUnavailable === undefined &&
    provider.recentLimit === undefined &&
    provider.incident === undefined &&
    provider.balance === undefined;
  const withoutLimits = result.providers.filter(reportsNothing);
  return {
    createdAt: minute(result.createdAt),
    providers: result.providers
      .filter((provider) => !reportsNothing(provider))
      .map(({ driver: _driver, displayName, ...provider }) => ({
        ...agentReading(provider),
        ...unreadName(provider.providerInstanceId, displayName),
      })),
    ...(withoutLimits.length === 0
      ? {}
      : { withoutLimits: withoutLimits.map((provider) => provider.providerInstanceId) }),
    sources: result.sources.map(({ checkedAt, stale, accounts, ...source }) => ({
      ...source,
      ...(stale ? { stale, checkedAt } : {}),
      accounts: accounts.map(({ displayName: _displayName, ...account }) => agentReading(account)),
    })),
  };
}
