import { ChatTools } from "./ChatTools";
import { linkedChatRef, LinkChatDialog, useUnlinkChat } from "./LinkChatDialog";
import {
  linkedChatsSummary,
  linkDirectionNote,
  remoteLinkFolderAccess,
  remoteLinkPeerName,
  remoteLinkRowLabel,
  standingLinkEntries,
  supportsRemoteThreadLinks,
  threadLinkEntries,
  threadLinkEntryById,
} from "@t3tools/client-runtime/thread-links";
import { useOpenChatBeside } from "../../hooks/useOpenChatBeside";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { resolveRenameCommit } from "../../lib/renameCommit";
import { renameOrOfferAgain } from "../../lib/renameFailedToast";
import { DiscordMemberList } from "../discord/DiscordMemberList";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { CasualVoiceControl } from "../discord/CasualVoiceControl";
import { ComputerUseStatus } from "../computer-use/ComputerUseStatus";
import { PinnedMessagesControl } from "./PinnedMessagesControl";
import { SubagentChatState } from "./SubagentChatState";
import { SubagentStepper } from "./SubagentStepper";
import {
  AuthOrchestrationOperateScope,
  type CommandId,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { CHECKING_CONNECTION } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  ChevronDownIcon,
  FolderIcon,
  HashIcon,
  UsersIcon,
  SearchIcon,
  ImagesIcon,
  CornerUpLeftIcon,
  Link2Icon,
} from "lucide-react";
import { fileBasename } from "@t3tools/shared/path";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { isTrailingDoubleClick } from "../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useThreadActionMenu } from "~/hooks/useThreadActionMenu";
import { readLocalApi } from "~/localApi";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { selectFromStart } from "../../lib/selectFromStart";
import { useUiMode } from "../../hooks/useTheme";
import { useEnvironment } from "../../state/environments";
import {
  useLinkedThreadShell,
  useLinkSourceShell,
  useServerConfigs,
  useThreadShell,
} from "../../state/entities";
import { requestThreadFindOpen } from "./threadFindActionBus";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import * as Schema from "effect/Schema";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { WorkflowRunCrumb } from "../workflows/WorkflowRunCrumb";
import { RemoteLinkSettingsDialog } from "./RemoteLinkSettingsDialog";
import { ChatLookDialogFor } from "../sessionAura/ChatLookDialogFor";

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadId: ThreadId;
  activeThreadTitle: string;
  checkingConnection?: boolean;
  /** Drafts have no server thread yet, so the title carries no action menu. */
  isServerThread: boolean;
  movedAway?: boolean;
  /** Null for threads without a project, which lead with nothing or their folder. */
  activeProject: EnvironmentProject | null;
  /** The folder a thread without a project was started in, if the user picked one. */
  activeFolderPath?: string | null | undefined;
  parentThreadLink: (ScopedThreadRef & { title: string }) | null;
  onOpenThread: (threadId: ThreadId) => void;
  rightPanelOpen: boolean;
  membersPanelUnavailable?: boolean;
  /** The side chat's button joins the panel toggles, so the title leaves room for four. */
  sideChatControlShown: boolean;
  /** In a split pane the pane's own controls follow and leave the room for the window's buttons. */
  inSplitPane?: boolean;
  onNewThreadInProject: () => void;
  onOpenMedia?: (() => void) | undefined;
  onOpenProjectSettings?: (() => void) | undefined;
}

// How long a click on the thread title waits before opening the action menu,
// so a double-click-to-rename can cancel it first. Only the native desktop
// menu needs this: it swallows input while open, so the wait must cover the
// OS double-click interval. The browser fallback menu keeps seeing DOM
// events (the second click dismisses it and dblclick still fires), so it
// opens immediately.
const TITLE_MENU_OPEN_DELAY_MS = 500;

