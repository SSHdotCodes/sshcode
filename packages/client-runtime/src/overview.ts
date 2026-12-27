import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import {
  isProviderReadyForWork,
  readyProviderModelSelection,
} from "@t3tools/shared/serverSettings";
import { accountStandingForModel, pickAccountForNewSession } from "@t3tools/shared/accountBalance";
import {
  activeProviderFailure,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  isOverviewThreadId,
  OVERVIEW_THREAD_ID_PREFIX,
  ProviderInstanceId,
  ThreadId,
  MessageId,
  type RunId,
  type ModelSelection,
  type ServerProvider,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { holdsItsBackup } from "./accountRoutes.ts";
import type { OverviewOfferedAction } from "./overviewActions.ts";
import { failureWords } from "./needsYou.ts";
import { formatProviderResetTime, providerHealthNotice } from "./providerHealth.ts";

export const OVERVIEW_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
  options: [{ id: "effort", value: "high" }],
};

export function overviewModelCandidates(
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  purpose: "question" | "briefing",
  balanceAccounts = false,
): ReadonlyArray<ModelSelection> {
  const usable = (provider: ServerProvider, model: string) => {
    if (!isProviderReadyForWork(provider)) return false;
    const notice = providerHealthNotice(provider, now, model);
    return !notice?.outOfCredit && notice?.kind !== "usage_limit";
  };
  // It refused the model, a run found it signed out, or its plan has nothing left.
  const out = (provider: ServerProvider, model: string) =>
    provider.models.some((entry) => entry.slug === model && entry.unavailableReason) ||
    accountStandingForModel(provider, model, now).state === "out";
  const pick = (driver: string, model: string, evenOut: boolean) => {
    const ready = providers.filter(
      (provider) =>
        provider.driver === driver &&
        usable(provider, model) &&
        (evenOut || !out(provider, model)) &&
        (provider.models.length === 0 ||
          provider.models.some((entry) => entry.slug === model && !entry.isLegacy)),
    );
    if (ready.length === 0) return [];
    const free = ready.filter((provider) => {
      const main = ready.find((account) => account.instanceId === provider.backupFor);
      return !main || !holdsItsBackup(main, model, now);
    });
    // Accounts set as each other's backup would all wait.
    const accounts = free.length > 0 ? free : ready;
    const first = accounts.find((provider) => provider.instanceId === driver) ?? accounts[0]!;
    const selection = {
      ...OVERVIEW_MODEL_SELECTION,
      instanceId: first.instanceId,
      model,
      ...(purpose === "briefing" || driver !== "claudeAgent"
        ? { options: [{ id: "effort", value: "medium" }] }
        : {}),
    };
    const balanced = balanceAccounts
      ? pickAccountForNewSession(accounts, selection, { now, preferAsked: false })
      : null;
    return [
      {
        ...selection,
        instanceId: ProviderInstanceId.make(balanced?.instanceId ?? first.instanceId),
      },
    ];
  };
  const candidates = (evenOut: boolean) => [
    ...pick("claudeAgent", OVERVIEW_MODEL_SELECTION.model, evenOut),
    ...pick("antigravity", "gemini-4-neon", evenOut),
  ];
  const offered = candidates(false);
  if (offered.length > 0) return offered;
  // Only these two adapters implement the background briefing operation.
  const fallback =
    purpose === "briefing"
      ? null
      : readyProviderModelSelection(
          providers.filter((provider) => {
            const model = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[provider.driver] ?? "";
            return usable(provider, model) && !out(provider, model);
          }),
          { byDriver: DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER },
        );
  // What is remembered of an account can be over sooner, so without another way it is asked.
  return fallback === null ? candidates(true) : [fallback];
}

/** No selection until the environment has reported its providers. */
export function overviewAskModel(
  providers: ReadonlyArray<ServerProvider> | null,
  now: number,
  balanceAccounts = false,
):
  | { readonly selection: ModelSelection; readonly fallback?: ModelSelection }
  | { readonly unavailable: string }
  | null {
  if (providers === null) return null;
  const [selection, fallback] = overviewModelCandidates(
    providers,
    now,
    "question",
    balanceAccounts,
  );
  if (selection) return { selection, ...(fallback === undefined ? {} : { fallback }) };
  const signedIn = providers.filter(
    (provider) => provider.driver === "claudeAgent" && isProviderReadyForWork(provider),
  );
  const quota = (provider: ServerProvider) => {
    const notice = providerHealthNotice(provider, now, OVERVIEW_MODEL_SELECTION.model);
    return notice?.outOfCredit || notice?.kind === "usage_limit" ? notice : null;
  };
  const limitedProvider = signedIn.find((provider) => quota(provider) !== null);
  const limited = limitedProvider ? quota(limitedProvider) : null;
  if (limited?.outOfCredit) return { unavailable: "Asking is paused: Claude is out of credit." };
  if (limited && limitedProvider) {
    const resetAt = activeProviderFailure(
      limitedProvider,
      now,
      OVERVIEW_MODEL_SELECTION.model,
    )?.resetAt;
    return {
      unavailable: resetAt
        ? `Asking is paused until ${formatProviderResetTime(resetAt, now)}: Claude is at its usage limit.`
        : "Asking is paused: Claude is at its usage limit.",
    };
  }
  return { unavailable: "Asking needs a signed-in agent on this computer." };
}

