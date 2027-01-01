import { isChatOnSettledShelf } from "@t3tools/client-runtime/state/chat-order";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  GitCommandError,
  type ScopedThreadRef,
  ThreadId,
  type ThreadPullRequestLink,
  type WorktreeRepositories,
  sessionGrantsScope,
  subagentParents,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { type HistoryState, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useRef } from "react";

import { finishBeforeClosing, isChatWindow } from "../chatWindow/chatWindowRole";
import { getFallbackThreadIdAfterDelete, pinOrderKeyBetween } from "../components/Sidebar.logic";
import { useComposerDraftStore } from "../composerDraftStore";
import { forgetUnsentTextsOfChat } from "../lib/forgetUnsentTexts";
import { markChatDeletedHere } from "../lib/vanishedChat";
import { environmentSession, readEnvironmentScope, readOperateRefusal } from "../state/session";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { displayLabelsAtom } from "../state/environmentLabels";
import { environmentPresentations } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import { useNewThreadHandler } from "./useHandleNewThread";
import { refreshArchivedThreadsForEnvironment } from "../lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import { requestChoiceDialog } from "../confirmDialog";
import {
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentSupportsPinning,
  readEnvironmentSupportsPinReorder,
  readEnvironmentSupportsActiveReorder,
  readEnvironmentSupportsSettlement,
  readEnvironmentSupportsSnooze,
  readEnvironmentSupportsVisitedTracking,
  readEnvironmentThreadRefs,
  readProject,
  readThreadShell,
  readThreadShells,
  waitForThreadShell,
} from "../state/entities";
import { useUiStateStore } from "../uiStateStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { keepResultWalk, planResultAdvance } from "../subagentResults";
import { splitNeighbor, useSplitChatStore } from "../splitChatStore";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../threadRoutes";
import {
  addSubagents,
  formatWorktreePathForDisplay,
  getOrphanedWorktreePathForThread,
  chatDeletionQuestion,
  worktreeDeletionQuestion,
} from "../worktreeCleanup";

/** The question about a chat's worktree waits this long for its uncommitted changes. */
const WORKTREE_STATUS_WAIT_MS = 3_000;
const isGitCommandError = Schema.is(GitCommandError);
/** Subagents still running are stopped before they are deleted. */
const SUBAGENT_DELETION_WAIT_MS = 30_000;
/** Chats on their way to the archive. A second press meanwhile would fail there, and take the first one's Undo. */
const archivingThreadKeys = new Set<string>();
// The header and sidebar have separate hook instances. Share the whole deletion,
// including the worktree choice and cleanup, until it succeeds or fails.
const deletingThreads = new Map<string, Promise<AtomCommandResult<unknown, unknown>>>();
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { privateNameNow, usePrivacyLabel, usePrivacyMode } from "./usePrivacyMode";
import { useClientSettings } from "./useSettings";
import * as ThreadUndo from "./threadUndo";
import { showThreadUndoNotice } from "./showThreadUndoNotice";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

function offlineComputer({ environmentId }: ScopedThreadRef) {
  const computer = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId));
  if (!computer || computer.connection.phase === "connected") return null;
  const name =
    appAtomRegistry.get(displayLabelsAtom).get(environmentId) ?? computer.entry.target.label;
  return privateNameNow("Computer", environmentId, name);
}

export class ThreadArchiveBlockedError extends Schema.TaggedError<ThreadArchiveBlockedError>()(
  "ThreadArchiveBlockedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "This chat is still working. Stop it, then archive it.";
  }
}

export class ThreadSettlementUnsupportedError extends Schema.TaggedError<ThreadSettlementUnsupportedError>()(
  "ThreadSettlementUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to settle chats.";
  }
}

export class ThreadSnoozeUnsupportedError extends Schema.TaggedError<ThreadSnoozeUnsupportedError>()(
  "ThreadSnoozeUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to snooze chats.";
  }
}

/** Key that sorts before every arranged pinned thread, so a fresh pin lands
    at the top of the run. Undefined (keyless, sorts with the legacy block)
    when key math can't produce one — pinning must never fail on placement. */
function topOfPinnedRunOrderKey(): string | undefined {
  let firstKey: string | null = null;
  for (const shell of readThreadShells()) {
    if (shell.pinnedAt == null || shell.pinOrderKey == null) continue;
    if (firstKey === null || shell.pinOrderKey < firstKey) firstKey = shell.pinOrderKey;
  }
  return pinOrderKeyBetween(null, firstKey) ?? undefined;
}

export class ThreadAutoSettleOptOutUnsupportedError extends Schema.TaggedError<ThreadAutoSettleOptOutUnsupportedError>()(
  "ThreadAutoSettleOptOutUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to turn auto-settle off for one chat.";
  }
}

export class ThreadPinningUnsupportedError extends Schema.TaggedError<ThreadPinningUnsupportedError>()(
  "ThreadPinningUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to pin chats.";
  }
}

export class ThreadPinReorderUnsupportedError extends Schema.TaggedError<ThreadPinReorderUnsupportedError>()(
  "ThreadPinReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to reorder pinned chats.";
  }
}

export class ThreadActiveReorderUnsupportedError extends Schema.TaggedError<ThreadActiveReorderUnsupportedError>()(
  "ThreadActiveReorderUnsupportedError",
  {
    environmentId: EnvironmentId,
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return "Update SSHCode on this computer to reorder chats.";
  }
}

export async function requestThreadUnpinConfirmation(input: {
  enabled: boolean;
  title: string;
  confirm: ((message: string) => Promise<boolean>) | null;
}) {
  const { confirm } = input;
  if (!input.enabled || confirm === null) {
    return AsyncResult.success(true);
  }

  return settlePromise(() =>
    confirm(
      [`Unpin chat "${input.title}"?`, "This will move the chat out of your pinned section."].join(
        "\n",
      ),
    ),
  );
}

/** Report navigation separately so a completed deletion can still finish worktree cleanup. */
export async function navigateAfterThreadDeletion(navigate: () => Promise<void>) {
  const result = await settlePromise(navigate);
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "The chat was deleted, but the next one could not be opened",
        description: error instanceof Error ? error.message : "An error occurred.",
      }),
    );
  }
}