/** The parent chat's name in the header. A right-click opens the parent's menu, not this chat's. */
function ParentChatButton({
  environmentId,
  threadId,
  ...props
}: ComponentProps<"button"> & {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const { openMenu } = useThreadActionMenu({ threadRef });
  return (
    <button
      {...props}
      type="button"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openMenu({ x: event.clientX, y: event.clientY });
      }}
    />
  );
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadId,
  activeThreadTitle,
  checkingConnection,
  isServerThread,
  movedAway = false,
  activeProject,
  activeFolderPath = null,
  parentThreadLink,
  onOpenThread,
  rightPanelOpen,
  membersPanelUnavailable = false,
  sideChatControlShown,
  inSplitPane = false,
  onNewThreadInProject,
  onOpenMedia,
  onOpenProjectSettings,
}: ChatHeaderProps) {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const parentTitle = parentThreadLink
    ? privateLabel("Chat", parentThreadLink.threadId, parentThreadLink.title)
    : "";
  const [uiMode] = useUiMode();
  const environment = useEnvironment(uiMode === "discord" ? activeThreadEnvironmentId : null);
  const serverConfigs = useServerConfigs();
  const [linkDialogFor, setLinkDialogFor] = useState<ThreadId | null>(null);
  const [settingsLinkId, setSettingsLinkId] = useState<CommandId | null>(null);
  const [lookDialogFor, setLookDialogFor] = useState<ThreadId | null>(null);
  const scope = isServerThread ? scopeThreadRef(activeThreadEnvironmentId, activeThreadId) : null;
  const headerShell = useThreadShell(
    uiMode === "discord" || linkDialogFor === activeThreadId ? scope : null,
  );
  const linkSourceShell = useLinkSourceShell(scope);
  const headerThread = headerShell ?? linkSourceShell;
  const [membersOpen, setMembersOpen] = useLocalStorage(
    "t3code:discord:members-open:v1",
    true,
    Schema.Boolean,
  );
  // Matches ChatView: the member list column sits under the window's panel toggles.
  const memberListFits = useMediaQuery("(min-width: 1200px)") && !membersPanelUnavailable;
  const [membersDialogOpen, setMembersDialogOpen] = useState(false);
  const memberListShown = memberListFits && membersOpen;
  const activeProjectName = activeProject
    ? privateLabel("Project", activeProject.id, activeProject.title)
    : undefined;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const interfaceFont = useClientSettings((settings) => settings.fontFamilySans);
  const casualVoice = useClientSettings((settings) => settings.casualVoice);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const breadcrumbContainerRef = useRef<HTMLDivElement>(null);
  const [collapseParentTitle, setCollapseParentTitle] = useState(false);
  const activeThreadRef = useMemo(
    () => scopeThreadRef(activeThreadEnvironmentId, activeThreadId),
    [activeThreadEnvironmentId, activeThreadId],
  );
  const canOperateThread = useEnvironmentScope(
    activeThreadEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  // Inline rename, keyed by thread: navigating away drops an in-progress
  // rename instead of committing stale text. Cleared on thread change (not
  // just hidden) so returning to the thread doesn't revive the old draft.
  const [renaming, setRenaming] = useState<{
    threadId: ThreadId;
    environmentId: EnvironmentId;
    title: string;
  } | null>(null);
  if (
    renaming !== null &&
    (renaming.threadId !== activeThreadId ||
      renaming.environmentId !== activeThreadEnvironmentId ||
      !canOperateThread ||
      privacy)
  ) {
    setRenaming(null);
  }
  const renamingTitle =
    canOperateThread &&
    renaming?.threadId === activeThreadId &&
    renaming.environmentId === activeThreadEnvironmentId
      ? renaming.title
      : null;
  // Leaving rename swaps the input back for the title, which needs a fresh fit.
  const isRenamingTitle = renamingTitle !== null;
  useEffect(() => {
    const list = breadcrumbContainerRef.current?.querySelector("ol");
    if (!list || !parentThreadLink) return;
    // Measure the untruncated labels, including a collapsed parent's hidden
    // text, so expanding and collapsing never change the fit calculation.
    // Width-capped labels (the project) never grow, so their overflow is skipped.
    const measure = () => {
      const gap = Number.parseFloat(getComputedStyle(list).columnGap) || 0;
      const width = Array.from(list.children).reduce(
        (total, item) => {
          const label = item.querySelector('[data-slot="workspace-breadcrumb-text"]');
          const ellipsis = item.querySelector("[data-parent-breadcrumb-ellipsis]");
          const beside = Array.from(
            item.querySelectorAll("[data-subagent-chat-state], [data-subagent-steps]"),
            (element) => element.getBoundingClientRect().width,
          ).reduce((sum, own) => sum + (own === 0 ? 0 : own + gap), 0);
          return (
            total +
            (item.firstElementChild?.getBoundingClientRect().width ?? 0) +
            beside +
            (label && getComputedStyle(label).maxWidth === "none"
              ? label.scrollWidth - label.clientWidth
              : 0) -
            (ellipsis?.getBoundingClientRect().width ?? 0)
          );
        },
        gap * (list.children.length - 1),
      );
      setCollapseParentTitle(width > list.clientWidth);
    };
    measure();
    const frame = requestAnimationFrame(measure);
    document.fonts.addEventListener("loadingdone", measure);
    const stopObserving = observeResize(list, measure);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts.removeEventListener("loadingdone", measure);
      stopObserving();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Text, font and rename changes can alter the measured content without resizing the list.
  }, [activeProjectName, activeThreadTitle, parentThreadLink, interfaceFont, isRenamingTitle]);
  const renameCommittedRef = useRef(false);
  const startRename = useCallback(() => {
    if (
      privacy ||
      !isServerThread ||
      !readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)
    )
      return;
    renameCommittedRef.current = false;
    setRenaming({
      environmentId: activeThreadEnvironmentId,
      threadId: activeThreadId,
      title: activeThreadTitle,
    });
  }, [activeThreadEnvironmentId, activeThreadId, activeThreadTitle, isServerThread, privacy]);
  const commitRename = useCallback(
    (title: string) => {
      setRenaming(null);
      if (!readEnvironmentScope(activeThreadEnvironmentId, AuthOrchestrationOperateScope)) return;
      const resolution = resolveRenameCommit({
        title,
        originalTitle: activeThreadTitle,
        ...(renaming ? { startTitle: renaming.title } : {}),
      });
      if (resolution.action === "reject-empty") {
        toastManager.add({ type: "warning", title: "Chat title cannot be empty" });
        return;
      }
      if (resolution.action === "noop") return;
      void renameOrOfferAgain(updateThreadMetadata, {
        environmentId: activeThreadEnvironmentId,
        input: {
          threadId: activeThreadId,
          title: resolution.title,
          expectedTitle: renaming?.title ?? activeThreadTitle,
        },
      });
    },
    [activeThreadEnvironmentId, activeThreadId, activeThreadTitle, renaming, updateThreadMetadata],
  );
  const peerRef = linkedChatRef(activeThreadRef, headerThread);
  const peer = useLinkedThreadShell(peerRef);
  const openBeside = useOpenChatBeside();
  const unlink = useUnlinkChat();
  const openLinkedChat = (linkId?: string) => {
    const entry =
      linkId === undefined
        ? threadLinkEntries(headerThread).find((candidate) => candidate.kind === "local")
        : threadLinkEntryById(headerThread, linkId);
    if (entry?.kind !== "local") return;
    void openBeside(
      { environmentId: activeThreadEnvironmentId, threadId: entry.peerThreadId },
      activeThreadRef,
    );
  };
  const unlinkChat = (linkId?: string) => {
    const entry =
      linkId === undefined
        ? threadLinkEntries(headerThread)[0]
        : threadLinkEntryById(headerThread, linkId);
    if (entry !== undefined) unlink(activeThreadRef, entry.link.id);
  };
  const { openMenu, closeMenu } = useThreadActionMenu({
    threadRef: isServerThread ? activeThreadRef : null,
    onStartRename: startRename,
    onLinkChat: () => setLinkDialogFor(activeThreadId),
    onOpenLinkedChat: openLinkedChat,
    onUnlinkChat: unlinkChat,
    onLinkSettings: (linkId) => setSettingsLinkId(linkId as CommandId),
    onChangeLook: () => setLookDialogFor(activeThreadId),
  });
  // Declared after the rename callbacks: linkDirectionNote below takes it, and the React Compiler
  // would otherwise widen its range over those callbacks and skip compiling ChatHeader.
  const displayThreadTitle = privateLabel("Chat", activeThreadId, activeThreadTitle);
  const peerTitle = peer === null ? null : privateLabel("Chat", peer.id, peer.title);
  const direction =
    headerThread && peer && peerTitle
      ? linkDirectionNote(headerThread, peer, displayThreadTitle, peerTitle)
      : null;
  const remoteSupported = supportsRemoteThreadLinks(
    serverConfigs.get(activeThreadEnvironmentId)?.environment.capabilities ?? {},
  );
  const allLinkEntries = threadLinkEntries(headerThread);
  const linkEntries = standingLinkEntries(
    remoteSupported ? allLinkEntries : allLinkEntries.filter((entry) => entry.kind === "local"),
  );
  const firstLink = linkEntries[0];
  const firstRemote = firstLink?.kind === "remote" ? firstLink.remote : undefined;
  const firstLinkName =
    firstLink === undefined
      ? null
      : firstLink.kind === "remote"
        ? privateLabel("Chat", firstLink.link.id, remoteLinkPeerName(firstLink.remote))
        : peerTitle;
  const remoteOfflineText =
    firstRemote?.offlineSince == null
      ? null
      : `“${firstLinkName}” · offline since ${formatDayAwareTimestamp(firstRemote.offlineSince, timestampFormat)}`;
  const linkedSummary =
    linkEntries.length === 1 && firstLink?.kind === "remote"
      ? `${firstRemote === undefined ? null : remoteLinkRowLabel(firstRemote, remoteOfflineText)}${firstRemote?.state === "active" ? ` · Their folder: ${remoteLinkFolderAccess(firstRemote.peerFolder)}` : ""}`
      : linkedChatsSummary(firstLinkName, linkEntries.length);
  const linkedChatHint =
    firstLink?.kind === "local" && firstLinkName !== null
      ? `Linked with “${firstLinkName}”. Click to open it beside this chat.`
      : linkedSummary;
  const linkedChatControl =
    linkedSummary === null || firstLink === undefined ? null : (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              data-abandons-rename
              onClick={(event) => {
                if (firstLink.kind === "local") openLinkedChat(firstLink.link.id);
                else if (linkEntries.length === 1) setSettingsLinkId(firstLink.link.id);
                else {
                  // Several links: the chat's menu lists them.
                  const { left, bottom } = event.currentTarget.getBoundingClientRect();
                  openMenu({ x: left, y: bottom + 4 });
                }
              }}
              aria-label={linkedChatHint ?? undefined}
              className="inline-flex min-w-0 max-w-[45%] shrink items-center gap-1 whitespace-nowrap rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-ring"
            />
          }
        >
          <Link2Icon aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{linkedSummary}</span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {linkedChatHint}
          {direction && <div>{direction}</div>}
        </TooltipPopup>
      </Tooltip>
    );
  const chatTools =
    isServerThread && serverConfigs.get(activeThreadEnvironmentId)?.mcpServerSettings ? (
      <ChatTools
        key={activeThreadId}
        environmentId={activeThreadEnvironmentId}
        threadId={activeThreadId}
      />
    ) : null;
  // The header's menu dialogs (link a chat, change its look), placed once per layout.
  const linkDialog = (
    <>
      {linkDialogFor === activeThreadId && headerThread ? (
        <LinkChatDialog
          key={activeThreadId}
          source={headerThread}
          onClose={() => setLinkDialogFor(null)}
        />
      ) : null}
      {lookDialogFor === activeThreadId ? (
        <ChatLookDialogFor
          key={activeThreadId}
          threadRef={activeThreadRef}
          onClose={() => setLookDialogFor(null)}
        />
      ) : null}
    </>
  );
  const linkSettingsDialog = remoteSupported ? (
    <RemoteLinkSettingsDialog
      environmentId={activeThreadEnvironmentId}
      threadId={activeThreadId}
      linkId={settingsLinkId}
      open={settingsLinkId !== null}
      onOpenChange={(open) => {
        if (!open) setSettingsLinkId(null);
      }}
    />
  ) : null;
  const titleButtonRef = useRef<HTMLButtonElement | null>(null);
  // Enter and Escape remove the focused input. A click or Tab already chose where to go.
  useEffect(() => {
    if (isRenamingTitle || !renameCommittedRef.current) return;
    renameCommittedRef.current = false;
    if (document.activeElement === document.body)
      titleButtonRef.current?.focus({ preventScroll: true });
  }, [isRenamingTitle]);
  const titleMenuTimerRef = useRef<number | null>(null);
  const cancelPendingTitleMenu = useCallback(() => {
    if (titleMenuTimerRef.current === null) return;
    clearTimeout(titleMenuTimerRef.current);
    titleMenuTimerRef.current = null;
  }, []);
  // Drop a pending menu-open when the thread changes or the header unmounts,
  // so it can never fire for a thread the user already left.
  useEffect(
    () => () => {
      cancelPendingTitleMenu();
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each thread change must run the cleanup even if the header stays mounted.
    [activeThreadEnvironmentId, activeThreadId, cancelPendingTitleMenu],
  );
  const openTitleMenuNow = useCallback(() => {
    cancelPendingTitleMenu();
    const rect = titleButtonRef.current?.getBoundingClientRect();
    if (!rect) return;
    openMenu({ x: rect.left, y: rect.bottom + 4 });
  }, [cancelPendingTitleMenu, openMenu]);
  const openMenuFromTitle = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      // The trailing click of a double-click belongs to rename, not the menu.
      if (isTrailingDoubleClick(event.detail)) return;
      // Keyboard activation and the explicit chevron affordance can never be
      // the first half of a double-click, so they open without waiting.
      const clickedChevron =
        (event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null;
      if (event.detail === 0 || clickedChevron || window.desktopBridge === undefined) {
        openTitleMenuNow();
        return;
      }
      // Stay pending long enough for dblclick to cancel the open before the
      // native menu appears and swallows the second click.
      cancelPendingTitleMenu();
      titleMenuTimerRef.current = window.setTimeout(() => {
        titleMenuTimerRef.current = null;
        openTitleMenuNow();
      }, TITLE_MENU_OPEN_DELAY_MS);
    },
    [cancelPendingTitleMenu, openTitleMenuNow],
  );
  const handleTitleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // The chevron is the explicit menu affordance; only the title text renames.
      if ((event.target as HTMLElement).closest("[data-thread-title-chevron]") !== null) return;
      cancelPendingTitleMenu();
      closeMenu();
      startRename();
    },
    [cancelPendingTitleMenu, closeMenu, startRename],
  );
  const handleHeaderContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      if (renamingTitle !== null) return;
      if (!isServerThread && onOpenProjectSettings === undefined) return;
      cancelPendingTitleMenu();
      event.preventDefault();
      if (!isServerThread) {
        const api = readLocalApi();
        if (!api) return;
        void api.contextMenu
          .show([{ id: "project-settings", label: "Project settings", icon: "settings" }], {
            x: event.clientX,
            y: event.clientY,
          })
          .then((action) => {
            if (action === "project-settings") onOpenProjectSettings?.();
          });
        return;
      }
      openMenu({ x: event.clientX, y: event.clientY });
    },
    [cancelPendingTitleMenu, isServerThread, onOpenProjectSettings, openMenu, renamingTitle],
  );
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      if (event.key === "Enter") {
        renameCommittedRef.current = true;
        commitRename(event.currentTarget.value);
      } else if (event.key === "Escape") {
        renameCommittedRef.current = true;
        setRenaming(null);
      }
    },
    [commitRename],
  );
  if (uiMode === "discord") {
    return (
      <div className="dc-chat-heading" onContextMenu={handleHeaderContextMenu}>
        {parentThreadLink ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <ParentChatButton
                  environmentId={parentThreadLink.environmentId}
                  threadId={parentThreadLink.threadId}
                  className="dc-icon-button"
                  aria-label={`Back to ${parentTitle}`}
                  onClick={() => onOpenThread(parentThreadLink.threadId)}
                />
              }
            >
              <CornerUpLeftIcon size={20} />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{parentTitle}</TooltipPopup>
          </Tooltip>
        ) : (
          <HashIcon size={24} />
        )}
        {renamingTitle !== null ? (
          <input
            autoFocus
            aria-label="Chat title"
            defaultValue={renamingTitle}
            onBlur={(event) => {
              if (!renameCommittedRef.current) commitRename(event.currentTarget.value);
            }}
            onKeyDown={handleRenameKeyDown}
            onFocus={(event) => selectFromStart(event.currentTarget)}
            className="min-w-0 flex-1 bg-transparent outline-none"
          />
        ) : movedAway ? (
          <div className="dc-chat-title">
            <h1>{displayThreadTitle}</h1>
          </div>
        ) : (
          <button
            type="button"
            ref={titleButtonRef}
            className="dc-chat-title"
            onClick={isServerThread ? openMenuFromTitle : undefined}
            onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
            onBlur={cancelPendingTitleMenu}
            aria-label={`Chat actions for ${displayThreadTitle}`}
          >
            <h1>{displayThreadTitle}</h1>
          </button>
        )}
        {linkedChatControl}
        {linkDialog}
        {linkSettingsDialog}
        {parentThreadLink ? (
          <SubagentStepper
            environmentId={activeThreadEnvironmentId}
            threadId={activeThreadId}
            resultsOnly
          />
        ) : null}
        {activeProject ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="dc-icon-button"
                  aria-label={`New chat in ${activeProjectName}`}
                  onClick={onNewThreadInProject}
                />
              }
            >
              <FolderIcon size={18} />
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {privacy ? "Hidden workspace path" : activeProject.workspaceRoot}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {casualVoice ? (
          <CasualVoiceControl environmentId={activeThreadEnvironmentId} threadId={activeThreadId} />
        ) : null}
        <Tooltip>
          <TooltipTrigger render={<span className="dc-chat-topic" />}>
            {checkingConnection
              ? CHECKING_CONNECTION
              : [
                  environment
                    ? privateLabel("Computer", environment.environmentId, environment.label)
                    : null,
                  privacy ? null : headerThread?.branch,
                  headerThread?.modelSelection.model,
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </TooltipTrigger>
          <TooltipPopup side="bottom">
            {privacy
              ? "Details hidden"
              : (activeFolderPath ?? activeProjectCwd ?? environment?.label ?? "Chat")}
          </TooltipPopup>
        </Tooltip>
        <span
          className="dc-header-actions"
          style={{
            // The window buttons grow with the interface font size.
            marginRight: rightPanelOpen
              ? "2.5rem"
              : memberListShown || inSplitPane
                ? "0.5rem"
                : sideChatControlShown
                  ? "8rem"
                  : "6rem",
          }}
        >
          <ComputerUseStatus
            discord
            environmentId={activeThreadEnvironmentId}
            threadId={activeThreadId}
          />
          {isServerThread ? (
            <PinnedMessagesControl
              discord
              environmentId={activeThreadEnvironmentId}
              threadId={activeThreadId}
            />
          ) : null}
          {onOpenMedia ? (
            <button
              type="button"
              className="dc-icon-button [-webkit-app-region:no-drag]"
              aria-label="Media"
              onClick={onOpenMedia}
            >
              <ImagesIcon size={20} />
            </button>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="dc-icon-button"
                  aria-label="Find in chat"
                  onClick={() => requestThreadFindOpen()}
                />
              }
            >
              <SearchIcon size={20} />
            </TooltipTrigger>
            <TooltipPopup side="bottom">Find in chat</TooltipPopup>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  className="dc-icon-button dc-members-toggle"
                  aria-label="Toggle member list"
                  aria-pressed={memberListFits ? membersOpen : membersDialogOpen}
                  onClick={() =>
                    memberListFits ? setMembersOpen(!membersOpen) : setMembersDialogOpen(true)
                  }
                />
              }
            >
              <UsersIcon size={22} />
            </TooltipTrigger>
            <TooltipPopup side="bottom">Member list</TooltipPopup>
          </Tooltip>
        </span>
        {!memberListFits && membersDialogOpen ? (
          <Dialog open onOpenChange={setMembersDialogOpen}>
            <DialogPopup className="max-w-sm">
              <DialogHeader>
                <DialogTitle>Members</DialogTitle>
              </DialogHeader>
              <DiscordMemberList
                dialog
                threadRef={activeThreadRef}
                onOpenThread={(ref) => {
                  setMembersDialogOpen(false);
                  onOpenThread(ref.threadId);
                }}
              />
            </DialogPopup>
          </Dialog>
        ) : null}
      </div>
    );
  }
  return (
    <div
      ref={breadcrumbContainerRef}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2 sm:gap-3",
        // A split pane's own buttons follow and leave the room themselves. The panel buttons
        // this leaves room for are wider in a narrow window.
        inSplitPane
          ? "pr-2"
          : rightPanelOpen
            ? "pr-10"
            : sideChatControlShown
              ? "pr-32 max-sm:pr-38"
              : "pr-24 max-sm:pr-29",
      )}
      onContextMenu={handleHeaderContextMenu}
    >
      <WorkspaceBreadcrumb
        ariaLabel="Chat breadcrumb"
        className={cn(
          "@container/trail group/trail flex-1 overflow-clip [overflow-clip-margin:2px]",
          // The steps can use a second line. Measure the space left after the panel buttons.
          "@max-[45rem]/trail:[&>ol:has([data-result-steps])]:relative @min-[3.75rem]/trail:@max-[45rem]/trail:[&>ol:has([data-result-steps])]:pb-6",
          "@max-[11rem]/trail:[&>ol:has([data-result-steps])]:gap-1 @max-[6rem]/trail:[&>ol:has([data-result-steps])]:gap-0.5",
          "@max-[3.75rem]/trail:[&>ol:has([data-result-steps])]:flex-wrap @max-[3.75rem]/trail:[&>ol:has([data-result-steps])>li:last-child]:basis-full",
        )}
      >
        {/* The project always leads the header: knowing which project a
            thread lives in is priority zero, and the thread title alone
            doesn't answer it. */}
        {activeProject ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              <Tooltip>
                <TooltipTrigger
                  render={
                    onNewThreadInProject ? (
                      <button
                        type="button"
                        aria-label={`New chat in ${activeProjectName}`}
                        onClick={onNewThreadInProject}
                        data-abandons-rename
                        className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    ) : (
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground" />
                    )
                  }
                >
                  <ProjectFavicon project={activeProject} className="size-3.5" />
                  {/* A split pane and a narrow header keep the icon and give the name's room
                      to the title. */}
                  {inSplitPane ? (
                    <span className="sr-only">{activeProjectName}</span>
                  ) : (
                    <WorkspaceBreadcrumbText className="max-w-40 @max-sm/trail:sr-only group-has-data-result-steps/trail:max-w-[min(10rem,12cqi)]">
                      {activeProjectName}
                    </WorkspaceBreadcrumbText>
                  )}
                </TooltipTrigger>
                <TooltipPopup side="top">New chat in {activeProjectName}</TooltipPopup>
              </Tooltip>
            </WorkspaceBreadcrumbItem>
            {inSplitPane ? null : (
              <WorkspaceBreadcrumbSeparator className="@max-sm/trail:hidden">
                <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbSeparator>
            )}
          </>
        ) : activeFolderPath ? (
          <>
            <WorkspaceBreadcrumbItem className="shrink">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-muted-foreground" />
                  }
                >
                  <FolderIcon aria-hidden className="size-3.5 shrink-0" />
                  {inSplitPane ? (
                    <span className="sr-only">
                      {privateLabel("Folder", activeFolderPath, fileBasename(activeFolderPath))}
                    </span>
                  ) : (
                    <WorkspaceBreadcrumbText className="max-w-40 @max-sm/trail:sr-only group-has-data-result-steps/trail:max-w-[min(10rem,12cqi)]">
                      {privateLabel("Folder", activeFolderPath, fileBasename(activeFolderPath))}
                    </WorkspaceBreadcrumbText>
                  )}
                </TooltipTrigger>
                <TooltipPopup side="top">
                  {privacy ? "Hidden workspace path" : activeFolderPath}
                </TooltipPopup>
              </Tooltip>
            </WorkspaceBreadcrumbItem>
            {inSplitPane ? null : (
              <WorkspaceBreadcrumbSeparator className="@max-sm/trail:hidden">
                <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
              </WorkspaceBreadcrumbSeparator>
            )}
          </>
        ) : null}
        <WorkflowRunCrumb environmentId={activeThreadEnvironmentId} threadId={activeThreadId} />
        {parentThreadLink ? (
          <>
            <WorkspaceBreadcrumbItem>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <ParentChatButton
                      environmentId={parentThreadLink.environmentId}
                      threadId={parentThreadLink.threadId}
                      aria-label={`Open parent chat: ${parentTitle}`}
                      onClick={() => onOpenThread(parentThreadLink.threadId)}
                      data-abandons-rename
                      className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                >
                  <WorkspaceBreadcrumbText
                    aria-hidden
                    className={collapseParentTitle ? "w-0" : undefined}
                  >
                    {parentTitle}
                  </WorkspaceBreadcrumbText>
                  {collapseParentTitle ? (
                    <span aria-hidden data-parent-breadcrumb-ellipsis>
                      …
                    </span>
                  ) : null}
                </TooltipTrigger>
                <TooltipPopup side="top">{parentTitle}</TooltipPopup>
              </Tooltip>
            </WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator className="@max-[11rem]/trail:hidden">
              <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
            </WorkspaceBreadcrumbSeparator>
          </>
        ) : null}
        <WorkspaceBreadcrumbItem
          current
          className={cn(
            "min-w-10 flex-1 @max-[6rem]/trail:min-w-0",
            (linkedChatControl || parentThreadLink) && "gap-2 whitespace-nowrap",
          )}
        >
          {renamingTitle !== null ? (
            <input
              autoFocus
              aria-label="Chat title"
              className="min-w-0 flex-1 rounded-sm bg-transparent text-sm font-medium text-foreground outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
              defaultValue={renamingTitle}
              onBlur={(event) => {
                if (renameCommittedRef.current) return;
                // Leaving by a breadcrumb button abandons an unfinished title;
                // every other blur saves it.
                if (
                  event.relatedTarget instanceof HTMLElement &&
                  event.relatedTarget.closest("[data-abandons-rename]")
                ) {
                  setRenaming(null);
                  return;
                }
                commitRename(event.currentTarget.value);
              }}
              onFocus={(event) => selectFromStart(event.currentTarget)}
              onKeyDown={handleRenameKeyDown}
            />
          ) : isServerThread && !movedAway ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    ref={titleButtonRef}
                    type="button"
                    aria-label={`Chat actions for ${displayThreadTitle}`}
                    aria-haspopup="menu"
                    onClick={openMenuFromTitle}
                    onDoubleClick={canOperateThread ? handleTitleDoubleClick : undefined}
                    onBlur={cancelPendingTitleMenu}
                    className="group/thread-title inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                <h1 className="min-w-0">
                  <WorkspaceBreadcrumbText>{displayThreadTitle}</WorkspaceBreadcrumbText>
                </h1>
                <ChevronDownIcon
                  aria-hidden
                  data-thread-title-chevron
                  className="@max-[11rem]/trail:hidden size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/thread-title:opacity-100 group-focus-visible/thread-title:opacity-100"
                />
              </TooltipTrigger>
              <TooltipPopup side="top">{displayThreadTitle}</TooltipPopup>
            </Tooltip>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={<h1 aria-label={displayThreadTitle} className="min-w-0 flex-1" />}
              >
                <WorkspaceBreadcrumbText>{displayThreadTitle}</WorkspaceBreadcrumbText>
              </TooltipTrigger>
              <TooltipPopup side="top">{displayThreadTitle}</TooltipPopup>
            </Tooltip>
          )}
          {checkingConnection ? (
            <span
              role="status"
              className="ml-2 max-w-1/2 shrink-0 truncate text-xs text-muted-foreground"
            >
              {CHECKING_CONNECTION}
            </span>
          ) : null}
          {linkedChatControl}
          {parentThreadLink ? (
            <SubagentStepper environmentId={activeThreadEnvironmentId} threadId={activeThreadId}>
              <SubagentChatState
                environmentId={activeThreadEnvironmentId}
                threadId={activeThreadId}
              />
            </SubagentStepper>
          ) : null}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      {linkDialog}
      {linkSettingsDialog}
      {casualVoice ? (
        <CasualVoiceControl
          plain
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
        />
      ) : null}
      {chatTools}
      <ComputerUseStatus environmentId={activeThreadEnvironmentId} threadId={activeThreadId} />
      {isServerThread ? (
        <PinnedMessagesControl
          environmentId={activeThreadEnvironmentId}
          threadId={activeThreadId}
        />
      ) : null}
      {onOpenMedia ? (
        <span className="[-webkit-app-region:no-drag]">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Media"
            title="Media"
            onClick={onOpenMedia}
          >
            <ImagesIcon />
          </Button>
        </span>
      ) : null}
    </div>
  );
});
