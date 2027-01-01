import type { PendingBackgroundWorkPresentation } from "@t3tools/client-runtime/state/thread-execution";
import { environmentFetch } from "../lib/environmentFetch";
import { APP_MONITOR_TASK_PREFIX } from "./threadActionMenu.logic";
import * as Option from "effect/Option";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadRunSummary } from "@t3tools/client-runtime/state/models";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { createKeeper, sameFlatEntries } from "../lib/keepValue";
import { snoozeWakeDescription } from "./Sidebar.snooze";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  type ChatFileAttachment,
  type EnvironmentId,
  isProviderDriverKind,
  ProjectId,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2Run,
  type PreviewAnnotationPayload,
  type ProviderInteractionMode,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ScheduledTask,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type ThreadId,
  type ThreadLinkedPullRequest,
  type RunId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import { visibleTurnItemChangeIndex } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import * as DateTime from "effect/DateTime";
import type { ActivePlanState } from "../session-logic";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isUnanswered } from "@t3tools/client-runtime/state/send-once";
import { rewindEnd, type RewindBackup } from "./chat/rewindBackup";
import { videoMimeType } from "@t3tools/shared/video";
import {
  appendCodexArtifactTemplateUsePrompt,
  codexArtifactTemplateUsePrompt,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type ChatMessage,
  isImageAttachment,
  type SessionPhase,
  type Thread,
  type TurnDiffSummary,
} from "../types";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  type DraftThreadState,
} from "../composerDraftStore";
import * as Schema from "effect/Schema";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells, environmentThreadDetails } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { filterTerminalContextsWithText, type TerminalContextDraft } from "../lib/terminalContext";
import { stripInlineContextReferences } from "~/lib/composerContextReferences";
import type { DraftThreadEnvMode } from "../composerDraftStore";
import { collapseExpandedComposerCursor, type ComposerSubmissionIntent } from "../composer-logic";
import type { ReviewCommentContext } from "../reviewCommentContext";
import { derivePhase, type TimelineEntry } from "../session-logic";
import type { PreviewMiniPlayerSource } from "../previewMiniPlayerStore";
import type { DesktopPreviewOverlay } from "../previewStateStore";
import type { RightPanelSurface } from "../rightPanelStore";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../providerInstances";

export const LAST_INVOKED_SCRIPT_BY_PROJECT_KEY = "t3code:last-invoked-script-by-project";
export const MAX_HIDDEN_MOUNTED_TERMINAL_THREADS = 10;

export const ENVIRONMENT_RECONNECT_WARNING_GRACE_MS = 2_000;

export function agentControlledBrowserCloseConfirmation(
  surfaces: readonly RightPanelSurface[],
  desktopByTabId: Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller"> | undefined>>,
): string | null {
  const activeBrowserCount = surfaces.filter(
    (surface) =>
      surface.kind === "preview" &&
      surface.resourceId !== null &&
      desktopByTabId[surface.resourceId]?.controller === "agent",
  ).length;
  if (activeBrowserCount === 0) return null;
  if (activeBrowserCount === 1) {
    return [
      "Close browser while the agent is using it?",
      "The agent is actively controlling this browser. Closing it may interrupt the current browser action.",
    ].join("\n");
  }
  return [
    `Close ${activeBrowserCount} browsers while the agent is using them?`,
    "The agent is actively controlling these browsers. Closing them may interrupt the current browser actions.",
  ].join("\n");
}

/** The floating player hides only while the same source is rendered in the panel. */
export function shouldRenderPreviewMiniPlayer(
  source: PreviewMiniPlayerSource | null,
  renderedRightPanelSurface: RightPanelSurface | null,
): boolean {
  if (source === null) return false;
  if (source.kind === "browser") {
    return !(
      renderedRightPanelSurface?.kind === "preview" &&
      renderedRightPanelSurface.resourceId === source.tabId
    );
  }
  return !(
    renderedRightPanelSurface?.kind === "device" &&
    renderedRightPanelSurface.target?.hostId === source.hostId &&
    renderedRightPanelSurface.target.deviceId === source.deviceId
  );
}

export function shouldOpenProactivePullRequest(
  previousTargetKey: string | null | undefined,
  targetKey: string | null,
): boolean {
  return targetKey !== null && targetKey !== previousTargetKey;
}

interface ProactivePanelObservation {
  threadKey: string;
  runningTurnId: RunId | null | undefined;
  targetKey: string | null | undefined;
  userActionTurnId: RunId | null;
  userActionRevision: number;
}

/** Capture user intent before loading or metadata writes can defer panel activation. */
export function observeProactivePanelUserChoice(
  previous: ProactivePanelObservation | null,
  input: { threadKey: string; runningTurnId: RunId | null; userActionRevision: number },
): ProactivePanelObservation {
  const sameThread = previous?.threadKey === input.threadKey;
  const newTurn =
    sameThread && input.runningTurnId !== null && input.runningTurnId !== previous.userActionTurnId;
  return {
    threadKey: input.threadKey,
    runningTurnId: sameThread ? previous.runningTurnId : undefined,
    targetKey: sameThread ? previous.targetKey : undefined,
    userActionTurnId: input.runningTurnId ?? (sameThread ? previous.userActionTurnId : null),
    userActionRevision:
      !sameThread || newTurn ? input.userActionRevision : previous.userActionRevision,
  };
}

/** Follow a changed server link only when the panel still shows the previous linked PR. */
export function shouldRetargetThreadPullRequestPanel(
  previous: ThreadLinkedPullRequest | null,
  current: ThreadLinkedPullRequest | null,
  surface: RightPanelSurface | null,
): boolean {
  if (previous === null || current === null || surface?.kind !== "pull-request") return false;
  const previousRepository = previous.repository.toLowerCase();
  return (
    (previous.projectId !== current.projectId ||
      previousRepository !== current.repository.toLowerCase() ||
      previous.number !== current.number) &&
    surface.projectId === previous.projectId &&
    surface.repository.toLowerCase() === previousRepository &&
    surface.number === previous.number
  );
}

export function shouldOpenProactiveTurnDiff(input: {
  previousRunningTurnId: RunId | null | undefined;
  runningTurnId: RunId | null;
  settledTurnId: RunId | null;
  turnCompleted: boolean;
}): boolean {
  return (
    input.runningTurnId === null &&
    input.turnCompleted &&
    input.settledTurnId !== null &&
    (input.previousRunningTurnId === undefined ||
      input.settledTurnId === input.previousRunningTurnId)
  );
}

export function resolveProactiveTurnDiffAction(input: {
  checkpoint: Pick<TurnDiffSummary, "status" | "files"> | undefined;
  isGitRepo: boolean | undefined;
  activeSurfaceKind: RightPanelSurface["kind"] | null;
}): "defer" | "ignore" | "open" {
  // An open diff already shows the work; reopening it would reset the chosen scope.
  if (input.activeSurfaceKind === "pull-request" || input.activeSurfaceKind === "diff") {
    return "ignore";
  }
  if (input.checkpoint === undefined || input.checkpoint.status === "missing") return "defer";
  if (input.isGitRepo === undefined) return "defer";
  if (
    !input.isGitRepo ||
    input.checkpoint.status !== "ready" ||
    input.checkpoint.files.length === 0
  ) {
    return "ignore";
  }
  const changedLines = input.checkpoint.files.reduce(
    (total, file) => total + file.additions + file.deletions,
    0,
  );
  return input.checkpoint.files.length >= 3 || changedLines >= 50 ? "open" : "ignore";
}

export function codexArtifactTemplatePromptToAppend(
  currentDraft: string,
  template: CodexArtifactTemplate,
): string | null {
  return appendCodexArtifactTemplateUsePrompt(currentDraft, template) === currentDraft
    ? null
    : codexArtifactTemplateUsePrompt(template);
}

export const LastInvokedScriptByProjectSchema = Schema.Record(ProjectId, Schema.String);

export function resolveEffectiveInteractionMode(input: {
  planModeEnabled: boolean;
  composerInteractionMode: ProviderInteractionMode | null;
  threadInteractionMode: ProviderInteractionMode | null | undefined;
}): ProviderInteractionMode {
  if (!input.planModeEnabled) return "default";
  return input.composerInteractionMode ?? input.threadInteractionMode ?? "default";
}

export function shouldDockDraftHeroForSubmission(input: {
  isDraftHeroState: boolean;
  activeThreadKey: string | null;
  submissionIntent: ComposerSubmissionIntent;
}): boolean {
  return (
    input.submissionIntent === "foreground" &&
    input.isDraftHeroState &&
    input.activeThreadKey !== null
  );
}

