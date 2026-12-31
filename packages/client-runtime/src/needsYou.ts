import {
  CHAT_ONLY_WAKE_STREAK_LIMIT,
  isHelperThreadId,
  isProviderNativeSubagentThread,
  SCHEDULE_PAUSED_CHAT_DELETED,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type CommandId,
  type EnvironmentId,
  type NeedsYouItem,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ThreadShell,
  type OutsideAgentSignIn,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ScheduledTask,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
  type UserInputImage,
} from "@t3tools/contracts";
import { isDiskFullMessage } from "@t3tools/shared/diskFull";
import { isRefusedKey } from "@t3tools/shared/refusedKey";
import * as DateTime from "effect/DateTime";

import { isChatOnSettledShelf, resolveChatStatus } from "./state/chatOrder.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import { displayThreadTitle } from "./privacy.ts";
import { formatProviderResetTime, signedOutByRun } from "./providerHealth.ts";
import { scheduledTaskRunAction } from "./scheduledMessage.ts";
import { agentExit } from "./state/providerErrorPresentation.ts";
import { failureNeedsYou, UNOPENED_FAILURE_ATTENTION_MS } from "./state/threadInbox.ts";
import { effectiveSnoozed } from "./state/threadSettled.ts";
import { remoteHeldNeedsYouText, remoteLinkPeerName, threadLinksOf } from "./threadLinks.ts";

/**
 * Overview's "Needs you" list: one row per thing that waits on the person,
 * across every connected environment, most urgent kind first and oldest first
 * within a kind. Web and mobile render these rows and run their actions with
 * the RPCs the chat screen already uses.
 */
export const NEEDS_YOU_KINDS = [
  "approval",
  "question",
  "secret",
  "plan",
  "failed",
  "restart-stopped",
  "link-paused",
  "remote-link-request",
  "remote-held",
  "sign-in",
  "scheduled-task",
  "monitor-died",
  "outside-agent",
] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];

export type NeedsYouAction =
  | {
      readonly type: "approval";
      readonly decision: ProviderApprovalDecision;
      readonly label: string;
    }
  | {
      readonly type: "answer";
      readonly questionId: string;
      readonly label: string;
      /** The text sent as the answer; the label without its "(Recommended)" mark is shown. */
      readonly answer: string;
      readonly recommended: boolean;
      /** The option's picture, shown small above its button. */
      readonly image?: UserInputImage;
    }
  | { readonly type: "retry"; readonly label: "Try again" }
  | { readonly type: "continue"; readonly label: "Continue" }
  | { readonly type: "continue-link"; readonly label: "Continue"; readonly linkId: CommandId }
  | { readonly type: "unlink"; readonly label: "Unlink"; readonly linkId: CommandId }
  | { readonly type: "remote-approve"; readonly label: "Approve"; readonly linkId: CommandId }
  | { readonly type: "remote-decline"; readonly label: "Decline"; readonly linkId: CommandId }
  | { readonly type: "remote-deliver-held"; readonly label: "Deliver"; readonly linkId: CommandId }
  | { readonly type: "remote-discard-held"; readonly label: "Discard"; readonly linkId: CommandId }
  | { readonly type: "sign-in"; readonly label: "Sign in" }
  | { readonly type: "run-now"; readonly label: "Run now" }
  | { readonly type: "outside-agent"; readonly label: "Review" }
  | { readonly type: "open"; readonly label: "Open" };

export interface NeedsYouRow {
  /** Unique across environments; stable while the thing still waits. */
  readonly key: string;
  readonly kind: NeedsYouKind;
  readonly environmentId: EnvironmentId;
  /** The chat this row is about, and the one Open goes to. */
  readonly threadId: ThreadId | null;
  readonly openThreadId: ThreadId | null;
  /** Where to open a delegated question when its lead is on another computer. */
  readonly remoteLead?: ScopedThreadRef;
  /** Chat or subagent title, task name, provider or agent name. */
  readonly title: string;
  /** For a subagent: its lead chat's title, shown muted. */
  readonly leadTitle: string | null;
  /** Instance whose mark the row shows; null for rows that are not about a chat or provider. */
  readonly providerInstanceId: ProviderInstanceId | null;
  /** What exactly is asked, one or two lines. */
  readonly text: string;
  /** Epoch ms it started waiting. */
  readonly since: number;
  /** Epoch ms a usage limit resets, for limit rows. */
  readonly resetsAt: number | null;
  /** The first action is the primary one. */
  readonly actions: ReadonlyArray<NeedsYouAction>;
  /** What the actions need. */
  readonly item: NeedsYouItem | null;
  readonly shell: EnvironmentThreadShell | null;
  readonly scheduledTask: ScheduledTask | null;
  readonly signIn: OutsideAgentSignIn | null;
  /** On a sign-in row: how many chats stopped because of it. Absent for none. */
  readonly stoppedChats?: number;
}