/**
 * Why the last question got no answer, in one plain line; null while the
 * conversation works or once its latest run answered.
 */
export function overviewFailure(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "lastError" | "lastErrorClass" | "usageLimitResetAt" | "providerRetryAt"
  > | null,
  now: number,
): string | null {
  if (thread?.status !== "failed") return null;
  const why = failureWords(thread.lastErrorClass, thread.lastError).replace(/\.$/u, "");
  if (thread.providerRetryAt !== undefined)
    return `No answer yet. ${why}. Trying again on its own.`;
  const reset =
    thread.lastErrorClass === "usage_limit" &&
    thread.usageLimitResetAt &&
    Date.parse(thread.usageLimitResetAt) > now
      ? ` Try again after ${formatProviderResetTime(thread.usageLimitResetAt, now)}.`
      : "";
  return `Couldn't answer. ${why}.${reset}`;
}

/** Each device keeps its own on/off switch for Overview; it starts on. */
export const OVERVIEW_ENABLED_STORAGE_KEY = "t3code:overview-enabled";

export function makeOverviewThreadId(uuid: string): ThreadId {
  return ThreadId.make(`${OVERVIEW_THREAD_ID_PREFIX}${uuid}`);
}

/**
 * The conversation Overview continues: the newest one still around. Pass the
 * instance the ask box runs on to skip one started on another account, so a
 * fallback starts its own conversation instead of switching providers mid-thread.
 */
export function currentOverviewThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  instanceId?: ProviderInstanceId,
): OrchestrationV2ThreadShell | null {
  let current: OrchestrationV2ThreadShell | null = null;
  for (const thread of threads) {
    if (instanceId !== undefined && thread.modelSelection.instanceId !== instanceId) continue;
    if (!isOverviewThreadId(thread.id) || thread.deletedAt !== null || thread.archivedAt !== null) {
      continue;
    }
    if (
      current === null ||
      DateTime.toEpochMillis(thread.createdAt) > DateTime.toEpochMillis(current.createdAt)
    ) {
      current = thread;
    }
  }
  return current;
}

const BRIEFING_START = "Brief me on what changed since ";
const BRIEFING_END =
  ". In 2–4 short lines: what finished and what came of it, what needs me, what looks stuck, and what is still running with any expected finish time the chats give. Link each chat. Plain words.";

export function overviewBriefingPrompt(since: string): string {
  return `${BRIEFING_START}${since}${BRIEFING_END}`;
}

export function isOverviewBriefingPrompt(text: string): boolean {
  return text.startsWith(BRIEFING_START) && text.endsWith(BRIEFING_END);
}

export const OVERVIEW_LAST_LOOKED_STORAGE_KEY = "t3code:overview-last-looked";

const OVERVIEW_RETRY_PREFIX = "overview-retry:";

export const overviewRetryMessageId = (messageId: MessageId): MessageId =>
  MessageId.make(`${OVERVIEW_RETRY_PREFIX}${messageId}`);

export interface OverviewEntry {
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly streaming: boolean;
  readonly actions?: ReadonlyArray<OverviewOfferedAction>;
}

/**
 * The user's questions and, for each answer, only Overview's latest words: an
 * aside it writes before reading a chat is replaced by the reply that follows.
 */
export function overviewEntries(
  projection: Pick<OrchestrationV2ThreadProjection, "messages"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
): ReadonlyArray<OverviewEntry> {
  return overviewConversation(projection).entries;
}