export function shouldReleaseTimelineAnchor(input: {
  anchorMessageId: MessageId | null;
  liveFollowEnabled: boolean;
  runningTurnId: RunId | null;
  timelineEntries: ReadonlyArray<TimelineEntry>;
}): boolean {
  if (input.anchorMessageId === null || !input.liveFollowEnabled) {
    return false;
  }

  // Only the first prompt gets anchored end space. Later sends need an explicit
  // jump once their row exists, even if the list is outside its follow threshold.
  let sawEarlierPrompt = false;
  for (const timelineEntry of input.timelineEntries) {
    if (timelineEntry.kind === "message" && timelineEntry.message.role === "user") {
      if (sawEarlierPrompt && timelineEntry.message.id === input.anchorMessageId) return true;
      sawEarlierPrompt = true;
      continue;
    }
    if (
      input.runningTurnId === null ||
      timelineEntry.kind !== "work" ||
      timelineEntry.entry.runId !== input.runningTurnId
    ) {
      continue;
    }

    const entry = timelineEntry.entry;
    if (
      entry.tone === "tool" ||
      entry.itemType !== undefined ||
      entry.requestKind !== undefined ||
      (entry.command?.trim().length ?? 0) > 0
    ) {
      return true;
    }
  }
  return false;
}

export {
  findRecordedWorktreeSetup,
  resolveVisibleWorktreeSetup,
} from "@t3tools/client-runtime/worktree-setup";

export interface HeldWorktreeSetup {
  readonly routeThreadKey: string;
  readonly snapshot: WorktreeSetupSnapshot;
}

/** Sequence is local to one setup attempt and resets after the retention window. */
function isWorktreeSetupSnapshotAtLeastAsNew(
  candidate: WorktreeSetupSnapshot,
  current: WorktreeSetupSnapshot,
): boolean {
  const startedAtDifference = Date.parse(candidate.startedAt) - Date.parse(current.startedAt);
  if (startedAtDifference !== 0) return startedAtDifference > 0;
  return candidate.sequence >= current.sequence;
}

/** Reconcile the stream and its held snapshot in one pass, including route initialization. */
export function reconcileHeldWorktreeSetup(input: {
  readonly routeThreadKey: string;
  readonly threadId: ThreadId;
  readonly latest: WorktreeSetupSnapshot | null;
  readonly held: HeldWorktreeSetup | null;
}): HeldWorktreeSetup | null {
  const latest = input.latest?.threadId === input.threadId ? input.latest : null;
  if (input.held === null || input.held.routeThreadKey !== input.routeThreadKey) {
    return latest === null ? null : { routeThreadKey: input.routeThreadKey, snapshot: latest };
  }
  if (latest === null) return input.held;
  if (
    input.held.snapshot.threadId === latest.threadId &&
    !isWorktreeSetupSnapshotAtLeastAsNew(latest, input.held.snapshot)
  ) {
    return input.held;
  }
  return { routeThreadKey: input.routeThreadKey, snapshot: latest };
}

/** Keep setup visible across local dispatch, durable preparation, and the live stream. */
export function resolveWorktreeSetupProgress(input: {
  threadId: ThreadId;
  localPreparing: boolean;
  /** Every new chat's first run is preparing for a moment, with a worktree or without. */
  runStatus: NonNullable<Thread["latestRun"]>["status"] | undefined;
  hasWorktree: boolean;
  latest: WorktreeSetupSnapshot | null | undefined;
  held: WorktreeSetupSnapshot | null;
}) {
  const latest = input.latest?.threadId === input.threadId ? input.latest : null;
  const held = input.held?.threadId === input.threadId ? input.held : null;
  const snapshot =
    latest && (!held || isWorktreeSetupSnapshotAtLeastAsNew(latest, held)) ? latest : held;
  return {
    snapshot,
    isPreparingWorktree:
      input.localPreparing ||
      (input.hasWorktree && input.runStatus === "preparing") ||
      (snapshot?.phase === "running" && !worktreeSetupAgentStarted(snapshot)),
  };
}

export function resolveDraftHeroState(input: {
  isLocalDraftThread: boolean;
  hasTimelineEntries: boolean;
  isWorking: boolean;
  draftHeroDockRequested: boolean;
  backgroundSubmissionPending: boolean;
  /** A worktree setup card is on the timeline, so the timeline must stay visible. */
  hasWorktreeSetupCard?: boolean;
}): boolean {
  if (input.hasWorktreeSetupCard) {
    return false;
  }
  if (input.backgroundSubmissionPending) {
    return true;
  }
  return (
    input.isLocalDraftThread &&
    !input.hasTimelineEntries &&
    !input.isWorking &&
    !input.draftHeroDockRequested
  );
}

/**
 * Keep painted timelines on screen across thread jumps. Remounting LegendList
 * (or handing it an empty first paint) punches a hole through the chat pane —
 * white in light mode — so cmd+1/2/3 spam flashes even when the destination
 * is already cached.
 *
 * Stored at module scope because ChatView remounts when the thread route
 * changes (same pattern as the thread-error banner session dismissals).
 * Remember more than the last thread so jumping back to cmd+1 does not show
 * cmd+3's messages, and so a cached destination can paint on the first frame.
 */
export type HeldThreadTimeline<T extends readonly unknown[]> = {
  threadKey: string | null;
  entries: T;
  markdownCwd?: string | null;
  workspaceRoot?: string | null;
};

const MAX_REMEMBERED_THREAD_TIMELINES = 16;
const MAX_REMEMBERED_TIMELINE_ENTRIES = 25_000;
const MAX_REMEMBERED_TIMELINE_CHARS = 4_000_000;
const REMEMBERED_TIMELINE_IDLE_TTL_MS = 5 * 60_000;
const MIN_REMEMBERED_THREAD_TIMELINES = 2;

interface RememberedThreadTimelineRecord {
  readonly held: HeldThreadTimeline<readonly unknown[]>;
  readonly charWeight: number;
  readonly rememberedAt: number;
}

const entryCharWeightCache = new WeakMap<object, number>();

function estimateValueChars(value: unknown, depth: number): number {
  if (typeof value === "string") {
    return value.length;
  }
  if (value === null || typeof value !== "object" || depth >= 4) {
    return 0;
  }
  if (depth === 0) {
    const cached = entryCharWeightCache.get(value);
    if (cached !== undefined) {
      return cached;
    }
  }
  let total = 0;
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 256);
    for (let index = 0; index < limit; index += 1) {
      total += estimateValueChars(value[index], depth + 1);
    }
  } else {
    let seen = 0;
    for (const fieldValue of Object.values(value)) {
      total += estimateValueChars(fieldValue, depth + 1);
      seen += 1;
      if (seen >= 32) break;
    }
  }
  if (depth === 0) {
    entryCharWeightCache.set(value, total);
  }
  return total;
}

function estimateTimelineChars(entries: readonly unknown[]): number {
  // Either limit alone forces eviction down to the two protected chats.
  if (entries.length > MAX_REMEMBERED_TIMELINE_ENTRIES) return 0;
  let total = 0;
  for (let index = 0; index < entries.length; index += 1) {
    total += estimateValueChars(entries[index], 0);
    if (total > MAX_REMEMBERED_TIMELINE_CHARS) break;
  }
  return total;
}

let rememberedThreadTimelines = new Map<string, RememberedThreadTimelineRecord>();
let rememberedThreadTimelineOrder: string[] = [];
let lastReadyThreadKey: string | null = null;

function pruneExpiredRememberedTimelines(nowMs: number, keepKey: string | null): void {
  if (rememberedThreadTimelineOrder.length <= 1) {
    return;
  }
  const retainedOrder: string[] = [];
  for (const key of rememberedThreadTimelineOrder) {
    const record = rememberedThreadTimelines.get(key);
    if (record === undefined) {
      continue;
    }
    if (
      key !== keepKey &&
      key !== lastReadyThreadKey &&
      nowMs - record.rememberedAt > REMEMBERED_TIMELINE_IDLE_TTL_MS
    ) {
      rememberedThreadTimelines.delete(key);
      continue;
    }
    retainedOrder.push(key);
  }
  rememberedThreadTimelineOrder = retainedOrder;
}

function rememberThreadTimelineEntries(held: HeldThreadTimeline<readonly unknown[]>): void {
  if (held.threadKey === null) {
    return;
  }
  const nowMs = Date.now();
  const charWeight = estimateTimelineChars(held.entries);
  rememberedThreadTimelines.set(held.threadKey, {
    held,
    charWeight,
    rememberedAt: nowMs,
  });
  rememberedThreadTimelineOrder = [
    ...rememberedThreadTimelineOrder.filter((key) => key !== held.threadKey),
    held.threadKey,
  ];
  pruneExpiredRememberedTimelines(nowMs, held.threadKey);
  let retainedEntries = 0;
  let retainedChars = 0;
  for (const key of rememberedThreadTimelineOrder) {
    const record = rememberedThreadTimelines.get(key);
    if (record !== undefined) {
      retainedEntries += record.held.entries.length;
      retainedChars += record.charWeight;
    }
  }
  // Keep the active and immediately previous timelines for a smooth handoff,
  // even when either alone exceeds the budget.
  while (
    rememberedThreadTimelineOrder.length > MAX_REMEMBERED_THREAD_TIMELINES ||
    ((retainedEntries > MAX_REMEMBERED_TIMELINE_ENTRIES ||
      retainedChars > MAX_REMEMBERED_TIMELINE_CHARS) &&
      rememberedThreadTimelineOrder.length > MIN_REMEMBERED_THREAD_TIMELINES)
  ) {
    const evicted = rememberedThreadTimelineOrder.shift();
    if (evicted !== undefined) {
      const record = rememberedThreadTimelines.get(evicted);
      retainedEntries -= record?.held.entries.length ?? 0;
      retainedChars -= record?.charWeight ?? 0;
      rememberedThreadTimelines.delete(evicted);
    }
  }
  lastReadyThreadKey = held.threadKey;
}

