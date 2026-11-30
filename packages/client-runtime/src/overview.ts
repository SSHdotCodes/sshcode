import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import {
  isProviderAvailable,
  isOverviewThreadId,
  OVERVIEW_THREAD_ID_PREFIX,
  ProviderInstanceId,
  ThreadId,
  type MessageId,
  type ModelSelection,
  type ServerProvider,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationMessageContext,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { failureWords } from "./needsYou.ts";
import { formatProviderResetTime, providerHealthNotice } from "./providerHealth.ts";

/** Overview has no model picker: it always runs on this fast, low-usage model. */
export const OVERVIEW_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
  options: [{ id: "effort", value: "high" }],
};

/**
 * The model the ask box runs on. Overview's read-only tools and prompt exist
 * only in the Claude adapter, so it falls back to another signed-in Claude
 * account, never to another provider that could change things. `null` while
 * the machine's providers are unknown.
 */
export function overviewAskModel(
  providers: ReadonlyArray<ServerProvider> | null,
  now: number,
): { readonly selection: ModelSelection } | { readonly unavailable: string } | null {
  if (providers === null) return null;
  const signedIn = providers.filter(
    (provider) =>
      provider.driver === "claudeAgent" &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.status !== "error" &&
      provider.status !== "disabled" &&
      provider.auth.status !== "unauthenticated",
  );
  const quota = (provider: ServerProvider) => {
    const notice = providerHealthNotice(provider, now, OVERVIEW_MODEL_SELECTION.model);
    return notice?.outOfCredit || notice?.kind === "usage_limit" ? notice : null;
  };
  const usable = signedIn.filter((provider) => quota(provider) === null);
  const chosen =
    usable.find((provider) => provider.instanceId === OVERVIEW_MODEL_SELECTION.instanceId) ??
    usable[0];
  if (chosen) return { selection: { ...OVERVIEW_MODEL_SELECTION, instanceId: chosen.instanceId } };
  const limitedProvider = signedIn.find((provider) => quota(provider) !== null);
  const limited = limitedProvider ? quota(limitedProvider) : null;
  if (limited?.outOfCredit) return { unavailable: "Asking is paused: Claude is out of credit." };
  if (limited) {
    const resetAt = limitedProvider?.recentFailure?.resetAt;
    return {
      unavailable: resetAt
        ? `Asking is paused until ${formatProviderResetTime(resetAt, now)}: Claude is at its usage limit.`
        : "Asking is paused: Claude is at its usage limit.",
    };
  }
  return { unavailable: "Asking needs Claude signed in on this machine." };
}

/**
 * Why the last question got no answer, in one plain line; null while the
 * conversation works or once its latest run answered.
 */
export function overviewFailure(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "lastError" | "lastErrorClass" | "usageLimitResetAt"
  > | null,
  now: number,
): string | null {
  if (thread?.status !== "failed") return null;
  const reset =
    thread.lastErrorClass === "usage_limit" && thread.usageLimitResetAt
      ? ` Try again after ${formatProviderResetTime(thread.usageLimitResetAt, now)}.`
      : "";
  return `Couldn't answer. ${failureWords(thread.lastErrorClass, thread.lastError).replace(/\.$/u, "")}.${reset}`;
}

/** Each device keeps its own on/off switch for Overview; it starts on. */
export const OVERVIEW_ENABLED_STORAGE_KEY = "t3code:overview-enabled";

/** Questions to start from when the conversation is empty. */
export const OVERVIEW_SUGGESTIONS = [
  "What's going on?",
  "Does anything need me?",
  "What finished recently?",
] as const;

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

export interface OverviewEntry {
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly streaming: boolean;
}

/**
 * The user's questions and, for each answer, only Overview's latest words: an
 * aside it writes before reading a chat is replaced by the reply that follows.
 */
export function overviewEntries(
  projection: Pick<OrchestrationV2ThreadProjection, "messages">,
): ReadonlyArray<OverviewEntry> {
  const entries: Array<OverviewEntry & { readonly runId: string | null }> = [];
  for (const message of projection.messages) {
    if (message.role === "system" || message.text.trim().length === 0) continue;
    const entry = {
      id: message.id,
      role: message.role,
      text: overviewMessageText(message.text.trim(), message.context),
      streaming: message.streaming,
      runId: message.runId,
    };
    const previous = entries.at(-1);
    if (
      entry.role === "assistant" &&
      previous?.role === "assistant" &&
      previous.runId === entry.runId
    ) {
      entries[entries.length - 1] = entry;
    } else {
      entries.push(entry);
    }
  }
  return entries.map(({ runId: _runId, ...entry }) => entry);
}

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function overviewIsWorking(
  projection: Pick<OrchestrationV2ThreadProjection, "runs">,
): boolean {
  return projection.runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status));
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