export function overviewConversation(
  projection: Pick<OrchestrationV2ThreadProjection, "messages"> &
    Partial<Pick<OrchestrationV2ThreadProjection, "turnItems" | "runs">>,
) {
  const offers = new Map<RunId, OverviewOfferedAction[]>();
  for (const item of projection.turnItems ?? []) {
    if (
      item.type !== "dynamic_tool" ||
      item.status !== "completed" ||
      item.runId === null ||
      item.overviewAction === undefined
    )
      continue;
    const offer = { ...item.overviewAction, id: item.id };
    const existing = offers.get(item.runId);
    if (existing) existing.push(offer);
    else offers.set(item.runId, [offer]);
  }
  const entries: Array<OverviewEntry & { readonly runId: RunId | null }> = [];
  let briefing: (OverviewEntry & { readonly at: number }) | null = null;
  let latestBriefingPromptId: MessageId | null = null;
  const briefingRuns = new Map<RunId, MessageId>();
  const hiddenPrompts = new Set<MessageId>();
  const hiddenRuns = new Set<RunId>();
  const questionRetries = new Set(
    projection.messages.flatMap((message) =>
      message.role === "user" && message.id.startsWith(OVERVIEW_RETRY_PREFIX)
        ? [message.id.slice(OVERVIEW_RETRY_PREFIX.length)]
        : [],
    ),
  );
  const retriedRuns = new Set(
    projection.messages.flatMap((message) =>
      message.role === "user" && message.runId !== null && questionRetries.has(message.id)
        ? [message.runId]
        : [],
    ),
  );
  for (const message of projection.messages) {
    const text = message.text.trim();
    if (message.role !== "assistant" && message.role !== "user") continue;
    if (
      message.role === "user" &&
      (message.createdBy !== "user" ||
        message.creationSource === "server" ||
        message.creationSource === "provider")
    ) {
      hiddenPrompts.add(message.id);
      if (message.runId !== null) hiddenRuns.add(message.runId);
      continue;
    }
    if (message.role === "user" && isOverviewBriefingPrompt(text)) {
      if (message.runId !== null) briefingRuns.set(message.runId, message.id);
      latestBriefingPromptId = message.id;
      briefing = null;
      continue;
    }
    if (
      message.role === "user" &&
      message.id.startsWith(OVERVIEW_RETRY_PREFIX) &&
      projection.messages.some(
        (entry) => entry.id === message.id.slice(OVERVIEW_RETRY_PREFIX.length),
      )
    )
      continue;
    if (message.role === "assistant" && message.runId !== null && retriedRuns.has(message.runId))
      continue;
    if (message.runId !== null && hiddenRuns.has(message.runId)) continue;
    if (text.length === 0) continue;
    const actions =
      message.role === "assistant" && message.runId !== null
        ? offers.get(message.runId)
        : undefined;
    const entry = {
      ...(actions === undefined ? {} : { actions }),
      id: message.id,
      role: message.role,
      text: overviewMessageText(text, message.context),
      streaming: message.streaming,
    };
    if (entry.role === "assistant" && message.runId !== null && briefingRuns.has(message.runId)) {
      if (briefingRuns.get(message.runId) === latestBriefingPromptId) {
        briefing = { ...entry, at: DateTime.toEpochMillis(message.updatedAt) };
      }
      continue;
    }
    const previous = entries.at(-1);
    const withRun = { ...entry, runId: message.runId };
    if (
      entry.role === "assistant" &&
      previous?.role === "assistant" &&
      previous.runId === message.runId
    ) {
      entries[entries.length - 1] = withRun;
    } else {
      entries.push(withRun);
    }
  }
  const runs = projection.runs?.filter((run) => !hiddenPrompts.has(run.userMessageId)) ?? [];
  const latestRun = runs.findLast(
    (run) => run.status !== "rolled_back" && !(run.status === "queued" && run.queueHeld),
  );
  const briefingRun = runs.findLast((run) => run.userMessageId === latestBriefingPromptId);
  return {
    entries: entries.map(({ runId: _runId, ...entry }) => entry),
    briefing,
    latestBriefingPromptId,
    working: runs.some(isOverviewRunWorking),
    briefingWorking: briefingRun !== undefined && isOverviewRunWorking(briefingRun),
    briefingFailed: briefingRun?.status === "failed",
    questionFailed:
      latestRun?.status === "failed" && latestRun.userMessageId !== latestBriefingPromptId,
  };
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function isOverviewRunWorking(run: OrchestrationV2ThreadProjection["runs"][number]): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status) && !(run.status === "queued" && run.queueHeld);
}

/** Overview feeds use ordinary thread links; the stored prompt retains its structured context. */
export function overviewMessageText(text: string, context?: OrchestrationMessageContext): string {
  return replaceComposerContextReferences(text, (reference) => {
    const record = context?.records.find((entry) => entry.contextId === reference.contextId);
    return record?.kind === "thread" && !("payload" in record)
      ? formatThreadLink(record.threadId, reference.label)
      : reference.source;
  });
}