export function rememberReadyThreadTimeline<T extends readonly unknown[]>(
  held: HeldThreadTimeline<T>,
): void {
  if (held.threadKey === null || held.entries.length === 0) {
    return;
  }
  rememberThreadTimelineEntries(held);
}

export function peekRememberedThreadTimeline<T extends readonly unknown[]>(
  threadKey: string | null,
): T | null {
  if (threadKey === null) {
    return null;
  }
  pruneExpiredRememberedTimelines(Date.now(), threadKey);
  return (rememberedThreadTimelines.get(threadKey)?.held.entries as T | undefined) ?? null;
}

export function peekHeldThreadTimeline<
  T extends readonly unknown[],
>(): HeldThreadTimeline<T> | null {
  if (lastReadyThreadKey === null) {
    return null;
  }
  const held = rememberedThreadTimelines.get(lastReadyThreadKey)?.held;
  if (held === undefined || held.entries.length === 0) {
    return null;
  }
  return held as HeldThreadTimeline<T>;
}

export function resetHeldThreadTimeline(): void {
  rememberedThreadTimelines = new Map();
  rememberedThreadTimelineOrder = [];
  lastReadyThreadKey = null;
}

export function threadKeysShareEnvironment(left: string | null, right: string | null): boolean {
  if (left === null || right === null) {
    return false;
  }
  const leftRef = parseScopedThreadKey(left);
  const rightRef = parseScopedThreadKey(right);
  return leftRef !== null && rightRef !== null && leftRef.environmentId === rightRef.environmentId;
}

/** True while we still paint another thread's last snapshot. */
export function isPaintOnlyThreadTimeline(
  displayThreadKey: string | null,
  activeThreadKey: string | null,
): boolean {
  return (
    displayThreadKey !== null && activeThreadKey !== null && displayThreadKey !== activeThreadKey
  );
}

export function resolveThreadSwitchTimeline<T extends readonly unknown[]>(input: {
  loading: boolean;
  activeThreadKey: string | null;
  nextEntries: T;
  rememberedForActive?: T | null;
  lastReady?: HeldThreadTimeline<T> | null;
  /**
   * The view mounted for this chat, so it has no other chat's rows on screen to keep.
   * Mounting them first would only delay the chat's own rows.
   */
  mountedForActive?: boolean;
}): { entries: T; displayThreadKey: string | null } {
  if (input.nextEntries.length > 0) {
    return { entries: input.nextEntries, displayThreadKey: input.activeThreadKey };
  }

  const rememberedForActive =
    input.rememberedForActive ?? peekRememberedThreadTimeline<T>(input.activeThreadKey);
  if (input.loading && rememberedForActive !== null && rememberedForActive.length > 0) {
    return { entries: rememberedForActive, displayThreadKey: input.activeThreadKey };
  }

  const lastReady = input.lastReady ?? peekHeldThreadTimeline<T>();
  if (
    input.loading &&
    input.mountedForActive !== true &&
    lastReady !== null &&
    lastReady.threadKey !== null &&
    lastReady.threadKey !== input.activeThreadKey &&
    lastReady.entries.length > 0 &&
    threadKeysShareEnvironment(lastReady.threadKey, input.activeThreadKey)
  ) {
    return { entries: lastReady.entries, displayThreadKey: lastReady.threadKey };
  }
  return { entries: input.nextEntries, displayThreadKey: input.activeThreadKey };
}

export function resolveDraftPromotionNavigationTarget(input: {
  serverThreadRef: ScopedThreadRef | null;
  serverThread: Pick<Thread, "latestRun" | "latestUserMessageAt"> | null | undefined;
  backgroundSubmissionPending: boolean;
}): ScopedThreadRef | null {
  if (input.backgroundSubmissionPending) {
    return null;
  }
  const latestRun = input.serverThread?.latestRun ?? null;
  const runStarted = latestRun?.startedAt != null;
  const startupStopped =
    latestRun?.status === "failed" ||
    latestRun?.status === "interrupted" ||
    latestRun?.status === "cancelled";
  // Like main, promote once the server owns the send. The shared chat view
  // keeps the optimistic message and setup progress mounted through the route swap.
  const messagePersisted = input.serverThread?.latestUserMessageAt != null;
  return runStarted || startupStopped || messagePersisted ? input.serverThreadRef : null;
}

export function scheduleEnvironmentReconnectWarning(showWarning: () => void): () => void {
  const timeoutId = globalThis.setTimeout(showWarning, ENVIRONMENT_RECONNECT_WARNING_GRACE_MS);
  return () => globalThis.clearTimeout(timeoutId);
}

export function hasEnvironmentReconnectWarningGraceElapsed(
  activeEnvironmentId: EnvironmentId | null,
  elapsedEnvironmentId: EnvironmentId | null,
): boolean {
  return activeEnvironmentId !== null && activeEnvironmentId === elapsedEnvironmentId;
}

export function startNewThreadForProject(
  projectRef: ScopedProjectRef | null,
  handleNewThread: (projectRef: ScopedProjectRef) => Promise<unknown>,
): boolean {
  if (projectRef === null) return false;
  void handleNewThread(projectRef);

  return true;
}

export function resolveThreadMetadataUpdateForNextTurn(input: {
  currentModelSelection: ModelSelection;
  nextModelSelection?: ModelSelection;
  currentBranch: string | null;
  nextBranch?: string;
}): {
  modelSelection?: ModelSelection;
  branch?: string;
  worktreePath?: null;
} | null {
  const nextModelSelection = input.nextModelSelection;
  const modelSelectionChanged =
    nextModelSelection !== undefined &&
    (nextModelSelection.model !== input.currentModelSelection.model ||
      nextModelSelection.instanceId !== input.currentModelSelection.instanceId ||
      JSON.stringify(nextModelSelection.options ?? null) !==
        JSON.stringify(input.currentModelSelection.options ?? null));
  const branchChanged = input.nextBranch !== undefined && input.nextBranch !== input.currentBranch;
  if (!modelSelectionChanged && !branchChanged) {
    return null;
  }
  return {
    ...(modelSelectionChanged ? { modelSelection: nextModelSelection } : {}),
    ...(branchChanged ? { branch: input.nextBranch, worktreePath: null } : {}),
  };
}

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  fallbackModelSelection: ModelSelection,
): Thread {
  const timestamp = DateTime.makeUnsafe(draftThread.createdAt);
  return presentThreadShell(draftThread.environmentId, {
    id: threadId,
    projectId: draftThread.projectId,
    // Shown in the top bar of an unsent draft only. Sent chats keep the server's
    // "New thread" placeholder, which title generation looks for.
    title: "New chat",
    providerInstanceId: fallbackModelSelection.instanceId,
    modelSelection: fallbackModelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    branch: draftThread.branch,
    worktreePath: draftThread.worktreePath,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });
}

export function shouldWriteThreadErrorToCurrentServerThread(input: {
  serverThread:
    | {
        environmentId: EnvironmentId;
        id: ThreadId;
      }
    | null
    | undefined;
  routeThreadRef: ScopedThreadRef;
  targetThreadId: ThreadId;
}): boolean {
  return Boolean(
    input.serverThread &&
    input.targetThreadId === input.routeThreadRef.threadId &&
    input.serverThread.environmentId === input.routeThreadRef.environmentId &&
    input.serverThread.id === input.targetThreadId,
  );
}

/** Use the same enabled instance for the composer, provider status, and chat actions. */
/**
 * The provider instances the composer tries, in order. The chat's chosen model comes before
 * a session still open on another provider: where a chat can switch providers by handoff,
 * picking another model takes effect on the next send while the old session idles. A session
 * on another account of the chosen provider (account balancing) still names the account it
 * runs on.
 */
export function composerProviderCandidates(input: {
  readonly picked: ProviderInstanceId | null | undefined;
  readonly runtime: ProviderInstanceId | null | undefined;
  readonly chosen: ProviderInstanceId | null | undefined;
  readonly projectDefault: ProviderInstanceId | null | undefined;
  readonly switchesByHandoff: boolean;
  readonly driverOf: (instanceId: ProviderInstanceId) => ProviderDriverKind | undefined;
}): ReadonlyArray<ProviderInstanceId | null | undefined> {
  const runtimeElsewhere =
    input.switchesByHandoff &&
    input.runtime != null &&
    input.chosen != null &&
    input.driverOf(input.runtime) !== input.driverOf(input.chosen);
  return runtimeElsewhere
    ? [input.picked, input.chosen, input.runtime, input.projectDefault]
    : [input.picked, input.runtime, input.chosen, input.projectDefault];
}