/**
 * Marks a thread unread. Servers with visited tracking own the unread marker
 * (thread.mark-unread rewinds the server-side visited watermark, syncing the
 * marker to every device); older servers keep the browser-local marker.
 */
function useMarkThreadUnread() {
  const markThreadUnreadMutation = useAtomCommand(threadEnvironment.markUnread, {
    reportFailure: false,
  });
  const markThreadUnreadLocal = useUiStateStore((state) => state.markThreadUnread);
  return useCallback(
    (target: ScopedThreadRef) => {
      const thread = readThreadShell(target);
      if (!thread || isChatOnSettledShelf(thread)) return;
      if (readEnvironmentSupportsVisitedTracking(target.environmentId)) {
        void markThreadUnreadMutation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        }).then((result) => {
          if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not mark chat unread",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        });
        return;
      }
      markThreadUnreadLocal(scopedThreadKey(target), thread.latestRun?.completedAt);
    },
    [markThreadUnreadLocal, markThreadUnreadMutation],
  );
}

/**
 * Clears a thread's Woke marker by recording a visit at the wake time.
 * Servers with visited tracking own the watermark (thread.visit keeps the
 * later of the stored and supplied values, so this syncs to every device);
 * older servers keep the browser-local watermark.
 */
export function useAcknowledgeThreadWoke() {
  const visitThreadMutation = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  return useCallback(
    (target: ScopedThreadRef, wokeAt: string) => {
      if (readEnvironmentSupportsVisitedTracking(target.environmentId)) {
        void visitThreadMutation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, visitedAt: wokeAt },
        });
        return;
      }
      markThreadVisited(scopedThreadKey(target), wokeAt);
    },
    [markThreadVisited, visitThreadMutation],
  );
}

function threadOperationFailure(target: ScopedThreadRef) {
  return readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? null
    : AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: readOperateRefusal(target.environmentId),
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      );
}

// An older computer may confirm the change without a time, then fail the
// follow-up read. A manual restore is still possible, but Undo needs its own time.
function unverifiedUndo() {
  return AsyncResult.failure(
    Cause.fail(new Error("Could not verify which change to undo. Check the chat first.")),
  );
}

// How often this window settled or archived each chat, also while the computer has not answered.
const timesPutAway = new Map<string, number>();
const countPutAway = (threadKey: string) =>
  timesPutAway.set(threadKey, (timesPutAway.get(threadKey) ?? 0) + 1);

/**
 * Whether a chat was settled or archived again since this call, here or in another window. The
 * list can still show the time that Undo just took back.
 */
function watchForPutAway(target: ScopedThreadRef, undone: string) {
  const threadKey = scopedThreadKey(target);
  const times = timesPutAway.get(threadKey);
  const undoneAt = Date.parse(undone);
  return () => {
    const shell = readThreadShell(target);
    return (
      timesPutAway.get(threadKey) !== times ||
      [shell?.archivedAt, shell?.settledAt].some((at) => at != null && Date.parse(at) !== undoneAt)
    );
  };
}

interface RestoreStep {
  readonly name: string;
  readonly run: () => Promise<AtomCommandResult<unknown, unknown>>;
}

