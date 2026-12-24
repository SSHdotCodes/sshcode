import type {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts";
import type { UsageLimitsResult } from "./OrchestratorUsageLimits.ts";

/**
 * What a chat's agent reads back from a tool. An agent re-reads every answer on each later step,
 * so an answer keeps what an agent acts on and leaves out defaults, repeats and ids no tool takes.
 * `includeDetails` returns the full answer, and callers that are not a chat always get it.
 */
type ThreadRead = OrchestratorMcpThreadReadResult;
type ThreadReadItem = ThreadRead["items"][number];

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
    interactionMode,
    pendingRequestCount,
    archived,
    settled,
    snoozed,
    ...rest
  } = thread;
  return {
    ...rest,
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

function agentItem(item: ThreadReadItem): ThreadReadItem {
  const {
    itemId,
    runId: _runId,
    messageId: _messageId,
    createdBy: _createdBy,
    creationSource: _creationSource,
    visibility,
    status,
    ...rest
  } = item;
  return {
    ...rest,
    ...(visibility === "local" ? {} : { visibility }),
    // The id reads the rest of the text; a whole item has no rest.
    ...(item.textTruncated === true || item.snippet !== undefined ? { itemId } : {}),
    ...(item.type === "user_message" ? author(item) : {}),
    ...(status === "completed" ? {} : { status }),
  };
}

/** One page of a chat. Pages after the first name the chat instead of describing it again. */
export function agentThreadRead(
  result: ThreadRead,
  input: OrchestratorMcpThreadReadInput,
): ThreadRead {
  const { thread, recentRuns, items, ...paging } = result;
  const continues =
    input.itemId !== undefined ||
    input.afterPosition !== undefined ||
    input.beforePosition !== undefined;
  return {
    thread: continues
      ? { threadId: thread.threadId, title: thread.title, status: thread.status }
      : agentThread(thread),
    ...(recentRuns?.length ? { recentRuns } : {}),
    items: items.map(agentItem),
    ...paging,
  };
}

/** A send to one's own subagent names it by `taskId`, which every tool takes as a thread. */
export function agentThreadSend(
  result: OrchestratorMcpThreadSendResult,
): OrchestratorMcpThreadSendResult {
  const { messageId: _messageId, ...answer } = result;
  if (answer.taskId === undefined) return answer;
  const { threadId: _threadId, ...rest } = answer;
  return rest;
}

const letters = (text: string) => text.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");

/** Leaves out names an agent can read off the ids beside them. */
export function agentCapabilities(
  result: OrchestratorMcpCapabilitiesResult,
): OrchestratorMcpCapabilitiesResult {
  const { interactionMode, providers, ...rest } = result;
  return {
    ...rest,
    ...(interactionMode === "default" ? {} : { interactionMode }),
    providers: providers.map(({ driverKind, runtimeModes, models, ...provider }) => ({
      ...provider,
      ...(driverKind !== undefined && !provider.providerInstanceId.startsWith(driverKind)
        ? { driverKind }
        : {}),
      models: models.map(({ label, family, ...model }) => ({
        ...model,
        ...(label != null && letters(label) !== letters(model.id) ? { label } : {}),
        ...(family !== undefined && !family.split(":").every((part) => model.id.includes(part))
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

/** `2026-12-26T22:07:57.000Z` to the minute, which is as close as a reset needs. */
const minute = (iso: string) => iso.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d):[\d.]+Z$/u, "$1Z");

/** One decimal, and never a full 100 that the provider did not report. */
const percent = (used: number) => (used < 100 ? Math.min(99.9, Math.round(used * 10) / 10) : used);

function agentWindow(window: Window, note: string | undefined): Window {
  const {
    kind: _kind,
    windowDurationMins: _minutes,
    modelIds,
    recentPercentPerHour,
    limited,
    resetsAt,
    ...rest
  } = window;
  return {
    ...rest,
    usedPercent: percent(window.usedPercent),
    // The label names the models a limit covers; an empty list says it covers none.
    ...(modelIds?.length === 0 ? { modelIds } : {}),
    ...(recentPercentPerHour === undefined || note?.includes(`${window.label}: `)
      ? {}
      : { recentPercentPerHour: percent(recentPercentPerHour) }),
    // Below the edge "not limited" is plain from the number; at it, only the provider knows.
    ...(limited === undefined || (!limited && window.usedPercent < 99) ? {} : { limited }),
    ...(resetsAt === undefined ? {} : { resetsAt: minute(resetsAt) }),
  };
}

function agentReading<T extends Account>(account: T) {
  const {
    checkedAt,
    stale,
    windows,
    pace,
    resetCredits,
    externalUsage: _externalUsage,
    ...rest
  } = account;
  // A note without figures only says that there are none, or repeats `stale`.
  const measured = pace?.label !== undefined || pace?.unusedExpiresAt !== undefined;
  return {
    ...rest,
    ...(stale ? { stale, checkedAt } : {}),
    windows: windows.map((window) => agentWindow(window, measured ? pace?.note : undefined)),
    ...(resetCredits?.availableCount
      ? {
          resetCredits: {
            ...resetCredits,
            ...(resetCredits.nextExpiresAt === undefined
              ? {}
              : { nextExpiresAt: minute(resetCredits.nextExpiresAt) }),
          },
        }
      : {}),
    ...(measured && pace !== undefined
      ? {
          pace: {
            note: pace.note,
            ...(pace.runsOutAt === undefined ? {} : { runsOutAt: minute(pace.runsOutAt) }),
          },
        }
      : {}),
  };
}

/** Limits to choose a provider by. Accounts that report none share one list. */
export function agentUsageLimits(result: UsageLimitsResult): UsageLimitsResult {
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
      .map((provider) => {
        const { driver: _driver, ...rest } = agentReading(provider);
        return rest;
      }),
    ...(withoutLimits.length === 0
      ? {}
      : { withoutLimits: withoutLimits.map((provider) => provider.providerInstanceId) }),
    sources: result.sources.map(({ checkedAt, stale, accounts, ...source }) => ({
      ...source,
      ...(stale ? { stale, checkedAt } : {}),
      accounts: accounts.map((account) => {
        const { displayName: _displayName, ...rest } = agentReading(account);
        return rest;
      }),
    })),
  };
}