export function resolveComposerProviderSelection(input: {
  entries: ReadonlyArray<ProviderInstanceEntry>;
  candidateInstanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>;
  savedInstanceId?: ProviderInstanceId | null | undefined;
  lockedProvider: ProviderDriverKind | null;
  lockedInstanceId: ProviderInstanceId | null | undefined;
}) {
  const requestedInstanceId = input.candidateInstanceIds.find(
    (candidate) => candidate != null && candidate !== NO_PROVIDER_MODEL_SELECTION.instanceId,
  );
  const requestedEntry = input.entries.find((entry) => entry.instanceId === requestedInstanceId);
  const requestedDriverKind =
    input.lockedProvider ??
    requestedEntry?.driverKind ??
    input.entries[0]?.driverKind ??
    ProviderDriverKind.make("unconfigured");
  const lockedContinuationGroupKey = input.lockedProvider
    ? (input.entries.find((entry) => entry.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey ?? null)
    : null;
  // Missing metadata must not move Antigravity history into another Google profile.
  const requiresExactInstance =
    input.lockedProvider === "antigravity" &&
    input.lockedInstanceId != null &&
    lockedContinuationGroupKey === null;
  // Send uses the saved chat's account until a new pick reaches the server. A draft can
  // fall back on its own, but showing a fallback in that chat promises a send that fails.
  const pinned =
    requestedInstanceId &&
    !input.lockedProvider &&
    requestedInstanceId === input.savedInstanceId &&
    !(requestedEntry?.enabled && requestedEntry.isAvailable);
  const compatibleEntries = input.entries.filter(
    (entry) =>
      (!pinned || entry.instanceId === requestedInstanceId) &&
      (!input.lockedProvider || entry.driverKind === input.lockedProvider) &&
      (!lockedContinuationGroupKey || entry.continuationGroupKey === lockedContinuationGroupKey) &&
      (!requiresExactInstance || entry.instanceId === input.lockedInstanceId),
  );
  const selectedProviderEntry =
    input.candidateInstanceIds
      .map((candidate) =>
        compatibleEntries.find(
          (entry) => entry.instanceId === candidate && entry.enabled && entry.isAvailable,
        ),
      )
      .find((entry) => entry !== undefined) ??
    // With nothing picked yet, a ready agent comes before the first one in the list: at
    // startup that one may still wait for its check, and a quick first message would fail.
    (input.lockedProvider || requestedEntry
      ? resolveSelectableProviderInstanceEntry(
          compatibleEntries.filter((entry) => entry.driverKind === requestedDriverKind),
          undefined,
        )
      : undefined) ??
    resolveSelectableProviderInstanceEntry(compatibleEntries, undefined);
  const unavailableProviderInstanceId = selectedProviderEntry
    ? undefined
    : input.lockedProvider
      ? (input.lockedInstanceId ?? requestedInstanceId)
      : requestedInstanceId;
  return {
    selectedProviderEntry,
    requestedInstanceId,
    requestedDriverKind,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
    // Let the user pick a replacement when this chat can switch.
    canReplaceMissingRoute:
      !!pinned &&
      !selectedProviderEntry &&
      !input.lockedProvider &&
      input.entries.some((entry) => entry.enabled && entry.isAvailable && entry.models.length > 0),
  };
}

/** Keep restored drafts and every plan control on the selected instance's supported mode. */
export function resolveComposerInteractionMode(input: {
  planModeEnabled: boolean;
  provider: Pick<ServerProvider, "showInteractionModeToggle"> | null | undefined;
  interactionMode: ProviderInteractionMode;
}): { enabled: boolean; interactionMode: ProviderInteractionMode } {
  const enabled =
    input.planModeEnabled &&
    input.provider != null &&
    input.provider.showInteractionModeToggle !== false;
  return {
    enabled,
    interactionMode: enabled ? input.interactionMode : "default",
  };
}

export function getAntigravitySendBlockReason(
  provider:
    | (Pick<ServerProvider, "driver" | "installed" | "auth" | "models" | "status"> &
        Partial<Pick<ServerProvider, "instanceId" | "availability">>)
    | null
    | undefined,
  model: string,
): string | null {
  if (provider?.driver !== "antigravity") return null;
  if (!provider.installed) {
    return "Install Antigravity in provider settings before sending.";
  }
  if (provider.auth.status === "unauthenticated") {
    return "Sign in to Antigravity in provider settings before sending.";
  }
  const slug = model.trim();
  if (slug.length === 0) return "Choose an Antigravity model before sending.";
  // A restart clears the account status and catalog. Session startup checks
  // saved credentials and validates the model before sending the prompt.
  if (provider.auth.status === "unknown") return null;
  if (provider.models.length === 0) {
    return "Refresh Antigravity models in provider settings before sending.";
  }
  // A saved model that left the catalog is kept in the picker as unavailable
  // so the user sees what the thread used. The server rejects it at turn
  // start, so block here unless the provider is in an error state, where a
  // retry with the same model is the right move.
  if (
    provider.status === "ready" &&
    slug !== ANTIGRAVITY_DEFAULT_MODEL &&
    !provider.models.some((entry) => entry.slug === slug || entry.aliases?.includes(slug))
  ) {
    return "That Antigravity model is no longer available. Choose another model.";
  }
  return null;
}

export function reconcileMountedTerminalThreadIds(input: {
  currentThreadIds: ReadonlyArray<string>;
  openThreadIds: ReadonlyArray<string>;
  activeThreadId: string | null;
  activeThreadTerminalOpen: boolean;
  maxHiddenThreadCount?: number;
}): string[] {
  const openThreadIdSet = new Set(input.openThreadIds);
  const hiddenThreadIds = input.currentThreadIds.filter(
    (threadId) => threadId !== input.activeThreadId && openThreadIdSet.has(threadId),
  );
  const maxHiddenThreadCount = Math.max(
    0,
    input.maxHiddenThreadCount ?? MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  );
  const nextThreadIds =
    hiddenThreadIds.length > maxHiddenThreadCount
      ? hiddenThreadIds.slice(-maxHiddenThreadCount)
      : hiddenThreadIds;

  if (
    input.activeThreadId &&
    input.activeThreadTerminalOpen &&
    !nextThreadIds.includes(input.activeThreadId)
  ) {
    nextThreadIds.push(input.activeThreadId);
  }

  return nextThreadIds;
}

export function revokeBlobPreviewUrl(previewUrl: string | undefined): void {
  if (!previewUrl || typeof URL === "undefined" || !previewUrl.startsWith("blob:")) {
    return;
  }
  URL.revokeObjectURL(previewUrl);
}

/** Signs an attachment URL without reading its bytes, so video playback can request byte ranges. */
export async function resolveFileAttachmentUrl(input: {
  attachment: ChatFileAttachment;
  environmentId: EnvironmentId;
  httpBaseUrl: string;
  createAssetUrl: (input: {
    environmentId: EnvironmentId;
    input: AssetCreateUrlInput;
  }) => Promise<AtomCommandResult<AssetCreateUrlResult, unknown>>;
}): Promise<string> {
  const { attachment } = input;
  const result = await input.createAssetUrl({
    environmentId: input.environmentId,
    input: {
      resource: {
        _tag: "attachment",
        attachmentId: attachment.id,
        fileName: attachment.name,
        mimeType: videoMimeType(attachment) ?? attachment.mimeType,
      },
    },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
  if (url === null) throw new Error("The computer returned an invalid attachment URL.");
  return url;
}

/** How long an attachment may send nothing. A big one on a slow line may take far longer in all. */
const ATTACHMENT_QUIET_MS = 30_000;

async function fetchWhileItComes(url: string, lost: Error): Promise<Blob> {
  const quiet = new AbortController();
  const giveUp = () => quiet.abort(lost);
  let timer = setTimeout(giveUp, ATTACHMENT_QUIET_MS);
  const waitOn = () => {
    clearTimeout(timer);
    timer = setTimeout(giveUp, ATTACHMENT_QUIET_MS);
  };
  try {
    const response = await environmentFetch(url, { signal: quiet.signal });
    if (!response.ok) throw lost;
    waitOn();
    const body = response.body?.pipeThrough(
      new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
        transform(chunk, controller) {
          waitOn();
          controller.enqueue(chunk);
        },
      }),
    );
    return await new Response(body).blob();
  } finally {
    clearTimeout(timer);
  }
}

export async function prepareRevertedMessageAttachments(input: {
  message: Pick<ChatMessage, "attachments">;
  environmentId: EnvironmentId;
  httpBaseUrl: string;
  createAssetUrl: Parameters<typeof resolveFileAttachmentUrl>[0]["createAssetUrl"];
}): Promise<File[]> {
  return Promise.all(
    (input.message.attachments ?? []).map(async (attachment) => {
      if (attachment.type !== "image" && attachment.type !== "file") {
        throw new Error("This message has an attachment that cannot be restored.");
      }
      const result = await input.createAssetUrl({
        environmentId: input.environmentId,
        input: {
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
          },
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
      if (url === null) throw new Error("The computer returned an invalid attachment URL.");
      const lost = new Error(`Could not restore attachment: ${attachment.name}`);
      const blob = await fetchWhileItComes(url, lost);
      return new File([blob], attachment.name, { type: attachment.mimeType });
    }),
  );
}

export function revokeUserMessagePreviewUrls(message: ChatMessage): void {
  if (message.role !== "user" || !message.attachments) {
    return;
  }
  for (const attachment of message.attachments) {
    if (!isImageAttachment(attachment)) {
      continue;
    }
    revokeBlobPreviewUrl(attachment.previewUrl);
  }
}

export function timelineHasEphemeralPreviewUrls(
  entries: ReadonlyArray<Pick<TimelineEntry, "kind"> & { message?: ChatMessage }>,
): boolean {
  return entries.some(
    (entry) =>
      entry.kind === "message" &&
      entry.message !== undefined &&
      collectUserMessageBlobPreviewUrls(entry.message).length > 0,
  );
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (!isImageAttachment(attachment)) continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

/** One entry per picture, in their order; undefined for one without a preview made here. */
export function previewUrlsToHandOff(message: ChatMessage): Array<string | undefined> {
  return (message.attachments ?? []).flatMap((attachment) => {
    if (attachment.type !== "image" || !isImageAttachment(attachment)) return [];
    // One restored with the draft shows its stored data.
    return [attachment.previewUrl?.startsWith("blob:") ? attachment.previewUrl : undefined];
  });
}

/** Which local picture stands in for each picture of a sent message until the server's one loads. */
export function handedOffPreviewUrlById(
  attachments: ReadonlyArray<{ readonly id: string; readonly type: string }>,
  previewUrls: ReadonlyArray<string | undefined>,
): Map<string, string> {
  const urls = new Map<string, string>();
  let index = 0;
  for (const { id, type } of attachments) {
    if (type !== "image") continue;
    const url = previewUrls[index++];
    if (url !== undefined) urls.set(id, url);
  }
  return urls;
}

export interface PullRequestDialogState {
  initialReference: string | null;
  key: number;
}

export { readFileAsDataUrl } from "../lib/imageCompression";

/** A repeated create returns the saved task, which may already have run or been edited. */
export function scheduledMessageConfirmation(
  task: Pick<ScheduledTask, "schedule" | "enabled" | "nextRunAt">,
  requestedTime: string,
  computer: string,
  timestampFormat: TimestampFormat,
) {
  if (task.schedule.type !== "once" || !task.enabled || !task.nextRunAt) {
    return {
      type: "warning" as const,
      title: "Schedule already exists",
      description: `Check the task on ${computer} before scheduling again.`,
    };
  }
  const description = `${computer} · ${snoozeWakeDescription(task.nextRunAt, new Date(), timestampFormat)}`;
  return Date.parse(task.nextRunAt) === Date.parse(requestedTime)
    ? { type: "success" as const, title: "Message scheduled", description }
    : {
        type: "warning" as const,
        title: "Message already scheduled for a different time",
        description: `${description}. Open the task to change the time.`,
      };
}

export function resolveSendEnvMode(input: {
  requestedEnvMode: DraftThreadEnvMode;
  isGitRepo: boolean;
}): DraftThreadEnvMode {
  return input.isGitRepo ? input.requestedEnvMode : "local";
}

export function resolveBackgroundDraftWorkspaceOptions(input: {
  envMode: DraftThreadEnvMode;
  branch: string | null;
  startFromOrigin: boolean;
}): {
  envMode: DraftThreadEnvMode;
  branch: string | null;
  worktreePath: null;
  startFromOrigin: boolean;
} {
  return {
    envMode: input.envMode,
    branch: input.branch,
    worktreePath: null,
    startFromOrigin: input.envMode === "worktree" && input.startFromOrigin,
  };
}

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

/** Restore the sent snapshot only into its empty original draft, preserving anything typed meanwhile. */
export function restoreFailedComposerSendDraft(
  target: ComposerThreadTarget,
  snapshot: Pick<
    ComposerThreadDraftState,
    | "prompt"
    | "images"
    | "files"
    | "terminalContexts"
    | "previewAnnotations"
    | "reviewComments"
    | "threadContexts"
  >,
): ComposerThreadDraftState | null {
  const store = useComposerDraftStore.getState();
  if (composerDraftHasUserContent(store.getComposerDraft(target))) return null;
  store.setPrompt(target, snapshot.prompt);
  store.addImages(target, snapshot.images.map(cloneComposerImageForRetry));
  store.addFiles(target, snapshot.files);
  store.setTerminalContexts(target, snapshot.terminalContexts);
  store.setPreviewAnnotations(target, snapshot.previewAnnotations);
  store.setReviewComments(target, snapshot.reviewComments);
  store.setThreadContexts(target, snapshot.threadContexts);
  return store.getComposerDraft(target) ?? null;
}

export function deriveComposerSendState(options: {
  prompt: string;
  imageCount: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  /**
   * Optional element-pick attachment count. Element contexts contribute to
   * "sendable content" exactly like images and (text-bearing) terminal
   * contexts do: a prompt of just element chips is still a valid send.
   */
  elementContextCount?: number;
}): {
  trimmedPrompt: string;
  sendableTerminalContexts: TerminalContextDraft[];
  expiredTerminalContextCount: number;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineContextReferences(options.prompt).trim();
  const sendableTerminalContexts = filterTerminalContextsWithText(options.terminalContexts);
  const expiredTerminalContextCount =
    options.terminalContexts.length - sendableTerminalContexts.length;
  const elementContextCount = options.elementContextCount ?? 0;
  return {
    trimmedPrompt,
    sendableTerminalContexts,
    expiredTerminalContextCount,
    hasSendableContent:
      trimmedPrompt.length > 0 ||
      options.imageCount > 0 ||
      sendableTerminalContexts.length > 0 ||
      elementContextCount > 0,
  };
}

export function buildExpiredTerminalContextToastCopy(
  expiredTerminalContextCount: number,
  variant: "omitted" | "empty",
): { title: string; description: string } {
  const count = Math.max(1, Math.floor(expiredTerminalContextCount));
  const noun = count === 1 ? "Expired terminal context" : "Expired terminal contexts";
  if (variant === "empty") {
    return {
      title: `${noun} won't be sent`,
      description: "Remove it or re-add it to include terminal output.",
    };
  }
  return {
    title: `${noun} omitted from message`,
    description: "Re-add it if you want that terminal output included.",
  };
}

export function branchMismatchKey(
  threadId: string | null,
  mismatch: { threadBranch: string; currentBranch: string } | null,
): string | null {
  if (!threadId || !mismatch) {
    return null;
  }
  return `${threadId}:${mismatch.threadBranch}:${mismatch.currentBranch}`;
}

// The mismatch banner only matters when the user is about to send: passive
// reading of an old thread carries no risk (the branch picker tint already
// covers ambient awareness). Draft content is the intent signal — composer
// focus is useless here because ChatView autofocuses the composer on every
// thread open. `wasShownForCurrentMismatch` keeps the banner mounted once
// revealed so it doesn't flicker away when the draft is cleared.
export function shouldShowBranchMismatchBanner(input: {
  hasMismatch: boolean;
  isDismissed: boolean;
  composerHasContent: boolean;
  wasShownForCurrentMismatch: boolean;
}): boolean {
  if (!input.hasMismatch || input.isDismissed) {
    return false;
  }
  return input.composerHasContent || input.wasShownForCurrentMismatch;
}

// Session-scoped (module-level so it survives ChatView remounts, e.g. route
// changes). Durable cross-device dismissal is planned as a server-side ack.
const sessionDismissedBranchMismatchKeys = new Set<string>();

export function dismissBranchMismatchForSession(key: string): void {
  sessionDismissedBranchMismatchKeys.add(key);
}

export function isBranchMismatchDismissedForSession(key: string | null): boolean {
  return key !== null && sessionDismissedBranchMismatchKeys.has(key);
}

// Git status for a checkout arrives after the composer paints, and the branch
// strip mounts on the assumption that a project is a Git repo. Without a
// memory, a non-Git project would mount the strip and drop it on every visit.
// Keyed by environment and checkout for the session; never persisted.
const sessionCheckoutIsRepo = new Map<string, boolean>();

function checkoutIsRepoKey(environmentId: EnvironmentId, cwd: string): string {
  return JSON.stringify([environmentId, cwd]);
}

export function rememberCheckoutIsRepo(
  environmentId: EnvironmentId,
  cwd: string,
  isRepo: boolean,
): void {
  sessionCheckoutIsRepo.set(checkoutIsRepoKey(environmentId, cwd), isRepo);
}

export function recallCheckoutIsRepo(
  environmentId: EnvironmentId,
  cwd: string | null,
): boolean | undefined {
  return cwd === null
    ? undefined
    : sessionCheckoutIsRepo.get(checkoutIsRepoKey(environmentId, cwd));
}

export function threadHasStarted(thread: Thread | null | undefined): boolean {
  return Boolean(thread && (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime));
}

/**
 * Whether a thread ran at least one turn, judged from its shell alone.
 *
 * `threadHasStarted` needs the detail: a thread whose latest turn was cleared
 * still has messages, and the loading shell carries none. The shell records
 * when the last user message landed, which every started thread has.
 */
export function threadShellHasStarted(
  shell:
    | Pick<EnvironmentThreadShell, "latestRun" | "latestUserMessageAt" | "runtime">
    | null
    | undefined,
): boolean {
  return Boolean(
    shell &&
    (shell.latestRun !== null || shell.latestUserMessageAt !== null || shell.runtime !== null),
  );
}

// Imported history has no session until its first prompt. Resolve its instance
// through the environment's provider catalog before locking to a driver.
export function deriveLockedProvider(input: {
  thread: Thread | null | undefined;
  selectedProvider: string | null;
  threadProvider: string | null;
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
}): ProviderDriverKind | null {
  if (!threadHasStarted(input.thread)) {
    return null;
  }
  const sessionProvider = input.thread?.runtime?.providerName ?? null;
  if (sessionProvider && isProviderDriverKind(sessionProvider)) {
    return sessionProvider;
  }
  // Preserve the existing lock while an instance is missing from the catalog;
  // a started thread must not silently fall back to a different driver.
  const threadProvider =
    input.providers.find((provider) => provider.instanceId === input.threadProvider)?.driver ??
    input.threadProvider;
  const selectedProvider =
    input.providers.find((provider) => provider.instanceId === input.selectedProvider)?.driver ??
    input.selectedProvider;
  const narrowedThreadProvider =
    threadProvider && isProviderDriverKind(threadProvider) ? threadProvider : null;
  const narrowedSelectedProvider =
    selectedProvider && isProviderDriverKind(selectedProvider) ? selectedProvider : null;
  return narrowedThreadProvider ?? narrowedSelectedProvider ?? null;
}

export function getStartedThreadModelChangeBlockReason(input: {
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "requiresNewThreadForModelChange">>;
  hasStartedSession: boolean;
  supportsProviderSwitchingViaHandoff?: boolean;
  currentModelSelection: ModelSelection;
  currentProviderInstanceId?: ModelSelection["instanceId"] | null | undefined;
  nextModelSelection: ModelSelection;
}): { title: string; description: string } | null {
  if (!input.hasStartedSession) {
    return null;
  }
  const currentModelSelection = {
    ...input.currentModelSelection,
    instanceId: input.currentProviderInstanceId ?? input.currentModelSelection.instanceId,
  };
  if (
    currentModelSelection.instanceId === input.nextModelSelection.instanceId &&
    currentModelSelection.model === input.nextModelSelection.model
  ) {
    return null;
  }
  if (currentModelSelection.instanceId !== input.nextModelSelection.instanceId) {
    if (input.supportsProviderSwitchingViaHandoff === true) {
      return null;
    }
    return {
      title: "Start a new chat to switch providers",
      description: "This chat does not support switching providers after it has started.",
    };
  }
  const currentProvider = input.providers.find(
    (snapshot) => snapshot.instanceId === currentModelSelection.instanceId,
  );
  const nextProvider = input.providers.find(
    (snapshot) => snapshot.instanceId === input.nextModelSelection.instanceId,
  );
  if (
    currentProvider?.requiresNewThreadForModelChange !== true &&
    nextProvider?.requiresNewThreadForModelChange !== true
  ) {
    return null;
  }
  return {
    title: "Start a new chat to change models",
    description: "This provider does not allow switching models after a conversation has started.",
  };
}

export async function waitForStartedServerThread(
  threadRef: ScopedThreadRef,
  timeoutMs = 1_000,
): Promise<boolean> {
  const threadAtom = environmentThreadShells.threadShellAtom(threadRef);
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: threadAtom,
    predicate: threadHasStarted,
    timeoutMs,
  });
}

/** By chat, the message whose rewind this window has not heard the end of. */
const unheardRewinds = new Map<string, { messageId: MessageId; forget: () => void }>();
export const isRewindUnheard = (threadRef: ScopedThreadRef): boolean =>
  unheardRewinds.has(scopedThreadKey(threadRef));

/**
 * Runs `revert` (the rollback command `requestId`) and resolves once the
 * message's run is rolled back. Rejects with the server's reason as soon as
 * the thread records that this rollback failed. When nobody knows yet, it
 * rejects as well and calls `onLate` should the message go after all: by then
 * nothing else holds its words.
 */
export async function waitForRevertedMessage(
  threadRef: ScopedThreadRef,
  rewind: RewindBackup,
  revert: () => Promise<AtomCommandResult<unknown, unknown>>,
  onLate: () => void,
  timeoutMs = 120_000,
): Promise<void> {
  const threadAtom = environmentThreadDetails.stateAtom(threadRef);
  const readProjection = () => Option.getOrNull(appAtomRegistry.get(threadAtom).data);
  const { requestId, message, afterOrdinal: turnCount } = rewind;
  const messageId = message.id;
  if (!readProjection()?.messages.some((candidate) => candidate.id === messageId)) {
    throw new Error("The message to rewind is no longer available.");
  }
  const threadKey = scopedThreadKey(threadRef);
  const earlier = unheardRewinds.get(threadKey);
  earlier?.forget();
  return new Promise<void>((resolve, reject) => {
    // An earlier try for this message can still go through while this one is refused.
    let unheard = earlier?.messageId === messageId;
    let settled = false;
    let accepted = false;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const forget = () => {
      unsubscribe();
      if (unheardRewinds.get(threadKey)?.forget === forget) unheardRewinds.delete(threadKey);
    };
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      if (error !== undefined && unheard) {
        accepted = true;
        unheardRewinds.set(threadKey, { messageId, forget });
      } else unsubscribe();
      if (error !== undefined) reject(error);
      else resolve();
    };
    const inspect = () => {
      // The retried receipt can arrive after a snapshot already returned the prompt,
      // or after another try took over the watch.
      if (settled && unheardRewinds.get(threadKey)?.forget !== forget) return;
      const thread = readProjection();
      if (!thread) return;
      const failure = thread.thread.rollbackFailure;
      if (failure?.requestId === requestId) {
        unheard = false;
        if (settled) forget();
        else finish(new Error(failure.message));
        return;
      }
      // A reconnect can replace the event stream with a snapshot that omits undone runs.
      const own = thread.runs.find((run) => run.id === message.runId);
      if (
        own
          ? accepted && own.ordinal > turnCount && own.status === "rolled_back"
          : rewindEnd(thread, rewind) === "gone"
      ) {
        if (settled) {
          forget();
          onLate();
        } else finish();
      }
    };
    unsubscribe = appAtomRegistry.subscribe(threadAtom, inspect);
    timeout = globalThis.setTimeout(() => {
      unheard = true;
      finish(new Error("Timed out waiting for the chat to rewind."));
    }, timeoutMs);
    Promise.resolve()
      .then(revert)
      .then((result) => {
        const unanswered = isUnanswered(result);
        if (result._tag === "Success" || unanswered) {
          // Only the answer can have been lost, so the chat tells whether the message is gone.
          accepted = true;
          unheard ||= unanswered;
          inspect();
        }
        if (result._tag === "Failure")
          finish(
            isAtomCommandInterrupted(result)
              ? new Error("The connection dropped. Try again.")
              : squashAtomCommandFailure(result),
          );
      }, finish);
  });
}

export interface LocalDispatchSnapshot {
  messageId?: MessageId;
  /** The server took the message; only the chat has yet to show it. */
  accepted?: true;
  startedAt: string;
  preparingWorktree: boolean;
  submissionIntent: ComposerSubmissionIntent;
  latestUserMessageId: ChatMessage["id"] | null;
  latestRunId: RunId | null;
  latestRunRequestedAt: string | null;
  latestRunStartedAt: string | null;
  latestRunCompletedAt: string | null;
  runtimeStatus: NonNullable<Thread["runtime"]>["status"] | null;
  runtimeUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: {
    messageId?: MessageId;
    preparingWorktree?: boolean;
    latestUserMessageId?: ChatMessage["id"] | null;
    submissionIntent?: ComposerSubmissionIntent;
  },
): LocalDispatchSnapshot {
  const latestRun = activeThread?.latestRun ?? null;
  const runtime = activeThread?.runtime ?? null;
  return {
    startedAt: new Date().toISOString(),
    ...(options?.messageId === undefined ? {} : { messageId: options.messageId }),
    preparingWorktree: Boolean(options?.preparingWorktree),
    submissionIntent: options?.submissionIntent ?? "foreground",
    latestUserMessageId: options?.latestUserMessageId ?? null,
    latestRunId: latestRun?.runId ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    runtimeStatus: runtime?.status ?? null,
    runtimeUpdatedAt: runtime?.updatedAt ?? null,
  };
}

/**
 * How long a message the server took may hold the composer until the chat shows it. The two
 * arrive apart: letting go at the first one made the chat look idle for a moment after every send.
 */
export const ACCEPTED_SEND_SHOWN_WITHIN_MS = 2_000;

/**
 * The timeline renders committed user rows from `visibleTurnItems`, but
 * `message.updated` can land in `projection.messages` one event earlier than
 * the matching `turn-item.updated`. Basing optimistic eviction on visible user
 * turn items avoids dropping steer rows in that gap.
 */
export function deriveCommittedServerUserMessageIds(
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): ReadonlySet<ChatMessage["id"]> {
  return new Set(
    visibleTurnItems.flatMap((row) =>
      row.item.type === "user_message" ? [row.item.messageId] : [],
    ),
  );
}

type VisibleTurnItems = ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
type VisibleUserItem = Extract<OrchestrationV2ProjectedTurnItem["item"], { type: "user_message" }>;

interface VisibleUserItemsProjection {
  readonly visibleTurnItems: VisibleTurnItems;
  readonly items: ReadonlyArray<VisibleUserItem>;
  readonly messageCount: number;
}

/** Assistant chunks leave user counts and pending attachment handoffs alone. */
export function projectVisibleUserItems(
  { visibleTurnItems }: { readonly visibleTurnItems: VisibleTurnItems },
  previous: VisibleUserItemsProjection | null,
): VisibleUserItemsProjection {
  if (previous !== null) {
    const index = visibleTurnItemChangeIndex(previous.visibleTurnItems, visibleTurnItems);
    if (
      index !== null &&
      previous.visibleTurnItems[index]?.item.type !== "user_message" &&
      visibleTurnItems[index]?.item.type !== "user_message"
    ) {
      return { ...previous, visibleTurnItems };
    }
  }
  const items = visibleTurnItems.flatMap(({ item }) =>
    item.type === "user_message" ? [item] : [],
  );
  return {
    visibleTurnItems,
    items,
    messageCount: new Set(items.map((item) => item.messageId)).size,
  };
}

/**
 * The server checks the full history, but the first page of an
 * agent-started thread or a long turn can hold no user message.
 */
export function hasCompactableConversation(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly hasMoreHistory: boolean;
  readonly latestUserMessageAt: string | null;
}): boolean {
  return (
    input.visibleTurnItems.some(
      ({ item }) =>
        item.type === "user_message" &&
        (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0),
    ) ||
    (input.hasMoreHistory && input.latestUserMessageAt !== null)
  );
}

