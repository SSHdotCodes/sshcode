import { isChatOnSettledShelf } from "@t3tools/client-runtime/state/chat-order";
import { settleAndAdvance } from "../settleAndAdvance";
import { chatDeletionQuestion } from "../worktreeCleanup";
import { serverEnvironment } from "../state/server";
import {
  parseThreadLinkActionId,
  supportsRemoteThreadLinks,
  threadLinkActionMenuItems,
} from "@t3tools/client-runtime/thread-links";
import { useTerminalHandoff } from "../state/terminalHandoff";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hasSubagentsToMessage, openBroadcast } from "../state/broadcast";
import { teamBoardOpens } from "@t3tools/client-runtime/state/team-board";
import { openTeamBoardHistory, teamBoardEnvironment } from "../state/teamBoard";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  CHAT_WINDOW_MENU_ID,
  chatWindowMenuItems,
  runChatWindowMenuItem,
} from "../chatWindow/chatWindows";
import { requestCustomSnooze } from "../components/customSnoozeDialogStore";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthOrchestrationOperateScope,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { sendToBotLabel, serverBotsView } from "@t3tools/client-runtime/state/bots";
import { botForThread } from "@t3tools/contracts";
import { openSendToBot } from "../components/bots/botRequests";
import { useCallback, useMemo } from "react";

import { resolveSnoozePresets } from "../components/Sidebar.snooze";
import {
  archiveActionLabel,
  buildThreadActionMenuItems,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
} from "../components/threadActionMenu.logic";
import { exportChat } from "../lib/exportChat";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, readOperateRefusal } from "../state/session";
import {
  readEnvironmentSupportsAutoSettleOptOut,
  readEnvironmentSupportsNotificationMute,
  readEnvironmentSupportsPinning,
  readEnvironmentSupportsSettlement,
  readEnvironmentSupportsSnooze,
  readEnvironmentSupportsTitleRegeneration,
  readSubagentCount,
  readThreadShell,
  useProjects,
  useServerConfigs,
} from "../state/entities";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { usePrimaryEnvironmentId } from "../state/environments";
import { readLocalApi } from "../localApi";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "../logicalProject";
import { buildPhysicalToLogicalProjectKeyMap } from "../sidebarProjectGrouping";
import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import { useCopyToClipboard } from "./useCopyToClipboard";
import { usePrivacyLabel } from "./usePrivacyMode";
import { useNewThreadHandler } from "./useHandleNewThread";
import { useUiMode } from "./useTheme";
import { useClientSettings } from "./useSettings";
import { chatReadTargets, useMarkChatsRead } from "./useMarkChatsRead";
import { useThreadActions } from "./useThreadActions";

const SEND_TO_BOT_PREFIX = "send-to-bot:";

function failureToast(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: error instanceof Error ? error.message : "An error occurred.",
    }),
  );
}

/**
 * The per-thread action menu (pin, settle, snooze, rename, copy, delete…) as
 * a self-contained hook, for surfaces other than the sidebar row — today the
 * chat header. Renders through the native context-menu bridge and dispatches
 * through the same mutations the sidebar uses.
 *
 * Unlike the sidebar, settle and snooze here never navigate away: the caller
 * is acting on the thread they are reading, and ChatView's parked-thread
 * banner already offers the way back.
 */