export interface NeedsYouEnvironment {
  readonly environmentId: EnvironmentId;
  readonly includePausedLinks?: boolean;
  /** Server advertises threadLinksRemote; without it remote rows are hidden entirely. */
  readonly includeRemoteLinks?: boolean;
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  /** The server's list; null while it loads or when the server predates it. */
  readonly items: ReadonlyArray<NeedsYouItem> | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly scheduledTasks: ReadonlyArray<ScheduledTask>;
  readonly outsideAgentSignIns: ReadonlyArray<OutsideAgentSignIn>;
}

const KIND_RANK = new Map<string, number>(NEEDS_YOU_KINDS.map((kind, index) => [kind, index]));

const RECOMMENDED = /\s*\(recommended\)\s*$/iu;

/** Threads whose shell shows a plan ready, for the server to read only those plans. */
export function needsYouPlanThreadIds(
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<ThreadId> {
  const ids: ThreadId[] = [];
  for (const shell of shells) {
    if (
      shell.hasActionableProposedPlan &&
      shell.archivedAt === null &&
      shell.deletedAt === null &&
      !isChatOnSettledShelf(shell)
    )
      ids.push(shell.id);
    if (ids.length === 100) break;
  }
  return ids;
}

/**
 * Changes only when something the server list reads may have changed, so a
 * busy chat streaming progress does not re-ask the server.
 */
export function needsYouRefreshKey(shells: ReadonlyArray<EnvironmentThreadShell>): string {
  const parts: string[] = [];
  for (const shell of shells) {
    const request = shell.source.pendingRuntimeRequest;
    if (
      request == null &&
      !shell.hasActionableProposedPlan &&
      shell.pendingSubagentRequest == null &&
      shell.runtime?.status !== "running"
    )
      continue;
    parts.push(
      `${shell.id}:${request?.id ?? ""}:${shell.pendingSubagentRequest ?? ""}:${shell.hasActionableProposedPlan ? 1 : 0}:${shell.latestRun?.runId ?? ""}:${shell.lastVisitedAt ?? ""}`,
    );
  }
  return parts.join("|");
}

const FAILURE_WORDS: Record<string, string> = {
  usage_limit: "Hit its usage limit",
  billing_error: "Stopped: the account is out of credit",
  subscription_error: "Stopped: the subscription does not include this model",
  authentication_error: "Stopped: the account is signed out",
  provider_error: "The provider returned an error",
  transport_error: "Lost the connection to the provider",
  permission_error: "Stopped: a permission was refused",
  validation_error: "Could not start the request",
};

/** The agent's own program ended. No connection was lost, and the message says how it ended. */
const PROGRAM_ENDED =
  /\b(?:killed by signal|(?:exited|stopped) unexpectedly|stopped before it finished|stopped sending responses|could not read what the agent.s program sent)\b/iu;

/** The error class in plain words; the message itself only where the class says nothing. */
export function failureText(shell: Pick<EnvironmentThreadShell, "runtime">): string {
  const reason = failureWords(shell.runtime?.lastErrorClass, shell.runtime?.lastError);
  return agentExit(reason) ?? reason;
}

export function failureWords(
  errorClass: OrchestrationV2ProviderFailureClass | null | undefined,
  lastError: string | null | undefined,
): string {
  if (errorClass === "authentication_error" && isRefusedKey(lastError ?? ""))
    return "Stopped: the API key was refused";
  if (isDiskFullMessage(lastError ?? "")) return "Stopped: the disk is full";
  const words =
    errorClass &&
    !(
      (errorClass === "transport_error" || errorClass === "provider_error") &&
      PROGRAM_ENDED.test(lastError ?? "")
    )
      ? FAILURE_WORDS[errorClass]
      : undefined;
  const message = lastError?.trim();
  // A validation failure can come from local setup before a provider ever sees the request.
  // Both broad classes need the short reason, with the same response-body filtering below.
  if (words && (!message || (errorClass !== "provider_error" && errorClass !== "validation_error")))
    return words;
  if (!message) return "Failed";
  // Provider responses can include the entire rejected input. Keep the HTTP
  // status for diagnosis without copying a response body to a compact list.
  const status = /\b(?:status(?: code)?|http)\s*:?\s*([45]\d\d)\b/iu.exec(message)?.[1];
  if (status) {
    const reason =
      status === "429"
        ? "The provider is rate limiting requests"
        : status === "401"
          ? "The provider requires sign-in"
          : status === "403"
            ? "The provider refused access"
            : status.startsWith("4")
              ? "The provider rejected the request"
              : "The provider returned an error";
    return reason + " (" + status + ")";
  }
  if (/^(?:\{|\[\s*\{)|\bbody\s*:|\{\s*"/iu.test(message)) return "The provider returned an error";
  return firstLine(message);
}

function firstLine(text: string): string {
  const line = text.split("\n").find((part) => part.trim().length > 0) ?? text;
  // Never end on the first half of an emoji.
  return line.length > 240 ? `${line.slice(0, 239).replace(/[\uD800-\uDBFF]$/u, "")}…` : line;
}

function epochMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isSubagent(shell: EnvironmentThreadShell): boolean {
  return shell.lineage.relationshipToParent === "subagent";
}

/** A `delegate_task` child's question is its lead agent's to answer first. */
function questionIsForLead(shell: EnvironmentThreadShell): boolean {
  return (
    isSubagent(shell) &&
    (shell.forkedFrom?.type === "node" || shell.lineage.parentEnvironmentId !== undefined) &&
    !isProviderNativeSubagentThread(shell.source)
  );
}

function indexShells(environments: ReadonlyArray<NeedsYouEnvironment>) {
  return new Map(
    environments.map(
      ({ environmentId, shells }) =>
        [environmentId, new Map(shells.map((shell) => [String(shell.id), shell]))] as const,
    ),
  );
}

/** The lead chat above a subagent: the nearest ancestor that is not a subagent. */
function leadShell(
  shell: EnvironmentThreadShell,
  index: ReturnType<typeof indexShells>,
): EnvironmentThreadShell | null {
  let current: EnvironmentThreadShell | undefined = shell;
  for (let depth = 0; current && isSubagent(current) && depth < 16; depth++) {
    const parentId: ThreadId | null = current.lineage.parentThreadId;
    const computer: EnvironmentId = current.lineage.parentEnvironmentId ?? current.environmentId;
    current = parentId === null ? undefined : index.get(computer)?.get(parentId);
  }
  return current && current !== shell && !isSubagent(current) ? current : null;
}

function isLive(
  shell: EnvironmentThreadShell | undefined,
  nowIso: string,
  index: ReturnType<typeof indexShells>,
): shell is EnvironmentThreadShell {
  if (
    shell === undefined ||
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    isHelperThreadId(shell.id) ||
    effectiveSnoozed(shell, { now: nowIso })
  )
    return false;
  if (isSubagent(shell)) {
    const lead = leadShell(shell, index);
    if (
      lead !== null &&
      (lead.archivedAt !== null ||
        lead.deletedAt !== null ||
        effectiveSnoozed(lead, { now: nowIso }))
    )
      return false;
  }
  return true;
}

/** Pending answers: options as buttons only for one single-select question with at most four. */
export function answerActions(item: NeedsYouItem): ReadonlyArray<NeedsYouAction> {
  const questions = item.questions ?? [];
  const question = questions[0];
  if (questions.length !== 1 || !question || question.multiSelect === true) return [];
  if (question.options.length === 0 || question.options.length > 4) return [];
  if (item.responseCapability === "not_resumable") return [];
  const actions = question.options.map((option) => ({
    type: "answer" as const,
    questionId: question.id,
    label: option.label.replace(RECOMMENDED, ""),
    answer: option.value ?? option.label,
    recommended: RECOMMENDED.test(option.label),
    ...(option.image === undefined ? {} : { image: option.image }),
  }));
  // Recommended first; a stable sort keeps the rest in the agent's order.
  return [...actions.filter((a) => a.recommended), ...actions.filter((a) => !a.recommended)];
}

/** Approve and Decline, limited to the decisions the provider advertised. */
export function approvalActions(item: NeedsYouItem): ReadonlyArray<NeedsYouAction> {
  if (item.responseCapability !== "live") return [];
  const offered = item.approvalOptions;
  const allows = (decision: string) =>
    offered === undefined || offered.some((option) => option.decision === decision);
  return [
    ...(allows("accept")
      ? [{ type: "approval" as const, decision: "accept" as const, label: "Approve" }]
      : []),
    ...(allows("decline")
      ? [{ type: "approval" as const, decision: "decline" as const, label: "Decline" }]
      : []),
  ];
}

function approvalText(item: NeedsYouItem): string {
  if (item.text?.trim()) return firstLine(item.text.trim());
  switch (item.requestKind) {
    case "command":
      return "Wants to run a command";
    case "file-read":
      return "Wants to read a file";
    case "file-change":
      return "Wants to change files";
    case "mcp-elicitation":
      return item.detail ? `${item.detail} wants access` : "An app wants access";
    default:
      return "Wants permission";
  }
}

const OPEN = { type: "open", label: "Open" } as const;

/**
 * Retry exists where the chat's Resume does: the server resumes only a run a
 * usage limit stopped (an interrupted run is the restart row's Continue).
 * Before the reset it would only fail again, so it waits for the reset.
 */
function retryable(shell: EnvironmentThreadShell, now: number): boolean {
  if (shell.latestRun === null || isSubagent(shell)) return false;
  if (shell.latestRun.status !== "failed" || shell.runtime?.lastErrorClass !== "usage_limit")
    return false;
  const resetsAt = epochMs(shell.runtime.usageLimitResetAt);
  return resetsAt === null || resetsAt <= now;
}

function leadIsWorking(lead: EnvironmentThreadShell | null): boolean {
  const status = lead?.runtime?.status;
  return (
    status === "running" ||
    status === "starting" ||
    status === "waiting" ||
    status === "queued" ||
    status === "preparing"
  );
}

/** A subagent's question wakes its resting lead, which takes a moment. */
const LEAD_ANSWERS_WITHIN_MS = 60_000;

/**
 * A failed subagent asks for the person when it failed in the last day, it was
 * not opened since, and its lead chat is not working: a working lead is
 * already handling its subagent's failure.
 */
function subagentFailureNeedsYou(
  shell: EnvironmentThreadShell,
  lead: EnvironmentThreadShell | null,
  now: number,
): boolean {
  if (shell.runtime?.status !== "failed" || shell.runtime.retryAt !== undefined) return false;
  const failedAt = epochMs(shell.latestRun?.completedAt ?? shell.updatedAt);
  if (failedAt === null || now - failedAt >= UNOPENED_FAILURE_ATTENTION_MS) return false;
  const visitedAt = epochMs(shell.lastVisitedAt);
  if (visitedAt !== null && visitedAt >= failedAt) return false;
  return !leadIsWorking(lead);
}

function providerTitle(providers: ReadonlyArray<ServerProvider>, instanceId: ProviderInstanceId) {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  return provider?.displayName ?? String(instanceId);
}

/** Every row for one environment, unordered. */
export function needsYouEnvironmentRows(
  environment: NeedsYouEnvironment,
  now: number,
  index = indexShells([environment]),
): ReadonlyArray<NeedsYouRow> {
  const { environmentId } = environment;
  const nowIso = DateTime.formatIso(DateTime.makeUnsafe(now));
  const byId = index.get(environmentId)!;
  const live = (shell: EnvironmentThreadShell | undefined): shell is EnvironmentThreadShell =>
    isLive(shell, nowIso, index);
  const rows: NeedsYouRow[] = [];
  const base = {
    environmentId,
    leadTitle: null,
    resetsAt: null,
    item: null,
    shell: null,
    scheduledTask: null,
    signIn: null,
  };
  const chatRow = (
    shell: EnvironmentThreadShell,
    row: Pick<NeedsYouRow, "key" | "kind" | "text" | "since" | "actions"> &
      Partial<Pick<NeedsYouRow, "item" | "resetsAt" | "openThreadId" | "remoteLead">>,
  ): NeedsYouRow => {
    const lead = isSubagent(shell) ? leadShell(shell, index) : null;
    return {
      ...base,
      openThreadId: shell.id,
      ...row,
      threadId: shell.id,
      title: displayThreadTitle(shell.title),
      leadTitle: lead && displayThreadTitle(lead.title),
      providerInstanceId: shell.providerInstanceId,
      shell,
    };
  };

  for (const shell of environment.includeRemoteLinks === true ? environment.shells : []) {
    if (!live(shell)) continue;
    for (const link of threadLinksOf(shell)) {
      const remote = link.remote;
      if (remote === undefined) continue;
      const name = remoteLinkPeerName(remote);
      if (remote.state === "pending" && remote.role === "host") {
        rows.push({
          ...base,
          key: `${environmentId}:remote-request:${link.id}`,
          kind: "remote-link-request",
          threadId: shell.id,
          openThreadId: shell.id,
          title: `Link request from “${name}”`,
          providerInstanceId: null,
          text: `“${name}” wants to link with this chat.`,
          since: now,
          actions: [
            { type: "remote-approve", label: "Approve", linkId: link.id },
            { type: "remote-decline", label: "Decline", linkId: link.id },
            OPEN,
          ],
          shell,
        });
      }
      if ((remote.heldCount ?? 0) > 0) {
        rows.push({
          ...base,
          key: `${environmentId}:remote-held:${link.id}:${remote.heldCount}`,
          kind: "remote-held",
          threadId: shell.id,
          openThreadId: shell.id,
          title: displayThreadTitle(shell.title),
          providerInstanceId: null,
          text: remoteHeldNeedsYouText(remote.heldCount ?? 0, name),
          since: now,
          actions: [
            { type: "remote-deliver-held", label: "Deliver", linkId: link.id },
            { type: "remote-discard-held", label: "Discard", linkId: link.id },
            OPEN,
          ],
          shell,
        });
      }
    }
  }

  if (environment.includePausedLinks) {
    for (const shell of environment.shells) {
      if (!live(shell)) continue;
      for (const link of threadLinksOf(shell)) {
        if (link.pausedAt === undefined || link.anchorThreadId !== shell.id) continue;
        const peer = link.memberIds
          .map((id) => byId.get(id))
          .find(
            (candidate) =>
              live(candidate) &&
              candidate.id !== shell.id &&
              threadLinksOf(candidate).some((entry) => entry.id === link.id),
          );
        if (peer === undefined) continue;
        rows.push({
          ...base,
          key: `${environmentId}:link:${link.id}:${link.pausedAt}`,
          kind: "link-paused",
          threadId: shell.id,
          openThreadId: null,
          title: `“${displayThreadTitle(shell.title)}” and “${displayThreadTitle(peer.title)}” are only talking`,
          providerInstanceId: null,
          text: `Paused after ${CHAT_ONLY_WAKE_STREAK_LIMIT} messages with no work in between.`,
          since: epochMs(link.pausedAt) ?? now,
          actions: [
            { type: "continue-link", label: "Continue", linkId: link.id },
            { type: "unlink", label: "Unlink", linkId: link.id },
          ],
          shell,
        });
      }
    }
  }

  // The shell can get here before the detailed requests, or the computer can
  // disconnect between the two. Offer only Open until the real choices arrive.
  const items = [...(environment.items ?? [])];
  const listed = new Set(items.map((item) => item.id));
  for (const shell of environment.shells) {
    const request = shell.source.pendingRuntimeRequest;
    if (!request || request.kind === "auth_refresh" || request.kind === "dynamic_tool_call")
      continue;
    const secret = request.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX);
    const id = `${secret ? "secret" : "request"}:${request.id}`;
    if (listed.has(id)) continue;
    items.push({
      id,
      kind: secret ? "secret" : request.kind === "user_input" ? "question" : "approval",
      at: request.createdAt,
      threadId: shell.id,
      requestKind: request.kind,
      ...(request.kind === "user_input" && !secret ? { text: "Open the chat to answer" } : {}),
      ...(request.id.startsWith(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}api-key:`)
        ? { detail: "API key" }
        : {}),
    });
  }

  for (const item of items) {
    if (!KIND_RANK.has(item.kind) && item.kind !== "board-question") continue;
    const shell = byId.get(String(item.threadId));
    if (!live(shell)) continue;
    if (
      (item.kind === "plan" || item.kind === "monitor-died" || item.kind === "restart-stopped") &&
      isChatOnSettledShelf(shell)
    )
      continue;
    const since = DateTime.toEpochMillis(item.at);
    const key = `${environmentId}:${item.id}`;
    // An idle chat's visit can arrive from another computer without refreshing the list.
    // Follow the server's trackedEntryCleared while the cached list catches up.
    if (
      (item.kind === "monitor-died" || item.kind === "restart-stopped") &&
      (epochMs(shell.lastVisitedAt) ?? 0) >= since
    )
      continue;
    switch (item.kind) {
      case "approval":
        rows.push(
          chatRow(shell, {
            key,
            kind: "approval",
            text: approvalText(item),
            since,
            item,
            actions: [...approvalActions(item), OPEN],
          }),
        );
        break;
      case "question": {
        // An async question on a local subagent whose run already ended is no longer
        // blocking its parent, matching `subagentWaitsOn` in the sidebar and chat view.
        const latestStatus = shell.latestRun?.status;
        if (
          isSubagent(shell) &&
          shell.lineage.parentEnvironmentId === undefined &&
          shell.runtime?.activeRunId === null &&
          (latestStatus === "completed" ||
            latestStatus === "failed" ||
            latestStatus === "cancelled" ||
            latestStatus === "interrupted")
        )
          break;
        const forLead = questionIsForLead(shell);
        const lead = forLead ? leadShell(shell, index) : null;
        // The lead answers it or asks the person itself, as for a failed subagent.
        if (lead !== null && (leadIsWorking(lead) || now - since < LEAD_ANSWERS_WITHIN_MS)) break;
        const answers = forLead ? [] : answerActions(item);
        const text = item.text?.trim() || "Has a question";
        rows.push(
          chatRow(shell, {
            key,
            kind: "question",
            // Whoever answers in the row must see how the question ends.
            text: answers.length > 0 ? text : firstLine(text),
            since,
            item,
            actions: [...answers, OPEN],
            ...(lead === null
              ? {}
              : lead.environmentId === environmentId
                ? { openThreadId: lead.id }
                : { remoteLead: { environmentId: lead.environmentId, threadId: lead.id } }),
          }),
        );
        break;
      }
      case "board-question":
        rows.push(
          chatRow(shell, {
            key,
            kind: "question",
            text: firstLine(item.text?.trim() || "Has a question"),
            since,
            item,
            actions: [OPEN],
          }),
        );
        break;
      case "secret":
        rows.push(
          chatRow(shell, {
            key,
            kind: "secret",
            text: item.text?.trim() || (item.detail === "API key" ? "An API key" : "A secret"),
            since,
            item,
            actions: [OPEN],
          }),
        );
        break;
      case "plan":
        // A cached plan can outlast a switch to Code or a new turn.
        if (shell.interactionMode !== "plan" || resolveChatStatus(shell) === "working") break;
        rows.push(
          chatRow(shell, {
            key,
            kind: "plan",
            text: item.text?.trim() || "Ready to review",
            since,
            item,
            actions: [OPEN],
          }),
        );
        break;
      case "restart-stopped":
        if (item.runId !== undefined && shell.latestRun && shell.latestRun.runId !== item.runId)
          break;
        rows.push(
          chatRow(shell, {
            key,
            kind: "restart-stopped",
            text: item.reason === "limit" ? "Restarted too often in a row" : "Stopped by a restart",
            since,
            item,
            actions:
              isSubagent(shell) || item.runId === undefined
                ? [OPEN]
                : [{ type: "continue", label: "Continue" }, OPEN],
          }),
        );
        break;
      case "monitor-died":
        rows.push(
          chatRow(shell, {
            key,
            kind: "monitor-died",
            text: item.text ? `Stopped: ${item.text}` : "Stopped",
            since,
            item,
            actions: [OPEN],
          }),
        );
        break;
    }
  }

  // Older servers do not list plans; the shell still says one is ready.
  const listedPlans = new Set(
    environment.items?.filter((item) => item.kind === "plan").map((i) => i.threadId),
  );
  const signedOut = environment.providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      (provider.auth.status === "unauthenticated" || signedOutByRun(provider) !== null),
  );
  // One sign-in fixes them all, so its row counts these chats instead of one row for each.
  const stoppedBySignOut = new Map(
    signedOut.map((provider) => [provider.instanceId, { chats: 0, lastAt: 0 }]),
  );
  for (const shell of environment.shells) {
    if (!live(shell) || isChatOnSettledShelf(shell)) continue;
    const failed =
      failureNeedsYou(shell, now) ||
      (isSubagent(shell) && subagentFailureNeedsYou(shell, leadShell(shell, index), now));
    const stopped =
      shell.runtime?.lastErrorClass === "authentication_error" &&
      !isRefusedKey(shell.runtime.lastError ?? "")
        ? stoppedBySignOut.get(shell.providerInstanceId)
        : undefined;
    const failedAt = failed
      ? (epochMs(shell.latestRun?.completedAt ?? shell.updatedAt) ?? now)
      : now;
    if (failed && stopped !== undefined) {
      stopped.chats++;
      stopped.lastAt = Math.max(stopped.lastAt, failedAt);
    } else if (failed) {
      const limited = shell.runtime?.lastErrorClass === "usage_limit";
      const recovery = shell.limitRecovery;
      const goesOn =
        limited && recovery?.autoResume === true && recovery.runId === shell.latestRun?.runId;
      rows.push(
        chatRow(shell, {
          key: `${environmentId}:failed:${shell.id}:${shell.latestRun?.runId ?? ""}`,
          kind: "failed",
          text: goesOn ? "Hit its usage limit and goes on by itself" : failureText(shell),
          since: failedAt,
          resetsAt: limited ? epochMs(shell.runtime?.usageLimitResetAt) : null,
          actions: retryable(shell, now) ? [{ type: "retry", label: "Try again" }, OPEN] : [OPEN],
        }),
      );
    }
    if (
      shell.hasActionableProposedPlan &&
      resolveChatStatus(shell) !== "working" &&
      !listedPlans.has(shell.id)
    ) {
      // The server's list is behind the shell for a moment; show the plan anyway.
      rows.push(
        chatRow(shell, {
          key: `${environmentId}:plan-shell:${shell.id}`,
          kind: "plan",
          text: "Ready to review",
          since: epochMs(shell.latestRun?.completedAt ?? shell.updatedAt) ?? now,
          actions: [OPEN],
        }),
      );
    }
  }

  for (const provider of signedOut) {
    const { chats: stopped, lastAt } = stoppedBySignOut.get(provider.instanceId)!;
    // Only when it blocks work: a chat on it still waits to go on.
    const blocked =
      stopped > 0 ||
      environment.shells.some(
        (shell) =>
          live(shell) &&
          !isSubagent(shell) &&
          shell.providerInstanceId === provider.instanceId &&
          shell.settledOverride !== "settled" &&
          shell.settledAt === null,
      );
    if (!blocked) continue;
    rows.push({
      ...base,
      key: `${environmentId}:sign-in:${provider.instanceId}`,
      kind: "sign-in",
      threadId: null,
      openThreadId: null,
      title: providerTitle(environment.providers, provider.instanceId),
      providerInstanceId: provider.instanceId,
      text:
        stopped === 0
          ? "Needs you to sign in"
          : `Needs you to sign in. ${stopped} ${stopped === 1 ? "chat" : "chats"} stopped.`,
      // The account keeps the time it was first found signed out; a chat can stop days later.
      since:
        stopped > 0
          ? lastAt
          : (epochMs(signedOutByRun(provider)?.occurredAt ?? provider.checkedAt) ?? now),
      actions: [{ type: "sign-in", label: "Sign in" }],
      ...(stopped === 0 ? {} : { stoppedChats: stopped }),
    });
  }

  for (const task of environment.scheduledTasks) {
    // One that turned itself off is told once, and waits to be moved to another chat or deleted.
    const pausedItself = !task.enabled && task.lastRunError === SCHEDULE_PAUSED_CHAT_DELETED;
    if ((!task.enabled && !pausedItself) || task.lastRunStatus !== "failed") continue;
    const shell = task.threadId === null ? undefined : byId.get(String(task.threadId));
    rows.push({
      ...base,
      key: `${environmentId}:task:${task.id}:${task.lastRunAt ?? ""}`,
      kind: "scheduled-task",
      threadId: task.threadId,
      openThreadId: pausedItself ? null : task.threadId,
      title: task.title,
      providerInstanceId: null,
      text: task.lastRunError ? firstLine(task.lastRunError) : "Its last run failed",
      since: epochMs(task.lastRunAt) ?? now,
      actions:
        pausedItself || !scheduledTaskRunAction(task)
          ? [OPEN]
          : [{ type: "run-now", label: "Run now" }, OPEN],
      shell: shell ?? null,
      scheduledTask: task,
    });
  }

  for (const signIn of environment.outsideAgentSignIns) {
    if (signIn.expiresAt <= now) continue;
    rows.push({
      ...base,
      key: `${environmentId}:outside-agent:${signIn.id}`,
      kind: "outside-agent",
      threadId: null,
      openThreadId: null,
      title: signIn.clientName,
      providerInstanceId: null,
      text: "Asks to sign in to SSHCode",
      since: signIn.requestedAt,
      actions: [{ type: "outside-agent", label: "Review" }],
      signIn,
    });
  }
  return rows;
}

/** Most urgent kind first, oldest first within a kind. */
const KIND_WORDS: Record<NeedsYouKind, string> = {
  approval: "Approval",
  question: "Question",
  secret: "Needs a key",
  plan: "Plan",
  failed: "Failed",
  "restart-stopped": "Interrupted",
  "link-paused": "Link paused",
  "remote-link-request": "Link request",
  "remote-held": "Held message",
  "sign-in": "Sign-in",
  "scheduled-task": "Scheduled task",
  "monitor-died": "Monitor",
  "outside-agent": "Outside agent",
};

/** One or two plain words for what waits, shown muted before the row's text. */
export function needsYouKindLabel(row: Pick<NeedsYouRow, "kind" | "item">): string {
  if (row.kind === "secret" && row.item?.detail === "API key") return "API key";
  return KIND_WORDS[row.kind];
}

/** The row's muted detail line: its kind, then its text. A Link pause's text says it all. */
export function needsYouDetailText(row: Pick<NeedsYouRow, "kind" | "item" | "text">): string {
  if (row.kind === "link-paused") return row.text;
  const text =
    row.kind === "failed"
      ? row.text.replace(/^Stopped:\s*(\S)/u, (_, first: string) => first.toUpperCase())
      : row.text;
  return `${needsYouKindLabel(row)} · ${text}`;
}

/** When a limited row's allowance is back; a weekly limit's names its day. */
export function needsYouResetLabel(resetsAt: number, now: number): string {
  if (resetsAt <= now) return "Limit has reset";
  return `Resets ${formatProviderResetTime(DateTime.formatIso(DateTime.makeUnsafe(resetsAt)), now)}`;
}

/** The Link command a pause row's Continue or Unlink sends, or null for any other action. */
export function needsYouLinkCommand(
  row: Pick<NeedsYouRow, "threadId">,
  action: NeedsYouAction,
  commandId: CommandId,
) {
  if ((action.type !== "continue-link" && action.type !== "unlink") || row.threadId === null)
    return null;
  return {
    action: action.type === "continue-link" ? ("continue" as const) : ("unlink" as const),
    commandId,
    threadId: row.threadId,
    linkId: action.linkId,
  };
}

/** Tapping the row itself opens what it is about; Open is never one of its buttons. */
export function needsYouOpensFromRow(row: Pick<NeedsYouRow, "actions">): boolean {
  return row.actions.some((action) => action.type === "open");
}

/** The answers a row can give in place; a row without any shows no button row. */
export function needsYouButtons(row: Pick<NeedsYouRow, "actions">): ReadonlyArray<NeedsYouAction> {
  return row.actions.filter((action) => action.type !== "open");
}

export function compareNeedsYouRows(left: NeedsYouRow, right: NeedsYouRow): number {
  return (
    (KIND_RANK.get(left.kind) ?? NEEDS_YOU_KINDS.length) -
      (KIND_RANK.get(right.kind) ?? NEEDS_YOU_KINDS.length) ||
    left.since - right.since ||
    left.key.localeCompare(right.key)
  );
}

export function buildNeedsYouRows(
  environments: ReadonlyArray<NeedsYouEnvironment>,
  now: number,
): ReadonlyArray<NeedsYouRow> {
  const index = indexShells(environments);
  const rows = environments.flatMap((environment) =>
    needsYouEnvironmentRows(environment, now, index),
  );
  // Copy before sorting: phones run engines without Array.prototype.toSorted.
  return [...rows].sort(compareNeedsYouRows);
}

/**
 * Rows the person just acted on stay hidden until the next list no longer has
 * them, so a row leaves at once instead of waiting for the server round trip.
 * A held-messages row knows only how many wait, so the next message brings its key back: it
 * leaves with that number instead.
 */
export function withoutResolved(
  rows: ReadonlyArray<NeedsYouRow>,
  resolved: ReadonlySet<string>,
): ReadonlyArray<NeedsYouRow> {
  return resolved.size === 0
    ? rows
    : rows.filter((row) => row.kind === "remote-held" || !resolved.has(row.key));
}

/** "4m", "2h", "3d": how long a row has waited, in the same short form as other chat times. */
export function waitedLabel(since: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - since) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** A row without answer buttons shows at most this many option pictures; "+N" opens the chat. */
export const NEEDS_YOU_MAX_OPTION_PICTURES = 4;

export interface NeedsYouPictures {
  /** The question's own picture, shown small above the options. */
  readonly reference: UserInputImage | null;
  /** Option pictures shown on their own, because the row has no answer buttons to carry them. */
  readonly options: ReadonlyArray<UserInputImage>;
  /** Pictures the row leaves to the chat. */
  readonly more: number;
  /** Every picture in card order, which the viewer pages through. */
  readonly gallery: ReadonlyArray<UserInputImage>;
}

/**
 * The pictures a question row shows small, so the person never answers blind. Option
 * pictures ride on their answer buttons when the row has them; null when the card has none.
 */
export function needsYouPictures(
  row: Pick<NeedsYouRow, "kind" | "item" | "actions">,
): NeedsYouPictures | null {
  if (row.kind !== "question") return null;
  const questions = row.item?.questions ?? [];
  const optionImages = questions.flatMap((question) =>
    question.options.flatMap((option) => (option.image === undefined ? [] : [option.image])),
  );
  const gallery = questions.flatMap((question) => [
    ...(question.image === undefined ? [] : [question.image]),
    ...question.options.flatMap((option) => (option.image === undefined ? [] : [option.image])),
  ]);
  if (gallery.length === 0) return null;
  const reference = questions.find((question) => question.image !== undefined)?.image ?? null;
  const onButtons = row.actions.filter(
    (action) => action.type === "answer" && action.image !== undefined,
  ).length;
  const options = onButtons > 0 ? [] : optionImages.slice(0, NEEDS_YOU_MAX_OPTION_PICTURES);
  const shown = (reference === null ? 0 : 1) + onButtons + options.length;
  return { reference, options, more: gallery.length - shown, gallery };
}

/** The answers an option button sends, as the question card would. */
export function needsYouAnswers(
  action: Extract<NeedsYouAction, { readonly type: "answer" }>,
): Record<string, string> {
  return { [action.questionId]: action.answer };
}

/** Continue or Retry from the list sends what the chat's Resume sends. */
export const NEEDS_YOU_CONTINUE_TEXT = "Continue where you left off.";

/** Only a usage-limit failure supports Resume. Other retries send a fresh prompt for the same work. */
export function failedRunContinuation(
  shell: Pick<OrchestrationV2ThreadShell, "latestRunId" | "lastErrorClass">,
) {
  if (shell.latestRunId === null) return null;
  return shell.lastErrorClass === "usage_limit"
    ? { manualContinuationOfRunId: shell.latestRunId }
    : { continueWorkOfRunId: shell.latestRunId };
}

/** Restart recovery can cancel a run. Continue then sends a new prompt but keeps its clock. */
export function needsYouContinuation(row: NeedsYouRow) {
  const latest = row.shell?.latestRun ?? null;
  if (latest === null) return null;
  if (row.kind === "restart-stopped" && latest.runId === row.item?.runId)
    return latest.status === "interrupted"
      ? { manualContinuationOfRunId: latest.runId }
      : { continueWorkOfRunId: latest.runId };
  return row.kind === "failed" && latest.status === "failed"
    ? failedRunContinuation({
        latestRunId: latest.runId,
        lastErrorClass: row.shell?.runtime?.lastErrorClass ?? null,
      })
    : null;
}