export { APP_MONITOR_TASK_PREFIX };

/** Outside the loaded page a child is known by its node ID. The shell still
 * has its turn item ID, sibling counts and any held message. */
export function mergeBackgroundTasks(
  pending: readonly OrchestrationV2PendingBackgroundTask[],
  shell: readonly OrchestrationV2PendingBackgroundTask[] = [],
) {
  const children = new Map<ThreadId, OrchestrationV2PendingBackgroundTask>();
  for (const task of shell) {
    if (task.kind === "subagent" && task.childThreadId) children.set(task.childThreadId, task);
  }
  const tasks = new Map<string, OrchestrationV2PendingBackgroundTask>();
  for (const task of pending) {
    const child =
      task.kind === "subagent" && task.childThreadId ? children.get(task.childThreadId) : undefined;
    const current = child ?? task;
    tasks.set(current.taskId, current);
  }
  for (const task of shell) tasks.set(task.taskId, task);
  return tasks;
}

/** A lone subagent's name is already a link. Keep the words before and after it. */
export function backgroundWorkTitle({ title, items }: PendingBackgroundWorkPresentation) {
  const [only] = items;
  if (items.length !== 1 || only?.childThreadId === undefined || only.held !== undefined)
    return { title, titleTail: null };
  // A paused task starts with its name. The plan that follows can have the same name.
  const prefix = `${only.label} · `;
  if (only.usageLimitPause && title.startsWith(prefix))
    return { title: title.slice(prefix.length), titleTail: null };
  const linkedName = ` ${only.label}`;
  const at = title.lastIndexOf(linkedName);
  if (at === -1) return { title, titleTail: null };
  return { title: title.slice(0, at), titleTail: title.slice(at + linkedName.length) || null };
}