export function useThreadActionMenu(input: {
  readonly threadRef: ScopedThreadRef | null;
  /** Renames in place; the item shows only where the title can be typed over. */
  readonly onStartRename?: (() => void) | undefined;
  readonly onLinkChat?: () => void;
  readonly onOpenLinkedChat?: ((linkId?: string) => void) | undefined;
  readonly onUnlinkChat?: ((linkId?: string) => void) | undefined;
  readonly onLinkSettings?: ((linkId: string) => void) | undefined;
  /** Opens the chat's look dialog; the item shows only when this is given and allowed. */
  readonly onChangeLook?: (() => void) | undefined;
}) {
  const {
    threadRef,
    onStartRename,
    onLinkChat,
    onOpenLinkedChat,
    onUnlinkChat,
    onLinkSettings,
    onChangeLook,
  } = input;
  const terminalHandoff = useTerminalHandoff(threadRef);
  const router = useRouter();
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const logicalProjectKeyByPhysicalKey = useMemo(
    () =>
      buildPhysicalToLogicalProjectKeyMap({
        projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
      }),
    [primaryEnvironmentId, projectGroupingSettings, projects],
  );
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    archiveThread,
    deleteThread,
    markThreadUnread,
  } = useThreadActions();
  const [uiMode] = useUiMode();
  const markChatsRead = useMarkChatsRead();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const handleNewThread = useNewThreadHandler();
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const privateLabel = usePrivacyLabel();
  const { copyToClipboard: copyPathToClipboard } = useCopyToClipboard<{ path: string }>({
    onCopy: ({ path }) => {
      toastManager.add({ type: "success", title: "Path copied", description: path });
    },
    onError: (error) => failureToast("Could not copy path", error),
  });
  const { copyToClipboard: copyBranchToClipboard } = useCopyToClipboard<{ branch: string }>({
    target: "branch name",
    onCopy: ({ branch }) => {
      toastManager.add({ type: "success", title: "Branch copied", description: branch });
    },
    onError: (error) => failureToast("Could not copy branch", error),
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onCopy: ({ threadId }) => {
      toastManager.add({ type: "success", title: "Chat ID copied", description: threadId });
    },
    onError: (error) => failureToast("Could not copy chat ID", error),
  });

  const openMenu = useCallback(
    (position: { x: number; y: number }) => {
      if (threadRef === null) return;
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        // Snapshot at open time — the menu is modal, so state read now is
        // what the user is looking at.
        const thread = readThreadShell(threadRef);
        if (!thread) return;
        const now = new Date();
        const supports = {
          settlement: readEnvironmentSupportsSettlement(threadRef.environmentId),
          autoSettleOptOut: readEnvironmentSupportsAutoSettleOptOut(threadRef.environmentId),
          snooze: readEnvironmentSupportsSnooze(threadRef.environmentId),
          muting:
            thread.lineage.relationshipToParent !== "subagent" &&
            readEnvironmentSupportsNotificationMute(threadRef.environmentId),
          pinning: readEnvironmentSupportsPinning(threadRef.environmentId),
          titleRegeneration: readEnvironmentSupportsTitleRegeneration(threadRef.environmentId),
        };
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const snoozePresets = resolveSnoozePresets(now, timestampFormat);
        const threadProject = projects.find(
          (candidate) =>
            candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
        );
        const isOnSettledShelf = supports.settlement && isChatOnSettledShelf(thread);
        const { unread } = chatReadTargets([thread], uiMode === "discord");
        const allItems = buildThreadActionMenuItems({
          isUnread: unread.length > 0,
          canExport: serverConfigs.get(threadRef.environmentId)?.saveFiles === true,
          canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
          operateRefusal: readOperateRefusal(threadRef.environmentId),
          branch: thread.branch ?? null,
          projectFilter: null,
          hasProject:
            threadProject !== undefined &&
            !isScratchProject(
              threadProject,
              serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot,
            ),
          isPinned: thread.pinnedAt != null,
          isSettled:
            isOnSettledShelf || (supports.settlement && thread.settledOverride === "settled"),
          isOnSettledShelf,
          autoSettleEnabled: thread.autoSettleDisabledAt == null,
          isSnoozed: supports.snooze && effectiveSnoozed(thread, { now: now.toISOString() }),
          isMuted: thread.notificationsMuted === true,
          subagentCount: readSubagentCount(threadRef),
          canMessageSubagents: hasSubagentsToMessage(threadRef),
          isRegeneratingTitle,
          isRunning: !threadRuntimeCanArchive(thread.runtime),
          monitorCount: thread.longRunningWork?.monitorCount ?? 0,
          supports,
          snoozePresets,
        });
        // Rename starts its group, so the line above it goes to the item after it.
        const renameAt = allItems.findIndex((item) => item.id === "rename");
        const items =
          onStartRename !== undefined
            ? allItems
            : allItems.toSpliced(renameAt, 2, {
                ...allItems[renameAt + 1]!,
                separatorBefore: true,
              });
        // Bots on this chat's server, offered while they are on unless this chat is a bot's own.
        const botsView = serverBotsView(serverConfigs.get(threadRef.environmentId));
        const sendToBotItems =
          botsView.active && botForThread(botsView, threadRef.threadId) === undefined
            ? botsView.list.map((bot) => ({
                id: `${SEND_TO_BOT_PREFIX}${bot.id}`,
                label: sendToBotLabel(bot.name),
                icon: "bots",
              }))
            : [];
        const terminalItem = {
          id: "open-terminal" as const,
          label: "Open in Terminal",
          icon: "terminal",
          ...(!terminalHandoff.allowed
            ? { disabled: true, sublabel: "This connection cannot move chats to Terminal." }
            : terminalHandoff.unavailableReason !== null
              ? { disabled: true, sublabel: terminalHandoff.unavailableReason }
              : terminalHandoff.status?.phase !== "here"
                ? { disabled: true, sublabel: "Wait for the chat to return to SSHCode." }
                : {}),
        };
        const capabilities = serverConfigs.get(threadRef.environmentId)?.environment.capabilities;
        const supportsLink = capabilities?.threadLinks === true;
        const remoteSupported = supportsRemoteThreadLinks(capabilities ?? {});
        const linkItems = threadLinkActionMenuItems({
          thread,
          supported: supportsLink,
          remoteSupported,
          // Read the grant only where the server has Link.
          permitted:
            supportsLink &&
            appAtomRegistry.get(
              serverEnvironment.threadLinksCommand.permissionAtom(threadRef.environmentId),
            ),
          localPeerLabel: (peerThreadId) => {
            const peer = readThreadShell({
              environmentId: threadRef.environmentId,
              threadId: peerThreadId,
            });
            return peer === null ? null : privateLabel("Chat", peer.id, peer.title);
          },
        }).filter((item) => {
          if (item.id === "link-chat") return onLinkChat !== undefined;
          if (item.id === "linked-chats") return true;
          const action = parseThreadLinkActionId(item.id);
          if (action?.action === "open") return onOpenLinkedChat !== undefined;
          if (action?.action === "unlink") return onUnlinkChat !== undefined;
          if (action?.action === "settings") return onLinkSettings !== undefined;
          return false;
        });
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              // The same first items as the sidebar row's menu.
              ...chatWindowMenuItems(),
              ...(onChangeLook !== undefined &&
              appAtomRegistry.get(
                threadEnvironment.setAppearance.permissionAtom(threadRef.environmentId),
              )
                ? [{ id: "change-look", label: "Change look…", icon: "palette" }]
                : []),
              ...linkItems,
              ...(terminalHandoff.showAction ? [terminalItem] : []),
              // The live board while one is open, otherwise past pushes, read-only.
              ...(teamBoardOpens(appAtomRegistry.get(teamBoardEnvironment.summaryAtom(threadRef)))
                ? [{ id: "team-board", label: "Team board", icon: "messages-square" }]
                : []),
              // Sending the chat on sits above the chat's own actions.
              ...(botsView.active ? sendToBotItems : []),
              ...(botsView.active && sendToBotItems.length > 0
                ? items.map((item, index) =>
                    index === 0 ? { ...item, separatorBefore: true } : item,
                  )
                : items),
            ],
            position,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (clicked.value === CHAT_WINDOW_MENU_ID) return runChatWindowMenuItem(threadRef);
        const linkAction = parseThreadLinkActionId(clicked.value);
        if (linkAction?.action === "open") {
          return onOpenLinkedChat?.(linkAction.linkId || undefined);
        }
        if (linkAction !== null) {
          if (
            !appAtomRegistry.get(
              serverEnvironment.threadLinksCommand.permissionAtom(threadRef.environmentId),
            )
          )
            return;
          if (linkAction.action === "link-chat") return onLinkChat?.();
          if (linkAction.action === "unlink") return onUnlinkChat?.(linkAction.linkId || undefined);
          return onLinkSettings?.(linkAction.linkId);
        }
        if (clicked.value === "change-look") {
          onChangeLook?.();
          return;
        }
        if (clicked.value === "team-board") {
          openTeamBoardHistory(threadRef);
          return;
        }
        if (clicked.value.startsWith(SEND_TO_BOT_PREFIX)) {
          openSendToBot(
            threadRef.environmentId,
            threadRef.threadId,
            clicked.value.slice(SEND_TO_BOT_PREFIX.length),
          );
          return;
        }
        const action = clicked.value as ThreadActionMenuId;
        if (
          threadActionRequiresOperate(action) &&
          !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
        ) {
          failureToast(
            "Chat action unavailable",
            new Error(readOperateRefusal(threadRef.environmentId)),
          );
          return;
        }
        if (action.startsWith("snooze:")) {
          const preset =
            action === "snooze:custom"
              ? await requestCustomSnooze()
              : snoozePresets.find((candidate) => `snooze:${candidate.id}` === action);
          if (!preset) return;
          const result = await snoozeThread(threadRef, preset.snoozedUntil);
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast("Could not snooze chat", squashAtomCommandFailure(result));
          }
          return;
        }
        const reportFailure = async (
          title: string,
          run: () => Promise<AtomCommandResult<unknown, unknown>>,
        ) => {
          const result = await run();
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            failureToast(title, squashAtomCommandFailure(result));
          }
        };
        switch (action) {
          case "all-subagents":
            void router.navigate({
              to: "/team/$leadEnvironmentId/$leadThreadId",
              params: {
                leadEnvironmentId: threadRef.environmentId,
                leadThreadId: threadRef.threadId,
              },
            });
            return;
          case "message-subagents":
            openBroadcast(threadRef);
            return;
          case "open-terminal":
            await terminalHandoff.open();
            return;
          case "project-settings": {
            const project = projects.find(
              (candidate) =>
                candidate.environmentId === thread.environmentId &&
                candidate.id === thread.projectId,
            );
            if (!project) return;
            const projectKey =
              logicalProjectKeyByPhysicalKey.get(derivePhysicalProjectKey(project)) ??
              deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
            void router.navigate({
              to: "/projects/$projectKey",
              params: { projectKey },
            });
            return;
          }
          case "new-thread-on-branch": {
            // Explicit branch carry-over: reuse the thread's worktree when it
            // has one, otherwise its branch on the local checkout.
            const result = await settlePromise(() =>
              handleNewThread(scopeProjectRef(threadRef.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              failureToast("Could not create chat", squashAtomCommandFailure(result));
            }
            return;
          }
          case "settle":
            if (settleAndAdvance(threadRef)) return;
            await reportFailure("Could not settle chat", () => settleThread(threadRef));
            return;
          case "unsettle":
            await reportFailure("Could not un-settle chat", () => unsettleThread(threadRef));
            return;
          case "unsnooze":
            await reportFailure("Could not wake chat", () => unsnoozeThread(threadRef));
            return;
          case "pin":
            await reportFailure("Could not pin chat", () => pinThread(threadRef));
            return;
          case "unpin": {
            await reportFailure("Could not unpin chat", () => confirmAndUnpinThread(threadRef));
            return;
          }
          case "auto-settle:enabled":
          case "auto-settle:disabled":
            await reportFailure("Could not update auto-settle", () =>
              setThreadAutoSettle(threadRef, action === "auto-settle:enabled"),
            );
            return;
          case "mute-notifications":
          case "unmute-notifications": {
            const mute = action === "mute-notifications";
            await reportFailure(
              mute ? "Could not mute notifications" : "Could not unmute notifications",
              () =>
                updateThreadMetadata({
                  environmentId: threadRef.environmentId,
                  input: { threadId: threadRef.threadId, notificationsMuted: mute },
                }),
            );
            return;
          }
          case "rename":
            onStartRename?.();
            return;
          case "regenerate-title":
            if (isRegeneratingTitle) return;
            await reportFailure("Could not regenerate chat title", () =>
              updateThreadMetadata({
                environmentId: threadRef.environmentId,
                input: { threadId: threadRef.threadId, regenerateTitle: true },
              }),
            );
            return;
          case "mark-read":
            await markChatsRead(unread);
            return;
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path": {
            const workspacePath = thread.worktreePath ?? threadProject?.workspaceRoot;
            if (!workspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Path unavailable",
                  description: "This chat does not have a workspace path to copy.",
                }),
              );
              return;
            }
            copyPathToClipboard(workspacePath, { path: workspacePath });
            return;
          }
          case "copy-branch":
            if (thread.branch) {
              copyBranchToClipboard(thread.branch, { branch: thread.branch });
            }
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "export-markdown":
          case "export-json":
            return exportChat(threadRef, action);
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  archiveActionLabel(
                    `Archive chat "${privateLabel("Chat", thread.id, thread.title)}"`,
                    thread.longRunningWork?.monitorCount,
                  ) + "?",
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              failureToast(
                didArchive
                  ? "The chat was archived, but the next one could not be opened"
                  : "Could not archive chat",
                squashAtomCommandFailure(result),
              );
            }
            return;
          }
          case "delete": {
            if (confirmThreadDelete) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  chatDeletionQuestion(privateLabel("Chat", thread.id, thread.title), thread),
                  { variant: "destructive" },
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            const deleted = await deleteThread(threadRef);
            if (
              deleted._tag === "Failure" &&
              !isAtomCommandInterrupted(deleted) &&
              // A failure with the thread already gone is worktree cleanup
              // failing after a successful delete — deleteThread has toasted
              // that itself, and "Failed to delete thread" would be a lie.
              readThreadShell(threadRef) !== null
            ) {
              failureToast("Could not delete chat", squashAtomCommandFailure(deleted));
            }
            return;
          }
          default:
            return;
        }
      })();
    },
    [
      terminalHandoff,
      archiveThread,
      confirmThreadArchive,
      confirmThreadDelete,
      confirmAndUnpinThread,
      copyBranchToClipboard,
      copyPathToClipboard,
      copyThreadIdToClipboard,
      deleteThread,
      handleNewThread,
      logicalProjectKeyByPhysicalKey,
      markChatsRead,
      uiMode,
      markThreadUnread,
      onStartRename,
      onLinkChat,
      onOpenLinkedChat,
      onUnlinkChat,
      onLinkSettings,
      onChangeLook,
      pinThread,
      privateLabel,
      projectGroupingSettings,
      projects,
      router,
      serverConfigs,
      setThreadAutoSettle,
      settleThread,
      snoozeThread,
      threadRef,
      timestampFormat,
      unsettleThread,
      unsnoozeThread,
      updateThreadMetadata,
    ],
  );

  const closeMenu = useCallback(() => {
    void readLocalApi()?.contextMenu.close();
  }, []);

  return { openMenu, closeMenu };
}