// Once the chat is back, a missing pin or watch is a separate problem. Keep restoring the
// other settings even when one pull request no longer exists, and name all that is missing in
// one message. `putAwayAgain` ends it: a pin would bring a chat that was settled again back.
async function restoreSettings(
  title: string,
  steps: readonly RestoreStep[],
  putAwayAgain = () => false,
) {
  const refused: string[] = [];
  const uncertain: string[] = [];
  const reasons: string[] = [];
  for (const { name, run } of steps) {
    if (putAwayAgain()) return;
    const result = await run();
    if (result._tag === "Success") continue;
    if (isUnconfirmed(result)) {
      uncertain.push(name);
      continue;
    }
    refused.push(name);
    const cause = squashAtomCommandFailure(result);
    if (cause instanceof Error && cause.message && !reasons.includes(cause.message))
      reasons.push(cause.message);
  }
  if ((refused.length === 0 && uncertain.length === 0) || putAwayAgain()) return;
  const list = new Intl.ListFormat("en");
  const message = [
    refused.length > 0 ? `Could not restore the ${list.format(refused)}.` : "",
    uncertain.length > 0 ? `Could not confirm the ${list.format(uncertain)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title,
      description: [message, ...reasons].join(" "),
      data: { whenNamesHidden: { description: message } },
    }),
  );
}

export function useThreadActions() {
  const archiveThreadMutation = useOrchestrationCommand(threadEnvironment.archive, {
    reportFailure: false,
  });
  const unarchiveThreadMutation = useOrchestrationCommand(threadEnvironment.unarchive, {
    reportFailure: false,
  });
  const deleteThreadMutation = useOrchestrationCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const settleThreadMutation = useOrchestrationCommand(threadEnvironment.settle, {
    reportFailure: false,
  });
  const unsettleThreadMutation = useOrchestrationCommand(threadEnvironment.unsettle, {
    reportFailure: false,
  });
  const pinThreadMutation = useOrchestrationCommand(threadEnvironment.pin, {
    reportFailure: false,
  });
  const unpinThreadMutation = useOrchestrationCommand(threadEnvironment.unpin, {
    reportFailure: false,
  });
  const setThreadAutoSettleMutation = useOrchestrationCommand(threadEnvironment.setAutoSettle, {
    reportFailure: false,
  });
  const reorderPinnedThreadMutation = useOrchestrationCommand(threadEnvironment.reorderPin, {
    reportFailure: false,
  });
  const reorderActiveThreadMutation = useOrchestrationCommand(threadEnvironment.reorderActive, {
    reportFailure: false,
  });
  const snoozeThreadMutation = useOrchestrationCommand(threadEnvironment.snooze, {
    reportFailure: false,
  });
  const unsnoozeThreadMutation = useOrchestrationCommand(threadEnvironment.unsnooze, {
    reportFailure: false,
  });
  const watchPullRequestMutation = useOrchestrationCommand(threadEnvironment.watchPullRequest, {
    reportFailure: false,
  });
  const updateMetadataMutation = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const markThreadUnread = useMarkThreadUnread();
  const stopThreadSession = useOrchestrationCommand(threadEnvironment.stopSession);
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const loadSessionState = useAtomQueryRunner(environmentSession.sessionStateAtom, {
    reportFailure: false,
  });
  const loadWorktreeThreadIds = useAtomQueryRunner(orchestrationEnvironment.worktreeThreadIds, {
    reportFailure: false,
    refresh: true,
  });
  const refreshVcsStatus = useAtomCommand(vcsEnvironment.refreshStatus, {
    reportFailure: false,
  });
  const sidebarThreadSortOrder = useClientSettings((settings) => settings.sidebarThreadSortOrder);
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);
  const confirmThreadUnpin = useClientSettings((settings) => settings.confirmThreadUnpin);
  const privateLabel = usePrivacyLabel();
  const privateMode = usePrivacyMode();
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearProjectDraftThreadById = useComposerDraftStore(
    (store) => store.clearProjectDraftThreadById,
  );
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  // Keep a ref so archiveThread can call handleNewThread without appearing in
  // its dependency array — handleNewThread is inherently unstable (depends on
  // the projects list) and would otherwise cascade new references into every
  // sidebar row via archiveThread → attemptArchiveThread.
  const handleNewThreadRef = useRef(handleNewThread);
  handleNewThreadRef.current = handleNewThread;

  const resolveThreadTarget = useCallback((target: ScopedThreadRef) => {
    const thread = readThreadShell(target);
    if (!thread) {
      return null;
    }
    return {
      thread,
      threadRef: target,
    };
  }, []);
  const getCurrentRouteThreadRef = useCallback(() => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return resolveThreadRouteRef(currentRouteParams);
  }, [router]);

  /**
   * Whether this chat is the one on screen now. Ask again once a command is done: meanwhile its
   * reader can have opened another chat, and split view moves on to the chat beside it by itself.
   */
  const isStillOpen = useCallback(
    (target: ScopedThreadRef) => {
      const current = getCurrentRouteThreadRef();
      return current !== null && scopedThreadKey(current) === scopedThreadKey(target);
    },
    [getCurrentRouteThreadRef],
  );

  const unarchiveThread = useCallback(
    async (
      target: ScopedThreadRef,
      opts: {
        navigate?: boolean;
        expectedArchivedAt?: string | null;
        resultWalk?: HistoryState;
      } = {},
    ) => {
      ThreadUndo.invalidate("archive", scopedThreadKey(target));
      const result = await unarchiveThreadMutation({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          ...(opts.expectedArchivedAt ? { expectedArchivedAt: opts.expectedArchivedAt } : {}),
        },
      });
      if (result._tag === "Failure") {
        return result;
      }
      refreshArchivedThreadsForEnvironment(target.environmentId);
      if (opts.navigate) {
        const opened = await settlePromise(() =>
          router.navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
            ...(opts.resultWalk ? { state: opts.resultWalk } : {}),
          }),
        );
        if (opened._tag === "Failure")
          toastManager.add({
            type: "warning",
            title: "Chat restored",
            description: "Could not open it here. Choose it in the sidebar.",
          });
      }
      return result;
    },
    [router, unarchiveThreadMutation],
  );

  /** Settling and archiving end the chat's pull request watches; Undo goes on with them. */
  const pullRequestWatchSteps = useCallback(
    (target: ScopedThreadRef, links: ReadonlyArray<ThreadPullRequestLink>): RestoreStep[] =>
      links.flatMap(({ host, repository, number, watch }) =>
        watch === undefined
          ? []
          : [
              {
                name: `watch for #${number}`,
                run: () =>
                  watchPullRequestMutation({
                    environmentId: target.environmentId,
                    input: {
                      threadId: target.threadId,
                      host,
                      repository,
                      number,
                      watching: true,
                      resume: watch,
                    },
                  }),
              },
            ],
      ),
    [watchPullRequestMutation],
  );

  const archiveThread = useCallback(
    async (
      target: ScopedThreadRef,
      opts: { onArchived?: () => void; stopsMonitors?: ReadonlyArray<string> } = {},
    ) => {
      const resolved = resolveThreadTarget(target);
      if (!resolved) return AsyncResult.success(undefined);
      const { thread, threadRef } = resolved;
      if (!threadRuntimeCanArchive(thread.runtime)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadArchiveBlockedError({
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
            }),
          ),
        );
      }

      const threadKey = scopedThreadKey(threadRef);
      if (archivingThreadKeys.has(threadKey)) return AsyncResult.success(undefined);

      const currentRouteThreadRef = getCurrentRouteThreadRef();
      const advance = isStillOpen(threadRef)
        ? planResultAdvance(router, threadRef, "archive")
        : undefined;
      const resultWalk = advance
        ? keepResultWalk(threadRef)(router.state.location.state)
        : undefined;
      // Outside a walk a chat's own window keeps showing the archived chat.
      const shouldNavigateToDraft =
        !isChatWindow() &&
        currentRouteThreadRef?.threadId === threadRef.threadId &&
        currentRouteThreadRef.environmentId === threadRef.environmentId;
      const { split } = useSplitChatStore.getState();
      const beside = splitNeighbor(split, threadRef);
      const pullRequests = thread.pullRequests ?? [];
      const action = ThreadUndo.begin("archive", threadKey);
      countPutAway(threadKey);
      archivingThreadKeys.add(threadKey);
      const archiveResult = await archiveThreadMutation({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...(opts.stopsMonitors?.length ? { stopsMonitors: opts.stopsMonitors } : {}),
        },
      }).finally(() => archivingThreadKeys.delete(threadKey));
      if (archiveResult._tag === "Failure") {
        action.finish();
        return archiveResult;
      }
      const wokeAt = threadWokeAt(thread, { now: new Date().toISOString() });
      if (wokeAt !== null) {
        markThreadVisited(threadKey, wokeAt);
      }
      refreshArchivedThreadsForEnvironment(threadRef.environmentId);
      opts.onArchived?.();
      showThreadUndoNotice({
        action: "Archived",
        claim: action,
        offlineComputer: () => offlineComputer(threadRef),
        // Undo also brings the reader back when archiving moved them to a draft.
        undo: async () => {
          const expectedArchivedAt = archiveResult.value.archivedAt;
          if (!expectedArchivedAt) return unverifiedUndo();
          const putAwayAgain = watchForPutAway(threadRef, expectedArchivedAt);
          const unarchived = await unarchiveThread(threadRef, {
            navigate: shouldNavigateToDraft,
            expectedArchivedAt,
            ...(resultWalk ? { resultWalk } : {}),
          });
          if (unarchived._tag === "Failure") return unarchived;
          await restoreSettings(
            "Chat restored",
            pullRequestWatchSteps(threadRef, pullRequests),
            putAwayAgain,
          );
          if (beside === null) return unarchived;
          // Split view let go of the archived chat, and would again before the list has it back.
          await waitForThreadShell(
            threadRef,
            undefined,
            (shell) => shell !== null && shell.archivedAt === null,
          );
          if (
            readThreadShell(threadRef)?.archivedAt === null &&
            // One opened since then stays.
            useSplitChatStore.getState().split === null
          )
            useSplitChatStore.setState({ split });
          return unarchived;
        },
        failureTitle: "Could not undo archive",
      });

      if (advance && isStillOpen(threadRef)) {
        const moved = await settlePromise(advance);
        return moved._tag === "Failure" ? moved : archiveResult;
      }
      if (shouldNavigateToDraft && isStillOpen(threadRef)) {
        const navigationResult = await settlePromise<unknown>(() =>
          beside === null
            ? handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId))
            : router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(beside),
                replace: true,
              }),
        );
        if (navigationResult._tag === "Failure") {
          return navigationResult;
        }
        return archiveResult;
      }

      return archiveResult;
    },
    [
      archiveThreadMutation,
      getCurrentRouteThreadRef,
      isStillOpen,
      markThreadVisited,
      resolveThreadTarget,
      pullRequestWatchSteps,
      router,
      unarchiveThread,
    ],
  );

  const deleteThreadNow = useCallback(
    async (
      target: ScopedThreadRef,
      opts: {
        deletedThreadKeys?: ReadonlySet<string>;
        /** All chats that go in one step, so that none of them is opened in place of this one. */
        leavingThreadKeys?: ReadonlySet<string>;
        /** The chat itself, when it comes from the archive: the chat list leaves it out. */
        archivedThread?: EnvironmentThreadShell | undefined;
      } = {},
    ) => {
      const permissionFailure = threadOperationFailure(target);
      if (permissionFailure) return permissionFailure;
      const planDelete = (leaving?: ReadonlySet<ThreadId>) =>
        isStillOpen(target)
          ? planResultAdvance(
              router,
              target,
              "delete",
              (row) =>
                (row.environmentId === target.environmentId && leaving?.has(row.threadId)) ||
                opts.leavingThreadKeys?.has(scopedThreadKey(row)) ||
                opts.deletedThreadKeys?.has(scopedThreadKey(row)) === true,
            )
          : undefined;
      const forgetWordsOf = (ref: ScopedThreadRef) => {
        releaseComposerDraftUploads(ref);
        clearComposerDraftForThread(ref);
        forgetUnsentTextsOfChat(ref);
      };
      const resolved =
        resolveThreadTarget(target) ??
        (opts.archivedThread ? { thread: opts.archivedThread, threadRef: target } : null);
      if (!resolved) {
        // Thread not in main store — dispatch delete directly.
        const advance = planDelete();
        const result = await deleteThreadMutation({
          environmentId: target.environmentId,
          input: { threadId: target.threadId },
        });
        if (result._tag === "Success") {
          refreshArchivedThreadsForEnvironment(target.environmentId);
          forgetWordsOf(target);
          clearThreadPreviewState(target);
          if (advance && isStillOpen(target)) await navigateAfterThreadDeletion(advance);
        }
        return result;
      }
      const { thread, threadRef } = resolved;
      // The chat list can still hold this app's own guess of the time, so the computer compares.
      const expectedArchivedAt = opts.archivedThread?.archivedAt;
      if (expectedArchivedAt && !thread.archivedAt) {
        refreshArchivedThreadsForEnvironment(threadRef.environmentId);
        return AsyncResult.failure(
          Cause.fail(new Error("This chat changed. Check the archive and try again.")),
        );
      }
      const threads = readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
        const shell = readThreadShell(ref);
        return shell === null ? [] : [shell];
      });
      const threadProject = readProject({
        environmentId: threadRef.environmentId,
        projectId: thread.projectId,
      });
      const idsHere = (threadKeys: ReadonlySet<string> = new Set()) =>
        new Set<ThreadId>(
          [...threadKeys].flatMap((threadKey) => {
            const ref = parseScopedThreadKey(threadKey);
            return ref && ref.environmentId === threadRef.environmentId ? [ref.threadId] : [];
          }),
        );
      const deletedIds = idsHere(opts.deletedThreadKeys);
      const environmentConfig = appAtomRegistry
        .get(environmentServerConfigsAtom)
        .get(threadRef.environmentId);
      const servesFamilies = environmentConfig?.shellThreadFamilies === true;
      // This chat with its subagents: deleting it deletes them, and the worktree with them.
      const leaving = new Set<ThreadId>([threadRef.threadId]);
      if (servesFamilies) addSubagents(leaving, subagentParents(threads));
      const survivingThreads = [
        thread,
        ...threads.filter((entry) => !leaving.has(entry.id) && !deletedIds.has(entry.id)),
      ];
      const loadOccupants = async (worktreePath: string) => {
        const occupants = await loadWorktreeThreadIds({
          environmentId: threadRef.environmentId,
          input: { worktreePath },
        });
        if (occupants._tag !== "Success") return null;
        addSubagents(leaving, occupants.value.subagentParents ?? {});
        return occupants.value.threadIds;
      };
      const findOrphanedWorktreePath = async (candidates: typeof survivingThreads) => {
        const worktreePath = getOrphanedWorktreePathForThread(candidates, threadRef.threadId);
        // A shell that leaves subagent children out cannot prove nobody else uses the
        // worktree, so the server's list decides. A failed read keeps the worktree.
        if (worktreePath === null || !servesFamilies) {
          return worktreePath;
        }
        const occupants = await loadOccupants(worktreePath);
        return occupants !== null &&
          !occupants.some((threadId) => !leaving.has(threadId) && !deletedIds.has(threadId))
          ? worktreePath
          : null;
      };
      const orphanedWorktreePath = await findOrphanedWorktreePath(survivingThreads);
      const displayWorktreePath = orphanedWorktreePath
        ? privateLabel(
            "Folder",
            orphanedWorktreePath,
            formatWorktreePathForDisplay(orphanedWorktreePath),
          )
        : null;
      const localApi = readLocalApi();
      let canDeleteWorktree = false;
      if (
        orphanedWorktreePath !== null &&
        threadProject !== null &&
        !isScratchProject(threadProject, environmentConfig?.scratchWorkspaceRoot) &&
        localApi
      ) {
        const sessionResult = await loadSessionState(threadRef.environmentId);
        const permissionFailure = threadOperationFailure(threadRef);
        if (permissionFailure) return permissionFailure;
        canDeleteWorktree =
          sessionResult._tag === "Success" &&
          sessionGrantsScope(sessionResult.value, AuthSourceControlWriteScope);
      }
      let shouldDeleteWorktree = false;
      let discardWorktreeChanges = false;
      let confirmedRepositories: WorktreeRepositories | undefined;
      const environmentSettings = environmentConfig?.settings;
      const automaticWorktreeCleanup = environmentSettings
        ? resolveWorktreeCleanup(environmentSettings, thread.projectId).worktreeOnDelete
        : false;
      if (
        canDeleteWorktree &&
        orphanedWorktreePath !== null &&
        localApi &&
        !automaticWorktreeCleanup
      ) {
        // Removing it takes changes nobody committed along, so the question says how many.
        const atMost = <A>(answer: Promise<A>) =>
          Promise.race([
            answer,
            new Promise<null>((resolve) => setTimeout(resolve, WORKTREE_STATUS_WAIT_MS, null)),
          ]);
        const [status, commits] = await Promise.all([
          atMost(
            refreshVcsStatus({
              environmentId: threadRef.environmentId,
              input: { cwd: orphanedWorktreePath },
            }),
          ),
          // An older server has no such list, and says nothing of commits.
          servesFamilies
            ? atMost(
                loadWorktreeThreadIds({
                  environmentId: threadRef.environmentId,
                  input: { worktreePath: orphanedWorktreePath, countLooseCommits: true },
                }),
              )
            : null,
        ]);
        const losses = commits?._tag === "Success" ? commits.value : undefined;
        const repositories = losses?.nestedRepositories;
        const keepWorktree = Boolean(losses?.keptPath) || repositories === null;
        const label = (entry: string) => privateLabel("Folder", entry, entry);
        const uncommitted =
          status?._tag === "Success" ? status.value.workingTree.files.length : null;
        const choiceResult = await settlePromise(
          async () =>
            (await requestChoiceDialog(
              worktreeDeletionQuestion(
                displayWorktreePath ?? orphanedWorktreePath,
                uncommitted,
                losses?.looseCommits,
                {
                  ...(repositories !== undefined
                    ? {
                        nestedRepositories: repositories && {
                          ...repositories,
                          paths: repositories.paths.map(label),
                        },
                      }
                    : {}),
                  ...(losses?.ignoredEntries
                    ? { ignoredEntries: losses.ignoredEntries.map(label) }
                    : {}),
                  ...(losses?.keptPath
                    ? {
                        keptPath:
                          losses.keptPath === "invalid rule"
                            ? losses.keptPath
                            : label(losses.keptPath),
                      }
                    : {}),
                  moreIgnored: losses?.moreIgnored ?? false,
                },
              ),
              keepWorktree
                ? [{ id: "keep", label: "Delete chat", variant: "destructive" as const }]
                : [
                    { id: "keep", label: "Delete chat only", variant: "outline" as const },
                    {
                      id: "delete",
                      label: "Delete chat and worktree",
                      variant: "destructive" as const,
                    },
                  ],
            )) ?? null,
        );
        if (choiceResult._tag === "Failure") {
          return choiceResult;
        }
        // Callers treat an interrupted delete as one the user called off.
        if (choiceResult.value === null) {
          return AsyncResult.failure(Cause.interrupt());
        }
        shouldDeleteWorktree = !keepWorktree && choiceResult.value === "delete";
        if (shouldDeleteWorktree && repositories) confirmedRepositories = repositories;
        // An agent can write while the question is open. Leave Git's final
        // check in place unless the person agreed to discard uncommitted work.
        discardWorktreeChanges = uncommitted !== null && uncommitted > 0;
      }

      // Deletion already ends the session. An unguarded stop sent first could
      // interrupt a chat that has since come back from the archive.
      if (!expectedArchivedAt && thread.runtime !== null) {
        await stopThreadSession({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        });
      }

      const deletedThreadIds = new Set([
        ...leaving,
        ...deletedIds,
        ...idsHere(opts.leavingThreadKeys),
      ]);
      const shouldNavigateToFallback = isStillOpen(threadRef);
      const advance = planDelete(leaving);
      const fallbackThreadId = getFallbackThreadIdAfterDelete({
        threads,
        deletedThreadId: threadRef.threadId,
        deletedThreadIds,
        sortOrder: sidebarThreadSortOrder,
        now: new Date().toISOString(),
      });
      const besideRef = splitNeighbor(useSplitChatStore.getState().split, threadRef);
      const notDeletedHere = markChatDeletedHere(threadRef);
      const deleteResult = await deleteThreadMutation({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          ...(expectedArchivedAt ? { expectedArchivedAt } : {}),
        },
      });
      if (deleteResult._tag === "Failure") {
        notDeletedHere();
        if (expectedArchivedAt) refreshArchivedThreadsForEnvironment(threadRef.environmentId);
        return deleteResult;
      }
      refreshArchivedThreadsForEnvironment(threadRef.environmentId);
      for (const threadId of leaving) {
        forgetWordsOf(scopeThreadRef(threadRef.environmentId, threadId));
      }
      clearProjectDraftThreadById(
        scopeProjectRef(threadRef.environmentId, thread.projectId),
        threadRef,
      );
      clearTerminalUiState(threadRef);
      clearThreadPreviewState(threadRef);

      if (advance && isStillOpen(threadRef)) {
        await navigateAfterThreadDeletion(advance);
      } else if (
        // The page can go to the start page when the news of the deletion comes first.
        shouldNavigateToFallback &&
        (isStillOpen(threadRef) || router.state.location.pathname === "/")
      ) {
        // A subagent beside its parent can still be in the list when the delete returns.
        const besideThread =
          besideRef &&
          !opts.leavingThreadKeys?.has(scopedThreadKey(besideRef)) &&
          !opts.deletedThreadKeys?.has(scopedThreadKey(besideRef)) &&
          !(besideRef.environmentId === threadRef.environmentId && leaving.has(besideRef.threadId))
            ? readThreadShell(besideRef)
            : null;
        // Nothing is left to show in a chat's own window; going to the start page closes it.
        const fallbackThread = isChatWindow()
          ? null
          : (besideThread ??
            (fallbackThreadId
              ? readThreadShell(scopeThreadRef(threadRef.environmentId, fallbackThreadId))
              : null));
        await navigateAfterThreadDeletion(() =>
          fallbackThread
            ? router.navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(
                  scopeThreadRef(fallbackThread.environmentId, fallbackThread.id),
                ),
                replace: true,
              })
            : router.navigate({ to: "/", replace: true }),
        );
      }

      if (!shouldDeleteWorktree || !orphanedWorktreePath || !threadProject) {
        return deleteResult;
      }
      // Its subagents are deleted right after it. They hold the worktree until then. No answer at
      // all is waited out as well: the line may only have dropped for a moment.
      const hasSubagents = leaving.size > 1;
      const waitUntil = Date.now() + SUBAGENT_DELETION_WAIT_MS;
      let answered = !servesFamilies;
      while (servesFamilies && Date.now() < waitUntil) {
        const occupants = await loadOccupants(orphanedWorktreePath);
        answered = occupants !== null;
        if (occupants !== null && !(hasSubagents && occupants.some((id) => leaving.has(id)))) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      // Another thread may have joined the worktree while the confirmation was open.
      const stillOrphaned = await findOrphanedWorktreePath([
        thread,
        ...readEnvironmentThreadRefs(threadRef.environmentId).flatMap((ref) => {
          const shell = readThreadShell(ref);
          return shell === null || leaving.has(shell.id) || deletedIds.has(shell.id) ? [] : [shell];
        }),
      ]);
      if (stillOrphaned === null) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "The worktree was kept",
            description: answered
              ? `Another chat uses ${displayWorktreePath} now.`
              : `The computer did not say whether another chat uses ${displayWorktreePath}.`,
          }),
        );
        return deleteResult;
      }

      const removeResult = readEnvironmentScope(
        threadRef.environmentId,
        AuthSourceControlWriteScope,
      )
        ? await removeWorktree({
            environmentId: threadRef.environmentId,
            input: {
              cwd: threadProject.workspaceRoot,
              path: orphanedWorktreePath,
              force: discardWorktreeChanges,
              ...(confirmedRepositories ? { confirmedRepositories } : {}),
            },
          })
        : AsyncResult.failure(
            Cause.fail(
              new EnvironmentAuthorizationError({
                message: "This connection can no longer remove worktrees.",
                requiredScope: AuthSourceControlWriteScope,
              }),
            ),
          );
      const refreshResult =
        removeResult._tag === "Success"
          ? await refreshVcsStatus({
              environmentId: threadRef.environmentId,
              input: { cwd: threadProject.workspaceRoot },
            })
          : null;
      const cleanupFailure =
        removeResult._tag === "Failure"
          ? removeResult
          : refreshResult?._tag === "Failure"
            ? refreshResult
            : null;
      if (cleanupFailure) {
        const removalFailed = removeResult._tag === "Failure";
        const error = squashAtomCommandFailure(cleanupFailure);
        const message =
          privateMode &&
          isGitCommandError(error) &&
          error.operation === "GitWorkflowService.nestedRepositories"
            ? "SSHCode could not confirm that all Git repositories inside could be deleted."
            : error instanceof Error
              ? error.message
              : "An error occurred.";
        console.error("Worktree cleanup failed after thread deletion", {
          threadId: threadRef.threadId,
          projectCwd: threadProject.workspaceRoot,
          worktreePath: orphanedWorktreePath,
          error,
        });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: removalFailed
              ? "Could not delete worktree"
              : "Worktree deleted, but Git status refresh failed",
            description: removalFailed
              ? `Could not remove ${displayWorktreePath ?? orphanedWorktreePath}. ${message}`
              : message,
          }),
        );
        // The thread was deleted. Cleanup has its own toast; returning its
        // failure would make callers incorrectly report a thread deletion error.
      }
      return deleteResult;
    },
    [
      clearComposerDraftForThread,
      clearProjectDraftThreadById,
      clearTerminalUiState,
      deleteThreadMutation,
      isStillOpen,
      loadSessionState,
      loadWorktreeThreadIds,
      privateLabel,
      privateMode,
      refreshVcsStatus,
      removeWorktree,
      router,
      resolveThreadTarget,
      sidebarThreadSortOrder,
      stopThreadSession,
    ],
  );

  const unsettleThread = useCallback(
    async (
      target: ScopedThreadRef,
      /** Only for Undo of a settle, which puts the chat back with the time it had. */
      restored?: { readonly unsettledAt?: string | null; readonly expectedSettledAt?: string },
    ) => {
      if (!readEnvironmentSupportsSettlement(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadSettlementUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      ThreadUndo.invalidate("settle", scopedThreadKey(target));
      // reason "user" pins the thread active: auto-settle (PR merged /
      // inactivity) stays suppressed until real activity clears the pin.
      return unsettleThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, reason: "user", ...restored },
      });
    },
    [unsettleThreadMutation],
  );

  /** Turns automatic settlement (inactivity, merged PR) on or off for one thread. */
  const setThreadAutoSettle = useCallback(
    async (target: ScopedThreadRef, enabled: boolean) => {
      if (!readEnvironmentSupportsAutoSettleOptOut(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadAutoSettleOptOutUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      return setThreadAutoSettleMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, enabled },
      });
    },
    [setThreadAutoSettleMutation],
  );

  const pinThread = useCallback(
    async (target: ScopedThreadRef, opts: { orderKey?: string } = {}) => {
      // Version skew: never send the command to a server that predates it.
      if (!readEnvironmentSupportsPinning(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadPinningUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      // Every pin path places the thread at the top of the arranged run:
      // callers with a better anchor (the sidebar, which knows the displayed
      // order) pass their own key; everyone else (chat header, context menus)
      // gets the default so the same action never places differently.
      // orderKey rides only to servers that decode it; pre-reorder servers
      // get the bare pin they understand and the thread stays keyless.
      const orderKey = readEnvironmentSupportsPinReorder(target.environmentId)
        ? (opts.orderKey ?? topOfPinnedRunOrderKey())
        : undefined;
      ThreadUndo.invalidate("pin", scopedThreadKey(target));
      return pinThreadMutation({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          ...(orderKey !== undefined ? { orderKey } : {}),
        },
      });
    },
    [pinThreadMutation],
  );

  const unpinThread = useCallback(
    async (target: ScopedThreadRef) => {
      if (!readEnvironmentSupportsPinning(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadPinningUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      const thread = readThreadShell(target);
      const orderKey = thread?.pinOrderKey ?? undefined;
      const action = ThreadUndo.begin("pin", scopedThreadKey(target));
      const result = await unpinThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      if (result._tag === "Success" && action.isCurrent()) {
        showThreadUndoNotice({
          action: "Unpinned",
          claim: action,
          offlineComputer: () => offlineComputer(target),
          undo: async () => {
            // Pinning wakes a sleeping chat, and this only takes the unpin back.
            const snoozedUntil = readThreadShell(target)?.snoozedUntil ?? null;
            const pinned = await pinThread(target, orderKey === undefined ? {} : { orderKey });
            if (
              pinned._tag !== "Success" ||
              snoozedUntil === null ||
              Date.parse(snoozedUntil) <= Date.now()
            )
              return pinned;
            await restoreSettings("Chat pinned again", [
              {
                name: "snooze",
                run: () =>
                  snoozeThreadMutation({
                    environmentId: target.environmentId,
                    input: { threadId: target.threadId, snoozedUntil },
                  }),
              },
            ]);
            return pinned;
          },
          failureTitle: "Could not undo unpin",
        });
      } else {
        action.finish();
      }
      return result;
    },
    [pinThread, snoozeThreadMutation, unpinThreadMutation],
  );

  const settleThread = useCallback(
    async (target: ScopedThreadRef) => {
      // Version skew: never send the command to a server that predates it —
      // the raw protocol rejection would read as a random failure.
      if (!readEnvironmentSupportsSettlement(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadSettlementUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      const resolved = resolveThreadTarget(target);
      const wokeAt = resolved
        ? threadWokeAt(resolved.thread, { now: new Date().toISOString() })
        : null;
      // Settling also drops the pin and the snooze server-side, so Undo
      // has to put those back as well.
      const pinOrderKey = resolved?.thread.pinnedAt != null ? resolved.thread.pinOrderKey : null;
      const wasPinned = resolved?.thread.pinnedAt != null;
      const activeOrderKey = resolved?.thread.activeOrderKey ?? null;
      const before = resolved ? { unsettledAt: resolved.thread.unsettledAt ?? null } : undefined;
      const snoozedUntil = resolved?.thread.snoozedUntil ?? null;
      const pullRequests = resolved?.thread.pullRequests ?? [];
      const recovery = resolved?.thread.limitRecovery ?? null;
      // An older unpin/snooze Undo would re-pin or re-snooze, and the server
      // treats either as a promotion that un-settles; settling supersedes them.
      ThreadUndo.invalidate("pin", scopedThreadKey(target));
      ThreadUndo.invalidate("snooze", scopedThreadKey(target));
      const advance = isStillOpen(target) ? planResultAdvance(router, target, "settle") : undefined;
      const action = ThreadUndo.begin("settle", scopedThreadKey(target));
      countPutAway(scopedThreadKey(target));
      const result = await settleThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId },
      });
      if (result._tag !== "Success") {
        action.finish();
        return result;
      }
      if (wokeAt !== null) {
        markThreadVisited(scopedThreadKey(target), wokeAt);
      }
      showThreadUndoNotice({
        action: "Settled",
        claim: action,
        offlineComputer: () => offlineComputer(target),
        undo: async () => {
          const expectedSettledAt = result.value.settledAt;
          if (!expectedSettledAt) return unverifiedUndo();
          const putAwayAgain = watchForPutAway(target, expectedSettledAt);
          const unsettled = await unsettleThread(target, { ...before, expectedSettledAt });
          if (unsettled._tag !== "Success") return unsettled;
          const steps: RestoreStep[] = [];
          // The place it was dragged to; the server takes one only while a chat is not pinned.
          if (activeOrderKey !== null && readEnvironmentSupportsActiveReorder(target.environmentId))
            steps.push({
              name: "chat’s position",
              run: () =>
                reorderActiveThreadMutation({
                  environmentId: target.environmentId,
                  input: { threadId: target.threadId, orderKey: activeOrderKey },
                }),
            });
          if (wasPinned)
            steps.push({
              name: "pin",
              run: () => pinThread(target, pinOrderKey == null ? {} : { orderKey: pinOrderKey }),
            });
          if (recovery !== null && (recovery.autoResume || recovery.snooze === true)) {
            const { runId, resetAt, autoResume, snooze = false } = recovery;
            steps.push({
              name: "limit settings",
              run: () =>
                updateMetadataMutation({
                  environmentId: target.environmentId,
                  input: {
                    threadId: target.threadId,
                    limitRecovery: { runId, resetAt, autoResume, snooze },
                  },
                }),
            });
          }
          // The server refuses a wake time that has passed, and waiting for a limit snoozed again above.
          if (
            snoozedUntil !== null &&
            Date.parse(snoozedUntil) > Date.now() &&
            recovery?.snooze !== true
          )
            steps.push({
              name: "snooze",
              run: () =>
                snoozeThreadMutation({
                  environmentId: target.environmentId,
                  input: { threadId: target.threadId, snoozedUntil },
                }),
            });
          steps.push(...pullRequestWatchSteps(target, pullRequests));
          await restoreSettings("Chat restored", steps, putAwayAgain);
          return unsettled;
        },
        failureTitle: "Could not undo settle",
      });
      if (advance && isStillOpen(target)) {
        const moved = await settlePromise(advance);
        if (moved._tag === "Failure") return moved;
      }
      return result;
    },
    [
      router,
      isStillOpen,
      markThreadVisited,
      pinThread,
      reorderActiveThreadMutation,
      resolveThreadTarget,
      pullRequestWatchSteps,
      settleThreadMutation,
      snoozeThreadMutation,
      unsettleThread,
      updateMetadataMutation,
    ],
  );

  const confirmAndUnpinThread = useCallback(
    async (target: ScopedThreadRef) => {
      const permissionFailure = threadOperationFailure(target);
      if (permissionFailure) return permissionFailure;
      const localApi = readLocalApi();
      const resolved = resolveThreadTarget(target);
      const confirmationResult = await requestThreadUnpinConfirmation({
        enabled: confirmThreadUnpin,
        title: privateLabel("Chat", target.threadId, resolved?.thread.title ?? "this chat"),
        confirm: localApi ? (message) => localApi.dialogs.confirm(message) : null,
      });
      if (confirmationResult._tag === "Failure") {
        return confirmationResult;
      }
      if (!confirmationResult.value) {
        return AsyncResult.success(undefined);
      }
      return unpinThread(target);
    },
    [confirmThreadUnpin, privateLabel, resolveThreadTarget, unpinThread],
  );

  const reorderPinnedThread = useCallback(
    async (target: ScopedThreadRef, orderKey: string | null) => {
      // Callers (the sidebar drag handler) only enable dragging on
      // reorder-capable environments; this guard covers races around
      // capability changes mid-drag.
      if (!readEnvironmentSupportsPinReorder(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadPinReorderUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      ThreadUndo.invalidate("pin", scopedThreadKey(target));
      return reorderPinnedThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, orderKey },
      });
    },
    [reorderPinnedThreadMutation],
  );

  const reorderActiveThread = useCallback(
    async (target: ScopedThreadRef, orderKey: string | null) => {
      if (!readEnvironmentSupportsActiveReorder(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadActiveReorderUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      return reorderActiveThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, orderKey },
      });
    },
    [reorderActiveThreadMutation],
  );

  const unsnoozeThread = useCallback(
    async (target: ScopedThreadRef) => {
      if (!readEnvironmentSupportsSnooze(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadSnoozeUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      ThreadUndo.invalidate("snooze", scopedThreadKey(target));
      return unsnoozeThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, reason: "user" },
      });
    },
    [unsnoozeThreadMutation],
  );

  const snoozeThread = useCallback(
    async (target: ScopedThreadRef, snoozedUntil: string) => {
      // Version skew: never send the command to a server that predates it.
      if (!readEnvironmentSupportsSnooze(target.environmentId)) {
        return AsyncResult.failure(
          Cause.fail(
            new ThreadSnoozeUnsupportedError({
              environmentId: target.environmentId,
              threadId: target.threadId,
            }),
          ),
        );
      }
      // A selection can hold chats that sleep already; Undo gives them their own time back.
      const thread = resolveThreadTarget(target)?.thread;
      const previous = thread?.snoozedUntil ?? null;
      const recovery = thread?.limitRecovery ?? null;
      const action = ThreadUndo.begin("snooze", scopedThreadKey(target));
      const result = await snoozeThreadMutation({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, snoozedUntil },
      });
      if (result._tag !== "Success") {
        action.finish();
        return result;
      }
      // Snooze hides the row, so keep its confirmation in the sidebar.
      showThreadUndoNotice({
        action: "Snoozed",
        claim: action,
        offlineComputer: () => offlineComputer(target),
        undo: () => {
          if (previous === null || Date.parse(previous) <= Date.now())
            return unsnoozeThread(target);
          // It slept until its limit resets: that wait also wakes it when the limit lifts early.
          if (recovery?.snooze === true) {
            const { runId, resetAt } = recovery;
            return updateMetadataMutation({
              environmentId: target.environmentId,
              input: { threadId: target.threadId, limitRecovery: { runId, resetAt, snooze: true } },
            });
          }
          return snoozeThreadMutation({
            environmentId: target.environmentId,
            input: { threadId: target.threadId, snoozedUntil: previous },
          });
        },
        failureTitle: "Could not undo snooze",
      });
      return result;
    },
    [resolveThreadTarget, snoozeThreadMutation, unsnoozeThread, updateMetadataMutation],
  );

  const deleteThread = useCallback(
    (...args: Parameters<typeof deleteThreadNow>) => {
      const key = scopedThreadKey(args[0]);
      const pending = deletingThreads.get(key);
      if (pending) return pending;
      const deletion = finishBeforeClosing(() => deleteThreadNow(...args)).finally(() => {
        deletingThreads.delete(key);
      });
      deletingThreads.set(key, deletion);
      return deletion;
    },
    [deleteThreadNow],
  );

  const confirmAndDeleteThread = useCallback(
    async (
      target: ScopedThreadRef,
      knownTitle?: string,
      archivedThread?: EnvironmentThreadShell,
    ) => {
      const permissionFailure = threadOperationFailure(target);
      if (permissionFailure) return permissionFailure;
      const localApi = readLocalApi();
      const resolved = resolveThreadTarget(target);

      if (confirmThreadDelete && localApi) {
        const title = privateLabel(
          "Chat",
          target.threadId,
          knownTitle ?? resolved?.thread.title ?? "this chat",
        );
        const confirmationResult = await settlePromise(() =>
          localApi.dialogs.confirm(
            chatDeletionQuestion(title, resolved?.thread ?? archivedThread ?? null),
            { variant: "destructive" },
          ),
        );
        if (confirmationResult._tag === "Failure") {
          return confirmationResult;
        }
        if (!confirmationResult.value) {
          return AsyncResult.success(undefined);
        }
      }

      return deleteThread(target, { archivedThread });
    },
    [confirmThreadDelete, deleteThread, privateLabel, resolveThreadTarget],
  );

  return useMemo(
    () => ({
      archiveThread,
      unarchiveThread,
      deleteThread,
      confirmAndDeleteThread,
      settleThread,
      unsettleThread,
      snoozeThread,
      unsnoozeThread,
      pinThread,
      unpinThread,
      confirmAndUnpinThread,
      reorderPinnedThread,
      reorderActiveThread,
      markThreadUnread,
      setThreadAutoSettle,
    }),
    [
      archiveThread,
      confirmAndDeleteThread,
      confirmAndUnpinThread,
      deleteThread,
      markThreadUnread,
      pinThread,
      reorderPinnedThread,
      reorderActiveThread,
      setThreadAutoSettle,
      settleThread,
      snoozeThread,
      unarchiveThread,
      unpinThread,
      unsettleThread,
      unsnoozeThread,
    ],
  );
}