/** The title already names the most recently active monitor. Its Stop goes first,
 * with its full name still available for confirmation. */
export function backgroundWorkDetails<T extends { taskId: string; label: string }>(
  items: ReadonlyArray<T>,
  titleTaskId: string | null,
  canStopMonitors: boolean,
) {
  const details: Array<{ item: T; label: string | null }> = [];
  for (const item of items) {
    if (item.taskId !== titleTaskId) details.push({ item, label: item.label });
    else if (canStopMonitors && item.taskId.startsWith(APP_MONITOR_TASK_PREFIX)) {
      details.unshift({ item, label: null });
    }
  }
  return details;
}

export interface BackgroundWorkBannerStopItem {
  readonly held?: unknown;
  readonly taskId: string;
  readonly childThreadId?: string | undefined;
}

/**
 * Some agents keep their turn open while they only wait for their own commands or subagents.
 * The chat then reads "Waiting", so the composer offers Send, and Stop moves to the
 * background-work line, as in a chat whose turn has ended.
 */
export function backgroundLineStopsTurn(input: {
  readonly waitingOnBackgroundWork: boolean;
  readonly tasks: ReadonlyArray<{ readonly taskId: string; readonly held?: unknown }>;
}): boolean {
  return input.waitingOnBackgroundWork && input.tasks.some((task) => task.held === undefined);
}

/**
 * Stop controls on the background-work line. The banner Stop stays hidden
 * during a turn so it cannot interrupt the agent. A lone app monitor keeps
 * its square on the title row instead, because a single named item omits
 * the description that would otherwise hold that button.
 */
export function resolveBackgroundWorkBannerStops(input: {
  readonly items: ReadonlyArray<BackgroundWorkBannerStopItem>;
  readonly isWorking: boolean;
}): {
  readonly titleRowMonitorId: string | null;
  readonly showBannerStop: boolean;
} {
  const [only] = input.items;
  const soleMonitorId =
    input.items.length === 1 &&
    only !== undefined &&
    only.childThreadId === undefined &&
    only.taskId.startsWith(APP_MONITOR_TASK_PREFIX)
      ? only.taskId.slice(APP_MONITOR_TASK_PREFIX.length)
      : null;
  return {
    titleRowMonitorId: input.isWorking ? soleMonitorId : null,
    showBannerStop: !input.isWorking && input.items.some((item) => item.held === undefined),
  };
}

/**
 * Optimistic rows retire when the visible timeline can replace them.
 * `messages` can echo before that turn item; counting them drops a steer in
 * the gap. Queued, cancelled, and rolled-back runs never grow the item, so
 * their initiating input retires through `run.userMessageId`.
 *
 * A long turn can push its own user message out of the loaded window before the
 * row retires (hundreds of items in a burst). A run with loaded items, or one older
 * than every loaded run, holds its message in history above the window: the
 * local copy must not stay pinned below the reply.
 */
export function deriveServerAcknowledgedUserMessageIds(input: {
  readonly visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "status" | "userMessageId"> &
      Partial<Pick<OrchestrationV2Run, "id" | "ordinal">>
  >;
  readonly messages: ReadonlyArray<{ readonly id: MessageId; readonly role: string }>;
}): ReadonlySet<MessageId> {
  const ids = new Set(deriveCommittedServerUserMessageIds(input.visibleTurnItems));
  const loadedRunIds = new Set(
    input.visibleTurnItems.flatMap((entry) =>
      entry.item.runId === null ? [] : [entry.item.runId],
    ),
  );
  // Without a loaded run nothing tells what is above the window, as in a chat that just began.
  let firstLoadedOrdinal = loadedRunIds.size === 0 ? 0 : Number.POSITIVE_INFINITY;
  for (const run of input.runs) {
    if (run.id !== undefined && run.ordinal !== undefined && loadedRunIds.has(run.id)) {
      firstLoadedOrdinal = Math.min(firstLoadedOrdinal, run.ordinal);
    }
  }
  for (const run of input.runs) {
    if (
      run.status === "queued" ||
      run.status === "cancelled" ||
      run.status === "rolled_back" ||
      (run.id !== undefined && loadedRunIds.has(run.id)) ||
      (run.ordinal !== undefined && run.ordinal < firstLoadedOrdinal)
    ) {
      ids.add(run.userMessageId);
    }
  }
  return ids;
}

/** Derived from the persisted run phase, so a starting run still reads as work after a reload. */
export function deriveTimelineWorking(input: {
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isCompacting: boolean;
  readonly runlessWorkStartedAt: string | null;
}): boolean {
  return (
    input.phase === "connecting" ||
    input.phase === "running" ||
    input.isSendBusy ||
    input.isCompacting ||
    input.runlessWorkStartedAt !== null
  );
}

/** How long a send may take before the chat says "Sending" instead of "Working". */
export const SENDING_SHOW_DELAY_MS = 3_000;

/** Whether an unconfirmed send is all that goes on: with a turn running, an agent does work. */
export const isOnlySending = (input: {
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isCompacting: boolean;
  readonly runlessWorkStartedAt: string | null;
}): boolean =>
  input.isSendBusy &&
  !input.isCompacting &&
  input.phase !== "running" &&
  input.phase !== "connecting" &&
  input.runlessWorkStartedAt === null;

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestRun: Thread["latestRun"] | null;
  latestUserMessageId?: ChatMessage["id"] | null;
  serverUserItems?: ReadonlyArray<{ readonly messageId: MessageId }>;
  runtime: Thread["runtime"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  const messageId = input.localDispatch.messageId;
  if (messageId !== undefined) {
    return (
      messageId === input.latestUserMessageId ||
      input.serverUserItems?.some((item) => item.messageId === messageId) === true ||
      // A new chat has only its chat-list copy at first, which names the run but no messages.
      (input.localDispatch.accepted === true &&
        input.latestRun != null &&
        input.latestRun.runId !== input.localDispatch.latestRunId)
    );
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }
  // The thread shell can report a preparing or starting run before the detail
  // projection behind `phase` loads, so either source still connecting holds
  // the send.
  if (input.phase === "connecting" || derivePhase(input.runtime ?? null) === "connecting") {
    return false;
  }

  const latestRun = input.latestRun ?? null;
  const runtime = input.runtime ?? null;
  const latestUserMessageChanged =
    input.localDispatch.latestUserMessageId !== (input.latestUserMessageId ?? null);
  const latestRunChanged =
    input.localDispatch.latestRunId !== (latestRun?.runId ?? null) ||
    input.localDispatch.latestRunRequestedAt !== (latestRun?.requestedAt ?? null) ||
    input.localDispatch.latestRunStartedAt !== (latestRun?.startedAt ?? null) ||
    input.localDispatch.latestRunCompletedAt !== (latestRun?.completedAt ?? null);

  if (input.phase === "running") {
    if (latestUserMessageChanged) {
      return true;
    }
    if (!latestRunChanged) {
      return false;
    }
    if (latestRun?.startedAt === null || latestRun === null) {
      return false;
    }
    if (
      runtime?.activeRunId !== null &&
      runtime?.activeRunId !== undefined &&
      latestRun?.runId !== runtime.activeRunId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestRunChanged ||
    input.localDispatch.runtimeStatus !== (runtime?.status ?? null) ||
    input.localDispatch.runtimeUpdatedAt !== (runtime?.updatedAt ?? null)
  );
}

// Tab from the browser chrome also fires window focus. Stealing keyboard focus from the first
// or last control then traps Tab in the composer. A button left focused by a click can yield.
export function shouldRefocusComposerOnWindowFocus(
  activeElement:
    | (Pick<Element, "tagName" | "closest" | "getAttribute"> & { isContentEditable?: boolean })
    | null,
  selection: Pick<Selection, "isCollapsed"> | null = null,
): boolean {
  if (selection && !selection.isCollapsed) return false;
  if (activeElement === null || activeElement.tagName === "BODY") return true;
  if (
    activeElement.tagName === "INPUT" ||
    activeElement.tagName === "TEXTAREA" ||
    activeElement.tagName === "SELECT" ||
    activeElement.tagName === "IFRAME" ||
    activeElement.tagName === "WEBVIEW" ||
    activeElement.isContentEditable === true ||
    activeElement.getAttribute("role") === "textbox"
  ) {
    return false;
  }
  return (
    activeElement.closest(
      ':focus-visible, [role="dialog"], [role="alertdialog"], [data-slot$="-popup"], [data-terminal-owner]',
    ) === null
  );
}

export interface PlanFollowUpComposerSnapshot {
  readonly prompt: string;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}

/**
 * Puts back everything a plan follow-up send cleared when the send fails. The
 * caller clears the composer before awaiting the send, so every field it held
 * has to be written back here: a dropped field silently discards user context.
 * A draft typed while the send was in flight is newer and stays. Composer refs
 * and the cursor belong to the thread on screen, so they follow only while the
 * follow-up's route is still the current one.
 */
export function restorePlanFollowUpComposer(input: {
  readonly snapshot: PlanFollowUpComposerSnapshot;
  readonly draftHasUserContent: boolean;
  readonly routeIsCurrent: boolean;
  readonly writeComposerRefs: (snapshot: PlanFollowUpComposerSnapshot) => void;
  readonly writePrompt: (prompt: string) => void;
  readonly writeTerminalContexts: (contexts: ReadonlyArray<TerminalContextDraft>) => void;
  readonly writeReviewComments: (comments: ReadonlyArray<ReviewCommentContext>) => void;
  readonly writePreviewAnnotations: (annotations: ReadonlyArray<PreviewAnnotationPayload>) => void;
  readonly writeThreadContexts: (records: ReadonlyArray<ThreadContextRecord>) => void;
  readonly resetCursor: (options: {
    cursor: number;
    prompt: string;
    detectTrigger: boolean;
  }) => void;
}): void {
  if (input.draftHasUserContent) return;
  if (input.routeIsCurrent) input.writeComposerRefs(input.snapshot);
  input.writePrompt(input.snapshot.prompt);
  input.writeTerminalContexts(input.snapshot.terminalContexts);
  input.writeReviewComments(input.snapshot.reviewComments);
  input.writePreviewAnnotations(input.snapshot.previewAnnotations);
  input.writeThreadContexts(input.snapshot.threadContexts);
  if (!input.routeIsCurrent) return;
  input.resetCursor({
    cursor: collapseExpandedComposerCursor(input.snapshot.prompt, input.snapshot.prompt.length),
    prompt: input.snapshot.prompt,
    detectTrigger: true,
  });
}

/** A local copy of the runtime's error shares the runtime's key, so one dismissal covers both. */
export function threadErrorIsServerRuntime(input: {
  readonly isServerThread: boolean;
  readonly localServerError: string | null;
  readonly runtimeError: string | null;
}): boolean {
  return (
    input.isServerThread &&
    (input.localServerError === null || input.localServerError === input.runtimeError)
  );
}

/**
 * Finish a queued message edit after its async upload and RPC succeed. The saved
 * edit draft is always cleared, while promptRef, cursor, edit state, and focus
 * belong to the chat on screen and must not touch another chat after a switch.
 */
export function completeQueuedEditSave(input: {
  readonly routeIsCurrent: boolean;
  readonly clearDraft: () => void;
  readonly removeRecovered: () => void;
  readonly clearPromptRef: () => void;
  readonly resetCursor: () => void;
  readonly clearEditing: () => void;
  readonly focusComposer: () => void;
}): void {
  input.clearDraft();
  input.removeRecovered();
  if (!input.routeIsCurrent) return;
  input.clearPromptRef();
  input.resetCursor();
  input.clearEditing();
  input.focusComposer();
}

/**
 * Keepers for what the open chat's banners and message box show. All of it is worked out again with
 * every piece of streamed text, and an equal but new value would redraw the whole message box.
 */
export function createChatKeepers() {
  return {
    latestRun: createKeeper<ThreadRunSummary | null>(),
    activityRun: createKeeper<ThreadRunSummary | null>(),
    /** By the run and the steps, which are all the message box shows of a task list. */
    plan: createKeeper<ActivePlanState | null>(
      (kept, next) =>
        kept === next ||
        (kept !== null &&
          next !== null &&
          kept.runId === next.runId &&
          sameFlatEntries(kept.steps, next.steps)),
    ),
    tasksProgress: createKeeper<{
      readonly step: string;
      readonly completedSteps: number;
      readonly totalSteps: number;
    } | null>(),
    backgroundTasks: createKeeper<readonly OrchestrationV2PendingBackgroundTask[]>(sameFlatEntries),
    goal: createKeeper<OrchestrationV2ProviderGoal | null>(),
  };
}

/** Which state its quiet line after the last message names: the one that hides the chat most. */
export function threadStatusLineKind(thread: {
  readonly archivedAt: string | null;
  readonly movedAway: boolean;
  readonly snoozed: boolean;
  readonly settled: boolean;
  readonly wokeVisible: boolean;
}): "archived" | "snoozed" | "settled" | "woke" | null {
  // A moved original is sealed. Its destination link is the only way to continue.
  if (thread.movedAway) return null;
  if (thread.archivedAt !== null) return "archived";
  if (thread.snoozed) return "snoozed";
  if (thread.settled) return "settled";
  return thread.wokeVisible ? "woke" : null;
}
