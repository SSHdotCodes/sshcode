import { displayBot } from "./bots/botName";
import { usePrivacyLabel, usePrivacyMode, usePrivateComputers } from "../hooks/usePrivacyMode";
import {
  RESTART_AGENT_DONE,
  RESTART_AGENT_LABEL,
  restartAgentSteps,
} from "@t3tools/client-runtime/state/restart-agent";
import { displayThreadTitle } from "@t3tools/client-runtime/privacy";
import { ThreadSearchMatchDetails, ThreadSearchMoreButton } from "./ThreadSearchMatch";
import { openUseInAnotherApp } from "./mcp/mcpSetupState";
import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { useOpenChatBeside } from "../hooks/useOpenChatBeside";
import { sameSplitThread, splitPaneIndex, useSplitChatStore } from "../splitChatStore";
import {
  pendingThreadSearchJumpAtom,
  threadSearchNotice,
} from "@t3tools/client-runtime/state/thread-search";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useTerminalHandoff } from "../state/terminalHandoff";
import { useCachedBranchPullRequests } from "../state/pullRequests";
("use client");

import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";
import { isFullPath } from "@t3tools/shared/path";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canCreateProjectInEnvironment,
  getCloneDestinationBrowsePath,
  getCloneDestinationPath,
  getCloneDirectoryName,
  getDefaultCloneUrl,
  getNewProjectPathPreview,
  getNewProjectPublishTarget,
  getNewProjectPublishTargets,
  getNewProjectRepository,
  type NewProjectPublishTarget,
  normalizePastedCloneUrl,
  addProjectRemoteSourceLabel,
  addProjectRemoteSourcePathHint,
  addProjectRemoteSourceProvider,
  buildAddProjectRemoteSourceReadiness,
  sortAddProjectProviderSources,
  type AddProjectRemoteSource,
  type AddProjectRemoteSourceReadiness,
} from "@t3tools/client-runtime/operations/projects";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import {
  isThreadSearchMatchAbout,
  threadSearchMatchKey,
  withLoadedMoves,
} from "@t3tools/client-runtime/state/thread-search";
import { resolveThreadReferenceCopyTarget } from "@t3tools/shared/threadReference";
import { renderCodexDirectivesForCopy } from "@t3tools/shared/codexMarkdownDirectives";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { turnItemIsWithdrawnReply } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  canPreloadBrowsePath,
  createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  isAtomCommandInterrupted,
  mapAtomCommandResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  AuthFilesystemReadScope,
  botForThread,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type FilesystemBrowseResult,
  ProjectId,
  CommandId,
  type PullRequestSummary,
  type SourceControlDiscoveryResult,
  SourceControlProviderKind,
  type SourceControlRepositoryInfo,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import {
  AppWindowIcon,
  ArrowLeftIcon,
  ChartNoAxesColumnIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  CornerLeftUpIcon,
  FileSearchIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderPlusIcon,
  HistoryIcon,
  MessageSquareDashedIcon,
  LinkIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MonitorIcon,
  PaletteIcon,
  PinIcon,
  RotateCcwIcon,
  SettingsIcon,
  SquarePenIcon,
  TextSearchIcon,
  PlugIcon,
  ListChecksIcon,
  WorkflowIcon,
  KeyboardIcon,
  LayoutGridIcon,
  MountainIcon,
  NewspaperIcon,
} from "lucide-react";
import { requestThreadFindOpen } from "./chat/threadFindActionBus";
import { requestThreadLinksOpen } from "./chat/threadLinksActionBus";
import {
  createContext,
  Fragment,
  use,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { LegendListRef } from "@legendapp/list/react";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../connection/useDesktopLocalBootstraps";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useOpenPanelPullRequestUrl } from "../hooks/useOpenPanelPullRequestUrl";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import {
  composerPromptLink,
  copyPromptLink,
  promptLinkRepositoryOf,
} from "./promptLinks/copyPromptLink";
import { useClientSettings, useUpdateClientSettings } from "../hooks/useSettings";
import { useHarnessThemeSettings, useTheme, useUiMode } from "../hooks/useTheme";
import { useCustomThemes } from "../hooks/useCustomThemes";
import { useEnvironmentThemeDefinitions } from "../hooks/useEnvironmentTheme";
import { BUILT_IN_THEMES } from "@t3tools/shared/themePalettes";
import { getThemeDefinition } from "../themePalette";
import {
  STANDARD_THEME_CARDS,
  getThemeCardDefinition,
  ThemePreviewCircle,
} from "./settings/ThemePreviewCircles";
import { readLocalApi } from "../localApi";
import { desktopLocalBackendId } from "../connection/desktopLocal";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQuery } from "../state/query";
import { openBroadcast } from "../state/broadcast";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { sourceControlEnvironment } from "../state/sourceControl";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { sendOnceWithinMinutes } from "../state/sendOnce";
import { toastCommandFailure } from "../state/commandFailureToast";
import { useStableCallback } from "../hooks/useStableCallback";
import { useScratchProject } from "../hooks/useScratchProject";
import { useNewProject } from "../hooks/useNewProject";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  useProjects,
  useServerConfigs,
  useCommandPaletteThreadShells,
  useThreadVisibleTurnItems,
  waitForProject,
} from "../state/entities";
import { useThreadSearch, useThreadSearchAhead } from "../state/queries";
import { useOverviewEnabled } from "../hooks/useOverview";
import { useWrappedOffer } from "../state/wrapped";
import { resolveThreadActionProjectRef, startNewThreadFromContext } from "../lib/chatThreadActions";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  findProjectByPath,
  getBrowseDirectoryPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "../lib/projectPaths";
import { PULL_REQUESTS_PANEL_REF, useRightPanelStore } from "../rightPanelStore";
import { getLatestThreadForProject, sortThreads } from "../lib/threadSort";
import {
  cn,
  getLocalFileManagerName,
  isMacPlatform,
  isWindowsPlatform,
  newProjectId,
} from "../lib/utils";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";
import {
  applyWslEnvironmentConfiguration,
  parseWslUncPath,
  resolveProjectPickerTarget,
  resolveWslProjectSelection,
} from "../wslPaths";
import {
  ADDON_ICON_CLASS,
  browseInputEndPaddingClass,
  buildBrowseGroups,
  buildCommandPaletteProjectMetadata,
  buildProjectActionItems,
  buildRootGroups,
  buildThreadActionItems,
  buildLinkedThreadActionItems,
  buildCommandPaletteRows,
  enumerateCommandPaletteItems,
  findHighlightedCommandPaletteItem,
  type CommandPaletteActionItem,
  type CommandPaletteOpenIntent,
  type CommandPaletteProject,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  filterCommandPaletteGroups,
  filterPinnedBrowseEntries,
  getCommandPaletteInputPlaceholder,
  getCommandPaletteMode,
  holdChatRows,
  ITEM_ICON_CLASS,
  paletteChatStatus,
  paletteItemKey,
  parsePaletteChatFilter,
  RECENT_THREAD_LIMIT,
  threadsForSecondPane,
  withThreadContentSearchMatches,
  type SearchOverlayMode,
} from "./CommandPalette.logic";
import { orderItemsByPreferredIds, sortLogicalProjectsForSidebar } from "./Sidebar.logic";
import { resolveEnvironmentOptionLabel } from "./BranchToolbar.logic";
import { CommandPaletteContent } from "./CommandPaletteContent";
import {
  CommandPaletteVirtualizedResults,
  scrollCommandPaletteRowIntoView,
} from "./CommandPaletteResults";
import { sourceControlIcon } from "~/sourceControlPresentation";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Checkbox } from "./ui/checkbox";
import { ProjectFavicon } from "./ProjectFavicon";
import { ProjectFilePicker } from "./files/ProjectFilePicker";
import { openLinkPullRequestDialog } from "./pullRequest/LinkPullRequestDialog";
import { pinnedMessagesView, usePinnedMessages } from "./search/usePinnedMessages";
import { ProjectContentSearchDialog } from "./search/ProjectContentSearchDialog";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import {
  buildLayoutActions,
  buildSettingsSectionActions,
  commandPaletteActionRegistry,
} from "./CommandPalette.actions";
import {
  readRecentPaletteActions,
  recentPaletteActionItems,
  rememberPaletteAction,
} from "./commandPaletteRecents";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { toggleThemeEditorForTheme } from "./settings/themeEditorStore";
import { searchSettings, SETTINGS_SECTION_LABELS } from "./settings/settingsSearch";
import {
  COMMAND_PALETTE_META_ICON_CLASS,
  CommandPaletteMetaDot,
  ThreadCommandSubtitle,
} from "./ThreadCommandSubtitle";
import {
  ThreadRowLeadingStatus,
  ThreadRowTrailingStatus,
  ThreadSearchPullRequestNumber,
} from "./ThreadStatusIndicators";
import { primaryServerKeybindingsAtom, primaryServerProvidersAtom } from "../state/server";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { isChatWindow } from "../chatWindow/chatWindowRole";
import { chatWindowMenuItems, runChatWindowMenuItem } from "../chatWindow/chatWindows";
import { useCommandPalettePopupMount } from "../commandPaletteBus";
import { APPEARANCE_OPTIONS, notifyThemeSaveFailure } from "./CommandPaletteHost";
import { resolveShortcutCommand, threadJumpIndexFromCommand } from "../keybindings";
import { CommandDialogPopup, CommandFooterAction, CommandShortcut } from "./ui/command";
import { Button } from "./ui/button";
import { Kbd, KbdGroup } from "./ui/kbd";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";
import { isRenderedElement } from "./chat/keptChatViews";
import { useComposerHandleContext } from "../composerHandleContext";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../logicalProject";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
} from "../sidebarProjectGrouping";
import type { Project, SidebarThreadSummary } from "../types";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { BotsIcon } from "~/components/Icons";
import { openSendToBot } from "~/components/bots/botRequests";
import { sendToBotLabel, serverBotsView } from "@t3tools/client-runtime/state/bots";
import { readPullRequestListPreferences } from "~/components/pullRequest/pullRequestListPreferences";

const EMPTY_BROWSE_ENTRIES: FilesystemBrowseResult["entries"] = [];

function primaryWslDistro() {
  try {
    return (
      window.desktopBridge
        ?.getLocalEnvironmentBootstraps()
        .find((bootstrap) => bootstrap.id === PRIMARY_LOCAL_ENVIRONMENT_ID)?.runningDistro ?? null
    );
  } catch {
    // Keep UNC routing strict when the live primary identity cannot be read.
    return null;
  }
}

function getEnvironmentBrowsePlatform(os: string | null | undefined): string {
  if (os === "windows") {
    return "Win32";
  }
  if (os === "darwin") {
    return "MacIntel";
  }
  if (os === "linux") {
    return "Linux";
  }
  return typeof navigator === "undefined" ? "" : navigator.platform;
}

interface AddProjectEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly isPrimary: boolean;
  readonly isConnected: boolean;
  readonly status: string;
}

type AddProjectCloneFlow =
  | {
      readonly step: "repository";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
    }
  | {
      readonly step: "confirm";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly repositoryInput: string;
      readonly repository: SourceControlRepositoryInfo | null;
      readonly remoteUrl: string;
    };

function remoteProjectSourceIcon(source: AddProjectRemoteSource, className: string): ReactNode {
  if (source === "url") return <LinkIcon className={className} />;
  const Icon = sourceControlIcon(sourceControlClients.get(source));
  return <Icon className={className} />;
}

function sourceControlHostIcon(
  definition: NewProjectPublishTarget["definition"],
  className: string,
): ReactNode {
  const Icon = sourceControlIcon(definition);
  return <Icon className={className} />;
}

function projectFaviconIcon(project: Project): ReactNode {
  return <ProjectFavicon project={project} className={ITEM_ICON_CLASS} />;
}

function remoteProjectInputPlaceholder(flow: AddProjectCloneFlow | null): string | null {
  if (!flow) return null;
  if (flow.step === "confirm") return null;
  if (flow.source === "url") {
    return "Enter Git clone URL";
  }
  return `Enter ${addProjectRemoteSourceLabel(flow.source)} repository (${addProjectRemoteSourcePathHint(flow.source)})`;
}

/** The palette's readiness, pointing at Settings by its menu path. */
function buildPaletteRemoteSourceReadiness(
  discovery: SourceControlDiscoveryResult | null,
): AddProjectRemoteSourceReadiness {
  const readiness = buildAddProjectRemoteSourceReadiness(discovery);
  return (source) => {
    const entry = readiness(source);
    return entry.hint === null
      ? entry
      : {
          ...entry,
          hint: entry.hint.replace(
            "Open Source Control settings",
            "Open Settings › Source control",
          ),
        };
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "An error occurred.";
}

// Only mounted badges subscribe to the query. Thousands of chat action objects
// stay stable while the user types, keeping their normalized search fields cached.
const PaletteThreadSearchQueryContext = createContext("");

function PaletteThreadPullRequestNumber({
  thread,
  filtered,
}: {
  readonly thread: SidebarThreadSummary;
  readonly filtered: boolean;
}) {
  const query = use(PaletteThreadSearchQueryContext);
  return (
    <ThreadSearchPullRequestNumber
      thread={thread}
      query={query}
      fallbackToFirst={filtered}
      enabled={!filtered}
      settled={thread.settledOverride === "settled"}
    />
  );
}

function CommandPalettePopupMountMarker() {
  useCommandPalettePopupMount();
  return null;
}

export function CommandPaletteDialog(props: {
  /** Counts openings: what was typed belongs to one of them. */
  readonly opening: number;
  readonly returnFocusTarget: Element | null;
  readonly mode: SearchOverlayMode;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openOverlayMode: (mode: SearchOverlayMode) => void;
  readonly clearOpenIntent: () => void;
}) {
  const composerHandleRef = useComposerHandleContext();
  const { opening, setOpen } = props;
  // Keep only recognized filter names in this window, never a search's words or results.
  const [lastChatFilter, setLastChatFilter] = useState<string | null>(null);
  // Escape or the shortcut cancels this visit. A command that closes the palette
  // can deliberately move focus, even when the old control is still on screen.
  const commandOpening = useRef<number | null>(null);
  const setOpenFromCommand = useCallback(
    (open: boolean) => {
      if (!open) commandOpening.current = opening;
      setOpen(open);
    },
    [opening, setOpen],
  );

  return (
    <CommandDialogPopup
      aboveMedia
      aria-label={
        props.mode === "files"
          ? "File picker"
          : props.mode === "content"
            ? "Search project contents"
            : props.mode === "shortcuts"
              ? "Keyboard shortcuts"
              : "Command palette"
      }
      className={cn(
        "overflow-hidden",
        props.mode === "command" && "max-h-[min(36rem,80dvh)] max-w-3xl",
        props.mode === "content" && "h-105",
      )}
      data-command-palette="true"
      data-palette-mode={props.mode}
      data-testid="command-palette"
      // A dialog still covering the chat owns the keyboard until it closes.
      finalFocus={() => {
        const target = props.returnFocusTarget;
        const restore =
          target instanceof HTMLElement &&
          target.isConnected &&
          target !== document.body &&
          !target.matches(":disabled") &&
          isRenderedElement(target);
        if (
          restore &&
          (commandOpening.current !== opening || target.closest('[role="dialog"][data-open]'))
        ) {
          return target;
        }
        const composer = composerHandleRef?.current;
        if (composer) {
          composer.focusAtEnd();
          return false;
        }
        return restore ? target : true;
      }}
      onBackdropPointerDown={() => {
        props.setOpen(false);
      }}
    >
      <CommandPalettePopupMountMarker />
      <Fragment key={props.opening}>
        {props.mode === "files" ? (
          <ProjectFilePicker setOpen={setOpenFromCommand} />
        ) : props.mode === "content" ? (
          <ProjectContentSearchDialog onOpenChange={setOpenFromCommand} />
        ) : props.mode === "shortcuts" ? (
          <KeyboardShortcuts setOpen={setOpenFromCommand} />
        ) : (
          <OpenCommandPaletteDialog
            lastChatFilter={lastChatFilter}
            rememberChatFilter={setLastChatFilter}
            openIntent={props.openIntent}
            setOpen={setOpenFromCommand}
            openOverlayMode={props.openOverlayMode}
            clearOpenIntent={props.clearOpenIntent}
          />
        )}
      </Fragment>
    </CommandDialogPopup>
  );
}

function OpenCommandPaletteDialog(props: {
  readonly lastChatFilter: string | null;
  readonly rememberChatFilter: (filter: string | null) => void;
  readonly openIntent: CommandPaletteOpenIntent | null;
  readonly setOpen: (open: boolean) => void;
  readonly openOverlayMode: (mode: SearchOverlayMode) => void;
  readonly clearOpenIntent: () => void;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { clearOpenIntent, openIntent, openOverlayMode, setOpen } = props;
  const [query, setQuery] = useState(openIntent?.kind === "search" ? openIntent.query : "");
  const [recentActionValues, setRecentActionValues] = useState(readRecentPaletteActions);
  const [linkedThreadSearch, setLinkedThreadSearch] = useState(
    openIntent?.kind === "search" ? openIntent : null,
  );
  const deferredQuery = useDeferredValue(query);
  const isActionsOnly = deferredQuery.startsWith(">");
  // Moving the highlight should only redraw the two rows it touches, even on key repeat.
  const registry = use(RegistryContext);
  const [highlight] = useState(() => Atom.make<string | null>(null));
  const setHighlightedItemValue = useAtomSet(highlight);
  const resultListRef = useRef<LegendListRef | null>(null);
  // Typing or entering a submenu clears the highlight. Base UI keeps its own on the
  // first row, but the palette shows none until the user navigates, and the first
  // ArrowDown lands on it.
  const highlightClearedRef = useRef(false);
  // The row the person went to. Base UI highlights a position, so when chats with new activity or
  // late search answers move the rows, it would go on to whichever row is there now.
  const chosenItemValueRef = useRef<string | null>(null);
  const [heldChatKeys, setHeldChatKeys] = useState<readonly string[]>();
  const baseHighlightIndexRef = useRef(-1);
  const clearTypedHighlight = useStableCallback(() => {
    setHeldChatKeys(undefined);
    highlightClearedRef.current = true;
    chosenItemValueRef.current = null;
    setHighlightedItemValue(null);
  });
  // Set when Enter came while the rows still answered an earlier text.
  const enterWaitsForRowsRef = useRef(false);
  // An answer that arrives late must not close the palette somebody opened since.
  const shownRef = useRef(true);
  useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);
  const closeWhenDone = useCallback(() => {
    if (shownRef.current) setOpen(false);
  }, [setOpen]);
  const clientSettings = useClientSettings();
  const updateClientSettings = useUpdateClientSettings();
  const composerHandleRef = useComposerHandleContext();
  const createProject = useAtomCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const {
    newChatScratchEnvironmentId,
    preferredNewChatEnvironmentId,
    scratchWorkspaceRootFor,
    startScratchThread,
  } = useScratchProject();
  const lookupRepository = useAtomQueryRunner(sourceControlEnvironment.repository, {
    reportFailure: false,
  });
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });
  const cloneRepository = useAtomCommand(sourceControlEnvironment.cloneRepository, {
    reportFailure: false,
  });
  const startProjectClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const environments = usePrivateComputers(useEnvironments().environments);
  const desktopLocalBootstraps = useDesktopLocalBootstraps();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const openBeside = useOpenChatBeside();
  const splitChat = useSplitChatStore((state) => state.split);
  const paletteRouteTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const startDebug = useCallback(async () => {
    if (paletteRouteTarget === null) return;
    const target =
      paletteRouteTarget.kind === "server"
        ? paletteRouteTarget.threadRef
        : paletteRouteTarget.draftId;
    const drafts = useComposerDraftStore.getState();
    const prompt = drafts.getComposerDraft(target)?.prompt ?? "";
    drafts.setPrompt(target, /^\s*\/debug(?:\s|$)/u.test(prompt) ? prompt : `/debug ${prompt}`);
  }, [paletteRouteTarget]);

  const projects = useProjects();
  const referenceThreadRef =
    pathname === "/pull-requests"
      ? environments.some(
          (environment) => environment.serverConfig?.environment.capabilities.pullRequests === true,
        )
        ? PULL_REQUESTS_PANEL_REF
        : null
      : activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : null;
  const terminalHandoff = useTerminalHandoff(
    activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null,
  );
  const openPanelPullRequestUrl = useOpenPanelPullRequestUrl(referenceThreadRef);
  // A working agent's last message may only be a progress update. Don't subscribe
  // to the stream while the palette is open, or copy the sidebar's short preview.
  const replyItems = useThreadVisibleTurnItems(
    activeThread && !threadRuntimeIsActive(activeThread.runtime)
      ? scopeThreadRef(activeThread.environmentId, activeThread.id)
      : null,
  );
  const latestMessageId = activeThread?.source.latestVisibleMessage?.id;
  const lastReply = useMemo(() => {
    const last = replyItems.findLast(
      ({ item }) =>
        item.type === "user_message" ||
        (item.type === "assistant_message" && !turnItemIsWithdrawnReply(item)),
    )?.item;
    if (last?.type !== "assistant_message" || last.status !== "completed" || last.streaming)
      return null;
    // On reconnect the list can already show a newer answer than the open conversation.
    if (latestMessageId && last.messageId !== latestMessageId) return null;
    return last.text.trim() ? last.text : null;
  }, [latestMessageId, replyItems]);
  const activeThreadServerConfig = useServerConfigs().get(
    activeThread?.environmentId ?? ("" as EnvironmentId),
  );
  const activeThreadReferenceCopyTarget =
    referenceThreadRef === null || (pathname === "/pull-requests" && !openPanelPullRequestUrl)
      ? null
      : resolveThreadReferenceCopyTarget({
          threadId: referenceThreadRef.threadId,
          openPanelPullRequestUrl,
          pullRequests: activeThread?.pullRequests,
          linkedPullRequestUrl:
            activeThread?.linkedPullRequest?.url ?? activeThread?.branchPullRequest?.url ?? null,
        });
  const copyActiveThreadReference = useCallback(async () => {
    const target = activeThreadReferenceCopyTarget;
    if (target === null) return;
    const value =
      target.kind === "pull-request"
        ? privateLabel("PR", target.value, target.value)
        : target.value;
    try {
      const didCopy = await writeTextToClipboard(target.value, target.clipboardTarget);
      if (!didCopy) return;
      toastManager.add({
        type: "success",
        title: target.successTitle,
        description: value,
      });
    } catch (error) {
      console.error(error);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: target.failureTitle,
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  }, [activeThreadReferenceCopyTarget, privateLabel]);
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const threads = useCommandPaletteThreadShells();
  // Subagent chats (most of the list) are opened from their lead's card, not from here.
  const personThreads = useMemo(
    () => threads.filter((thread) => thread.lineage.relationshipToParent !== "subagent"),
    [threads],
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const wrappedYear = useWrappedOffer();
  const [overviewEnabled] = useOverviewEnabled();
  const {
    theme,
    themeHalves,
    resolvedTheme,
    appearanceMode,
    setAppearanceMode,
    setTheme,
    setThemeHalf,
    harnessTheme,
  } = useTheme();
  const { settings: harnessThemeSettings, updateSettings: updateHarnessThemeSettings } =
    useHarnessThemeSettings();
  const customThemes = useCustomThemes();
  const environmentThemes = useEnvironmentThemeDefinitions();
  const themeCards = useMemo(() => {
    const seen = new Set<string>();
    return [
      ...STANDARD_THEME_CARDS.map((card) => ({ ...card, id: null })),
      ...[...BUILT_IN_THEMES, ...customThemes, ...environmentThemes]
        .filter((definition) => {
          if (seen.has(definition.id)) return false;
          seen.add(definition.id);
          return true;
        })
        .map(getThemeCardDefinition),
    ];
  }, [customThemes, environmentThemes]);
  const providers = useAtomValue(primaryServerProvidersAtom);
  const providerEntryByEnvironmentAndInstanceId = useMemo(() => {
    const map = new Map<string, ProviderInstanceEntry>();
    for (const environment of environments) {
      const serverConfig = environment.serverConfig;
      const environmentProviders =
        serverConfig?.providers ??
        (environment.environmentId === primaryEnvironmentId ? providers : []);
      const derived = deriveProviderInstanceEntries(environmentProviders);
      // Settings fill the ACP registry identity (agent id, icon URL) the
      // derived entries alone do not carry. This map is keyed by environment,
      // not project, because it backs thread rows across every project on
      // that environment; `enabled` stays machine-scoped (`null`) since no
      // single project applies.
      const entries = serverConfig
        ? applyProviderInstanceSettings(derived, serverConfig.settings, null)
        : derived;
      for (const entry of entries) {
        map.set(`${environment.environmentId}:${entry.instanceId}`, entry);
      }
    }
    return map;
  }, [environments, primaryEnvironmentId, providers]);
  const [viewStack, setViewStack] = useState<CommandPaletteView[]>([]);
  const currentView = viewStack.at(-1) ?? null;
  const viewingPins = currentView?.groups[0]?.value === "pinned-messages";
  const environmentIds = useMemo(
    () =>
      environments
        .filter((environment) => environment.connection.phase === "connected")
        .map((environment) => environment.environmentId),
    [environments],
  );
  const chatFilter = useMemo(
    () => (currentView === null ? parsePaletteChatFilter(deferredQuery) : null),
    [currentView, deferredQuery],
  );
  const threadSearchQuery =
    currentView === null && !isActionsOnly && !chatFilter ? deferredQuery : "";
  useThreadSearchAhead(
    environmentIds,
    currentView === null && !query.startsWith(">") && !parsePaletteChatFilter(query) ? query : "",
  );
  const threadSearch = useThreadSearch(environmentIds, threadSearchQuery);
  const searchNotice =
    threadSearchQuery.trim() === ""
      ? null
      : threadSearchNotice(
          threadSearch,
          environments.map(({ label, connection }) => ({ label, phase: connection.phase })),
        );
  const threadContentMatchByKey = useMemo(
    () =>
      new Map(
        withLoadedMoves(threadSearch.matches, threads).flatMap((match) =>
          match.source === "user" || match.source === "assistant"
            ? [
                [
                  threadSearchMatchKey(match),
                  { ...match, about: isThreadSearchMatchAbout(match), query: threadSearch.query },
                ] as const,
              ]
            : [],
        ),
      ),
    [threadSearch.matches, threadSearch.query, threads],
  );
  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [browseNavigation] = useState(createBrowseNavigationCoordinator);
  const [addProjectEnvironmentId, setAddProjectEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const [isPickingProjectFolder, setIsPickingProjectFolder] = useState(false);
  const [addProjectCloneFlow, setAddProjectCloneFlow] = useState<AddProjectCloneFlow | null>(null);
  // The name step of New project: while set, the palette input is the name.
  const [newProjectFlow, setNewProjectFlow] = useState<{
    readonly environmentId: EnvironmentId;
    /** Machine of the Add project sources view under this step; null from the palette root. */
    readonly sourcesEnvironmentId: EnvironmentId | null;
  } | null>(null);
  const [newProjectPublishes, setNewProjectPublishes] = useState(false);
  // The host picked beside the publish toggle; null takes the first ready host, GitHub when ready.
  const [newProjectPublishKind, setNewProjectPublishKind] =
    useState<SourceControlProviderKind | null>(null);
  const [newProjectHostPickerOpen, setNewProjectHostPickerOpen] = useState(false);
  const [isCreatingNewProject, setIsCreatingNewProject] = useState(false);
  // State lags a render behind, so a repeated Enter could start a second create.
  const newProjectSubmittingRef = useRef(false);
  const createNewProject = useNewProject();
  const addingProjectRef = useRef(false);
  const cloneLookupGeneration = useRef(0);
  const [isRemoteProjectLookingUp, setIsRemoteProjectLookingUp] = useState(false);
  // Its answer would replace whatever the person went on to.
  const cancelRepositoryLookup = () => {
    cloneLookupGeneration.current += 1;
    setIsRemoteProjectLookingUp(false);
  };
  const [isRemoteProjectCloning, setIsRemoteProjectCloning] = useState(false);
  const projectGroupingSettings = useMemo(
    () => selectProjectGroupingSettings(clientSettings),
    [clientSettings],
  );

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    [environments],
  );
  const projectEnvironmentLocationById = useMemo(
    () =>
      new Map(
        environments.map((environment) => {
          const isPrimary = environment.entry.target._tag === "PrimaryConnectionTarget";
          const isLocal = isPrimary || isDesktopLocalConnectionTarget(environment.entry.target);
          return [
            environment.environmentId,
            {
              kind: isLocal ? "local" : "remote",
              label: isPrimary
                ? "Local"
                : isLocal
                  ? `${environment.label} (Local)`
                  : environment.label,
              machine: resolveEnvironmentMachineKind(environment.serverConfig),
            },
          ] as const;
        }),
      ),
    [environments],
  );
  const orderedProjects = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
        getPreferenceIds: (project) => [
          getProjectOrderKey(project),
          legacyProjectCwdPreferenceKey(project.workspaceRoot),
        ],
      }),
    [projectOrder, projects],
  );
  const unsortedProjectGroups = useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: clientSettings.sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [
      clientSettings.sidebarProjectSortOrder,
      environmentLabelById,
      orderedProjects,
      primaryEnvironmentId,
      projectGroupingSettings,
      projects,
    ],
  );
  const projectGroups = useMemo(
    () =>
      sortLogicalProjectsForSidebar(
        unsortedProjectGroups,
        threads,
        clientSettings.sidebarProjectSortOrder,
      ),
    [clientSettings.sidebarProjectSortOrder, threads, unsortedProjectGroups],
  );
  const contextualProjectRef = useMemo(
    () =>
      resolveThreadActionProjectRef({
        activeDraftThread,
        activeThread: activeThread ?? undefined,
        defaultProjectRef,
        handleNewThread,
      }),
    [activeDraftThread, activeThread, defaultProjectRef, handleNewThread],
  );
  const projectPickerEntries = useMemo(
    () =>
      buildSidebarProjectPickerEntries({
        groups: projectGroups,
        preferredProjectRef: contextualProjectRef,
      }),
    [contextualProjectRef, projectGroups],
  );
  const pickerProjects = useMemo(
    () =>
      projectPickerEntries.map(({ group, targetProject }) => ({
        ...targetProject,
        displayName: group.displayName,
      })),
    [projectPickerEntries],
  );
  const projectGroupByTargetKey = useMemo(
    () =>
      new Map(
        projectPickerEntries.map(({ group, targetProject }) => [
          `${targetProject.environmentId}:${targetProject.id}`,
          group,
        ]),
      ),
    [projectPickerEntries],
  );

  const addProjectEnvironmentOptions = useMemo(() => {
    const options = environments
      .filter((environment) => canCreateProjectInEnvironment(environment.connection.phase))
      .map((environment): AddProjectEnvironmentOption => {
        const isPrimary = environment.entry.target._tag === "PrimaryConnectionTarget";
        return {
          environmentId: environment.environmentId,
          label: resolveEnvironmentOptionLabel({
            isPrimary,
            environmentId: environment.environmentId,
            runtimeLabel: environment.label,
          }),
          isPrimary,
          machine: resolveEnvironmentMachineKind(environment.serverConfig),
          isConnected: canCreateProjectInEnvironment(environment.connection.phase),
          status: connectionStatusText(environment.connection),
        };
      });

    options.sort((left, right) => {
      if (left.isPrimary !== right.isPrimary) {
        return left.isPrimary ? -1 : 1;
      }
      return left.label.localeCompare(right.label);
    });

    return options;
  }, [environments]);
  const defaultAddProjectEnvironmentId =
    addProjectEnvironmentOptions.find((option) => option.isConnected)?.environmentId ?? null;
  const wslAddProjectEnvironmentOption = useMemo(
    () =>
      addProjectEnvironmentOptions.find((option) => {
        if (!option.isConnected) {
          return false;
        }
        const environment = environments.find(
          (candidate) => candidate.environmentId === option.environmentId,
        );
        return environment
          ? desktopLocalBackendId(environment.entry.target)?.startsWith("wsl:") === true
          : false;
      }) ?? null,
    [addProjectEnvironmentOptions, environments],
  );
  const browseEnvironmentId = addProjectEnvironmentId ?? defaultAddProjectEnvironmentId;
  const canCreateProject = useEnvironmentScope(browseEnvironmentId, AuthOrchestrationOperateScope);
  const browseEnvironment =
    environments.find((environment) => environment.environmentId === browseEnvironmentId) ?? null;
  // A desktop-local secondary backend (today: the WSL backend). The picker is
  // available against these too — the desktop dispatches pickFolder into the
  // backend's filesystem when routed by its instance id.
  const browseEnvironmentIsDesktopLocal =
    browseEnvironment !== null && isDesktopLocalConnectionTarget(browseEnvironment.entry.target);
  // Map the browsed desktop-local env to its desktop pool instance id (e.g.
  // "wsl:ubuntu"). The catalog environmentId is descriptor-derived and won't
  // route on the desktop side; pickFolder only recognizes the pool id, which
  // the bootstrap list exposes. Match on backend URL, exactly as Sidebar's
  // LocalSecondaryStatus does (environment.displayUrl === bootstrap.httpBaseUrl).
  const browseDesktopInstanceId = useMemo(() => {
    if (!browseEnvironmentIsDesktopLocal || browseEnvironment === null) {
      return null;
    }
    const displayUrl = browseEnvironment.displayUrl;
    if (displayUrl === null) {
      return null;
    }
    return (
      desktopLocalBootstraps.find((bootstrap) => bootstrap.httpBaseUrl === displayUrl)?.id ?? null
    );
  }, [browseEnvironment, browseEnvironmentIsDesktopLocal, desktopLocalBootstraps]);
  const sourceControlDiscovery = useEnvironmentQuery(
    browseEnvironmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: browseEnvironmentId,
          input: {},
        }),
  );
  const browseEnvironmentPlatform = getEnvironmentBrowsePlatform(
    browseEnvironment?.serverConfig?.environment.platform.os,
  );
  const isRemoteProjectCloneFlow = addProjectCloneFlow !== null;
  const isRemoteProjectRepositoryStep = addProjectCloneFlow?.step === "repository";
  // The destination step pins the repository folder onto the browsed path, so
  // the proposed clone target is "<chosen folder>/<repo>" instead of the bare
  // folder. A lookup reports "owner/repo"; a pasted clone URL falls back to its
  // own last segment, minus ".git".
  const pinnedCloneDirectoryName =
    addProjectCloneFlow?.step === "confirm"
      ? getCloneDirectoryName(
          addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.remoteUrl,
        )
      : "";
  // A bare tilde still names the home folder. Keep the input as typed.
  const folderQuery = query === "~" && !addProjectCloneFlow ? "~/" : query;
  // Paths browse only inside a submenu such as Add project. At the root, a
  // query like "/btw" or "~/notes" is a search, not a folder to add.
  const browsePath = useMemo(
    () =>
      getFilesystemBrowsePath(
        folderQuery,
        browseEnvironmentPlatform,
        currentView !== null &&
          !viewingPins &&
          browseEnvironmentId !== null &&
          !isRemoteProjectRepositoryStep &&
          newProjectFlow === null,
      ),
    [
      browseEnvironmentId,
      browseEnvironmentPlatform,
      currentView,
      viewingPins,
      isRemoteProjectRepositoryStep,
      newProjectFlow,
      folderQuery,
    ],
  );
  const isBrowsing = browsePath.isBrowsing;
  const browseDirectoryPath = browsePath.directoryPath;
  const paletteMode = getCommandPaletteMode({ currentView, isBrowsing });
  const getAddProjectInitialQueryForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      const environmentSettings = environment?.serverConfig?.settings ?? null;
      const baseDirectory = environmentSettings?.addProjectBaseDirectory?.trim() ?? "";
      if (baseDirectory.length === 0) {
        return "~/";
      }
      return ensureBrowseDirectoryPath(baseDirectory);
    },
    [environments],
  );

  const projectCwdById = useMemo(
    () =>
      new Map<ProjectId, string>(projects.map((project) => [project.id, project.workspaceRoot])),
    [projects],
  );
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project])),
    [projects],
  );
  const projectTitleById = useMemo(
    () => new Map<ProjectId, string>(projects.map((project) => [project.id, project.title])),
    [projects],
  );

  const activeThreadId = activeThread?.id;
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const supportsThreadFind =
    environments.find((environment) => environment.environmentId === activeThread?.environmentId)
      ?.serverConfig?.threadFind === true;
  const currentProjectEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const preferredNewChatProject = projects.find(
    (project) => project.environmentId === preferredNewChatEnvironmentId && !project.isScratch,
  );
  const scratchTargetEnvironmentId = newChatScratchEnvironmentId(
    currentProjectEnvironmentId ?? primaryEnvironmentId,
  );
  const currentProjectCwd = currentProjectId
    ? (projectCwdById.get(currentProjectId) ?? null)
    : null;
  const currentProjectCwdForBrowse =
    browseEnvironmentId && currentProjectEnvironmentId === browseEnvironmentId
      ? currentProjectCwd
      : null;
  const getBrowseCwdForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string | null =>
      environmentId && currentProjectEnvironmentId === environmentId ? currentProjectCwd : null,
    [currentProjectCwd, currentProjectEnvironmentId],
  );
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwdForBrowse === null;
  const browseAccess = useFilesystemReadAccess(browseEnvironmentId);
  const hasBrowseTarget =
    isBrowsing &&
    browsePath.directoryPath.length > 0 &&
    browseEnvironmentId !== null &&
    !relativePathNeedsActiveProject;
  const browseQuery = useEnvironmentQuery(
    browseAccess.canReadFiles && hasBrowseTarget
      ? filesystemEnvironment.browse({
          environmentId: browseEnvironmentId,
          input: {
            partialPath: browsePath.directoryPath,
            ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
          },
        })
      : null,
  );
  const browseResult = browseQuery.data;
  const isBrowsePending = hasBrowseTarget && (browseAccess.isPending || browseQuery.isPending);
  const browseAccessError =
    hasBrowseTarget && !browseAccess.isPending && !browseAccess.canReadFiles
      ? (browseAccess.error ?? "This connection cannot browse host folders.")
      : null;
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const { visibleEntries: visibleBrowseEntries, exactEntry: exactBrowseEntry } = useMemo(
    () =>
      pinnedCloneDirectoryName
        ? filterPinnedBrowseEntries({
            browseEntries,
            filterQuery: browsePath.filterQuery,
            pinnedDirectoryName: pinnedCloneDirectoryName,
            caseSensitive: !isWindowsPlatform(browseEnvironmentPlatform),
          })
        : filterFilesystemBrowseEntries(browseEntries, browsePath.filterQuery),
    [browseEntries, browseEnvironmentPlatform, browsePath.filterQuery, pinnedCloneDirectoryName],
  );

  const prefetchBrowsePath = useCallback(
    async (
      partialPath: string,
      environmentId: EnvironmentId | null = browseEnvironmentId,
      cwd: string | null = currentProjectCwdForBrowse,
    ): Promise<void> => {
      if (!environmentId) {
        return;
      }
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (
        !readEnvironmentScope(environmentId, AuthFilesystemReadScope) ||
        !canPreloadBrowsePath(environment?.connection.phase)
      ) {
        return;
      }

      await loadBrowsePath({
        environmentId,
        input: {
          partialPath,
          ...(cwd ? { cwd } : {}),
        },
      });
    },
    [browseEnvironmentId, currentProjectCwdForBrowse, environments, loadBrowsePath],
  );

  useEffect(
    () => () => {
      browseNavigation.invalidate();
    },
    [browseNavigation],
  );

  const openProjectFromSearch = useMemo(
    () => async (project: (typeof projects)[number]) => {
      const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
      const groupedProjectKeys = group
        ? new Set(
            group.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          )
        : null;
      const latestThread = groupedProjectKeys
        ? (sortThreads(
            personThreads.filter(
              (thread) =>
                thread.archivedAt === null &&
                groupedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
            ),
            clientSettings.sidebarThreadSortOrder,
          )[0] ?? null)
        : getLatestThreadForProject(
            personThreads.filter((thread) => thread.environmentId === project.environmentId),
            project.id,
            clientSettings.sidebarThreadSortOrder,
          );
      if (latestThread) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
        return;
      }

      await handleNewThread(scopeProjectRef(project.environmentId, project.id));
    },
    [
      clientSettings.sidebarThreadSortOrder,
      handleNewThread,
      navigate,
      projectGroupByTargetKey,
      personThreads,
    ],
  );

  const projectSearchItems = useMemo(
    () =>
      buildProjectActionItems({
        projects: pickerProjects,
        valuePrefix: "project",
        searchTerms: (project) => {
          const members = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)
            ?.memberProjects ?? [project];
          return buildCommandPaletteProjectMetadata({
            projects: members,
            locationByEnvironmentId: projectEnvironmentLocationById,
          }).searchTerms;
        },
        renderDescription: (project) => {
          const members = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`)
            ?.memberProjects ?? [project];
          const metadata = buildCommandPaletteProjectMetadata({
            projects: members,
            locationByEnvironmentId: projectEnvironmentLocationById,
          });
          const location = projectEnvironmentLocationById.get(project.environmentId) ?? {
            kind: "remote" as const,
            label: "Remote",
            machine: "server" as const,
          };
          return (
            <ProjectSearchDescription
              environmentLabels={metadata.environmentLabels}
              grouped={members.length > 1}
              location={location}
              workspaceRoot={project.workspaceRoot}
            />
          );
        },
        icon: projectFaviconIcon,
        runProject: openProjectFromSearch,
      }),
    [
      openProjectFromSearch,
      pickerProjects,
      projectEnvironmentLocationById,
      projectGroupByTargetKey,
    ],
  );

  const projectThreadItems = useMemo(() => {
    const isScratch = (project: CommandPaletteProject) =>
      isScratchProject(project, scratchWorkspaceRootFor(project.environmentId));
    const projectItems = enumerateCommandPaletteItems(
      buildProjectActionItems({
        // The no-project home shows once, as the "No project" item below.
        projects: pickerProjects.filter((project) => !isScratch(project)),
        valuePrefix: "new-thread-in",
        searchTerms: (project) => {
          const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
          const location = projectEnvironmentLocationById.get(project.environmentId);
          return [
            ...(group?.memberProjects.flatMap((member) => [member.title, member.workspaceRoot]) ??
              []),
            ...(location ? [location.label] : []),
          ];
        },
        renderDescription: (project) => {
          const location = projectEnvironmentLocationById.get(project.environmentId) ?? {
            kind: "remote",
            label: "Remote",
            machine: "server" as const,
          };
          return (
            <span className="flex min-w-0 items-center gap-1">
              <span className="inline-flex min-w-0 items-center gap-1">
                {location.kind === "remote" ? (
                  <EnvironmentMachineIcon
                    aria-hidden
                    kind={location.machine}
                    className={COMMAND_PALETTE_META_ICON_CLASS}
                  />
                ) : null}
                <span className="truncate">{location.label}</span>
              </span>
              <CommandPaletteMetaDot />
              <span className="truncate">{project.workspaceRoot}</span>
            </span>
          );
        },
        icon: projectFaviconIcon,
        runProject: async (project) => {
          const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
          const contextualRefBelongsToGroup =
            contextualProjectRef !== null &&
            group?.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === contextualProjectRef.environmentId &&
                projectRef.projectId === contextualProjectRef.projectId,
            );
          await handleNewThread(
            contextualRefBelongsToGroup
              ? contextualProjectRef
              : scopeProjectRef(project.environmentId, project.id),
          );
        },
      }),
    );
    if (scratchTargetEnvironmentId === null) return projectItems;

    // "No project" goes right after the current project: visible without
    // scrolling past every project, while Enter still starts in the current
    // one. When the current thread has no project, it is the current entry and
    // goes first. It keeps its own shortcut, so the projects' mod+1..9 hold.
    const noProjectIndex = pickerProjects[0] !== undefined && isScratch(pickerProjects[0]) ? 0 : 1;
    return [
      ...projectItems.slice(0, noProjectIndex),
      {
        kind: "action" as const,
        value: "new-thread-in:no-project",
        searchTerms: ["default folder", "no project", "without project", "none"],
        title: "Default folder",
        icon: <MessageSquareDashedIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.newWithoutProject" as const,
        run: () => startScratchThread(scratchTargetEnvironmentId),
      },
      ...projectItems.slice(noProjectIndex),
    ];
  }, [
    contextualProjectRef,
    handleNewThread,
    pickerProjects,
    projectEnvironmentLocationById,
    projectGroupByTargetKey,
    scratchTargetEnvironmentId,
    scratchWorkspaceRootFor,
    startScratchThread,
  ]);

  const onlySubagents = chatFilter?.subagents;
  const statusFilter = chatFilter?.status;
  const prFilter = chatFilter?.pr;
  const branchSummaries = useCachedBranchPullRequests(
    prFilter ? (onlySubagents ? threads : personThreads) : null,
  );
  const drafts = useComposerDraftStore((state) => (statusFilter === "draft" ? state : null));
  const searchableThreads = useMemo(() => {
    if (!onlySubagents && !statusFilter && !prFilter) return personThreads;
    const candidates = onlySubagents ? threads : personThreads;
    const matches = candidates.filter((thread) => {
      if (
        thread.deletedAt ||
        !environmentIds.includes(thread.environmentId) ||
        (onlySubagents && thread.lineage.relationshipToParent !== "subagent")
      )
        return false;
      switch (statusFilter) {
        case "draft":
          return composerDraftHasUserContent(
            drafts?.getComposerDraft(scopeThreadRef(thread.environmentId, thread.id)),
          );
        case "muted":
          return thread.notificationsMuted === true;
        case "pins":
          return Boolean(thread.pinnedMessages?.length);
        default:
          return !statusFilter || paletteChatStatus(thread) === statusFilter;
      }
    });
    if (!prFilter) return matches;
    // Narrow the badge and search terms together. A different layer of the stack can be merged.
    const matchesState = (snapshot: Pick<PullRequestSummary, "state" | "checksState"> | null) =>
      prFilter === "failing"
        ? snapshot?.state === "open" && snapshot.checksState === "failing"
        : snapshot?.state === prFilter;
    return matches.flatMap((thread) => {
      const branchPullRequest = matchesState(branchSummaries.get(thread) ?? null)
        ? (thread.branchPullRequest ?? null)
        : null;
      const pullRequests = visibleThreadPullRequests(thread.pullRequests).filter(({ snapshot }) =>
        matchesState(snapshot),
      );
      return pullRequests.length || branchPullRequest
        ? [{ ...thread, pullRequests, linkedPullRequest: null, branchPullRequest }]
        : [];
    });
  }, [
    onlySubagents,
    statusFilter,
    prFilter,
    branchSummaries,
    drafts,
    environmentIds,
    personThreads,
    threads,
  ]);
  const allThreadItems = useMemo(
    () =>
      buildThreadActionItems({
        deferPresentation: true,
        threads: searchableThreads,
        ...(activeThreadId ? { activeThreadId } : {}),
        projectTitleById,
        projectOf: (thread) => projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
        sortOrder: "updated_at",
        icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
        renderLeadingContent: (thread) => <ThreadRowLeadingStatus thread={thread} />,
        renderTrailingContent: (thread) => (
          <>
            <PaletteThreadPullRequestNumber thread={thread} filtered={!!prFilter} />
            <ThreadRowTrailingStatus thread={thread} />
          </>
        ),
        renderIcon: (thread) => {
          const modelInstanceId =
            thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
          const providerEntry =
            providerEntryByEnvironmentAndInstanceId.get(
              `${thread.environmentId}:${modelInstanceId}`,
            ) ?? null;
          return providerEntry ? (
            <ProviderInstanceIcon
              model={thread.modelSelection.model}
              driverKind={providerEntry.driverKind}
              displayName={
                thread.runtime?.providerName ?? providerEntry.displayName ?? modelInstanceId
              }
              acpRegistryAgentId={providerEntry.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
              iconClassName="size-4 shrink-0"
            />
          ) : null;
        },
        renderDescription: (thread, { projectTitle }) => (
          <ThreadCommandSubtitle
            project={projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
            projectTitle={projectTitle ?? null}
            environmentLabel={
              projectEnvironmentLocationById.get(thread.environmentId)?.label ?? "Remote"
            }
            branch={thread.branch}
            worktreePath={thread.worktreePath}
            isCurrent={
              thread.id === activeThreadId && thread.environmentId === activeThreadEnvironmentId
            }
          />
        ),
        runThread: async (thread) => {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
          });
        },
      }),
    [
      activeThreadId,
      activeThreadEnvironmentId,
      navigate,
      projectByKey,
      projectEnvironmentLocationById,
      projectTitleById,
      providerEntryByEnvironmentAndInstanceId,
      searchableThreads,
      prFilter,
    ],
  );
  const recentThreadItems = holdChatRows(
    allThreadItems,
    deferredQuery.trim() ? undefined : heldChatKeys,
  ).slice(0, RECENT_THREAD_LIMIT);
  const threadSearchItems = useMemo(() => {
    if (threadContentMatchByKey.size === 0) return allThreadItems;
    const items = withThreadContentSearchMatches(allThreadItems, threadContentMatchByKey);
    const loaded = new Set(items.map((item) => item.threadSearchKey));
    return [
      ...items,
      ...[...threadContentMatchByKey]
        .filter(([key]) => !loaded.has(key))
        .map(([key, match]) => ({
          kind: "action" as const,
          value: `search:${key}`,
          threadSearchKey: key,
          title: match.title || "Untitled chat",
          description: (
            <ThreadSearchMatchDetails
              match={match}
              computer={environmentLabelById.get(match.environmentId)}
            />
          ),
          icon: null,
          searchTerms: [match.title ?? "", match.snippet],
          threadContentMatch: match,
          run: async () => {
            await navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(scopeThreadRef(match.environmentId, match.threadId)),
            });
          },
        })),
    ];
  }, [allThreadItems, environmentLabelById, threadContentMatchByKey, navigate]);

  const pushPaletteView = useCallback(
    (view: CommandPaletteView): void => {
      browseNavigation.invalidate();
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: view.addonIcon,
          groups: view.groups,
          ...(view.initialQuery ? { initialQuery: view.initialQuery } : {}),
        },
      ]);
      clearTypedHighlight();
      setQuery(view.initialQuery ?? "");
    },
    [browseNavigation, clearTypedHighlight],
  );

  function pushView(item: CommandPaletteSubmenuItem): void {
    pushPaletteView({
      addonIcon: item.addonIcon,
      groups: "buildGroups" in item ? item.buildGroups() : item.groups,
      ...(item.initialQuery ? { initialQuery: item.initialQuery } : {}),
    });
  }

  function popView(): void {
    browseNavigation.invalidate();
    cancelRepositoryLookup();
    setAddProjectCloneFlow(null);
    setNewProjectFlow(null);
    if (viewStack.length <= 1) {
      setAddProjectEnvironmentId(null);
    } else if (newProjectFlow?.sourcesEnvironmentId) {
      // The machine switcher may have moved off the sources view's machine.
      setAddProjectEnvironmentId(newProjectFlow.sourcesEnvironmentId);
    }
    setViewStack((previousViews) => previousViews.slice(0, -1));
    chosenItemValueRef.current = null;
    setHighlightedItemValue(null);
    setQuery("");
  }

  function handleQueryChange(nextQuery: string): void {
    browseNavigation.invalidate();
    enterWaitsForRowsRef.current = false;
    if (isRemoteProjectLookingUp) cancelRepositoryLookup();
    clearTypedHighlight();
    setQuery(nextQuery);
    if (nextQuery === "" && currentView?.initialQuery) {
      popView();
    }
  }

  const startAddProjectBrowse = useCallback(
    async (environmentId: EnvironmentId): Promise<void> => {
      const initialQuery = getAddProjectInitialQueryForEnvironment(environmentId);
      const initialBrowsePath = getBrowseDirectoryPath(initialQuery);
      const browseCwd = getBrowseCwdForEnvironment(environmentId);
      const view: CommandPaletteView = {
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [],
        initialQuery,
      };

      await browseNavigation.run(
        () =>
          initialBrowsePath.length > 0
            ? prefetchBrowsePath(initialBrowsePath, environmentId, browseCwd)
            : Promise.resolve(),
        () => {
          setAddProjectEnvironmentId(environmentId);
          setAddProjectCloneFlow(null);
          pushPaletteView(view);
        },
      );
    },
    [
      browseNavigation,
      getAddProjectInitialQueryForEnvironment,
      getBrowseCwdForEnvironment,
      prefetchBrowsePath,
      pushPaletteView,
    ],
  );

  const startAddProjectClone = useCallback(
    (environmentId: EnvironmentId, source: AddProjectRemoteSource): void => {
      setAddProjectEnvironmentId(environmentId);
      setAddProjectCloneFlow({ step: "repository", environmentId, source });
      pushPaletteView({
        addonIcon: remoteProjectSourceIcon(source, ADDON_ICON_CLASS),
        groups: [],
        initialQuery: "",
      });
    },
    [pushPaletteView],
  );

  /** Folder that holds an environment's name-only projects, or null when it has none. */
  const newProjectsRootFor = useCallback(
    (environmentId: EnvironmentId | null): string | null =>
      environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
        ?.newProjectsRoot ?? null,
    [environments],
  );

  const startNewProject = useCallback(
    (environmentId: EnvironmentId, sourcesEnvironmentId: EnvironmentId | null): void => {
      setAddProjectEnvironmentId(environmentId);
      setAddProjectCloneFlow(null);
      setNewProjectFlow({ environmentId, sourcesEnvironmentId });
      setNewProjectPublishes(false);
      setNewProjectPublishKind(null);
      pushPaletteView({
        addonIcon: <FolderGit2Icon className={ADDON_ICON_CLASS} />,
        groups: [],
      });
    },
    [pushPaletteView],
  );

  // The page can show another computer, whose accounts say nothing about the project's.
  const openSourceControlSettings = useCallback(
    (environmentId: EnvironmentId) => {
      setOpen(false);
      void navigate({ to: "/settings/source-control", search: { machine: environmentId } });
    },
    [navigate, setOpen],
  );

  const buildAddProjectSourceGroups = useCallback(
    (
      environmentId: EnvironmentId,
      readinessBySource: AddProjectRemoteSourceReadiness,
    ): CommandPaletteView["groups"] => {
      const sourceItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
        {
          kind: "action",
          value: `action:add-project:${environmentId}:local`,
          searchTerms: ["local", "folder", "directory", "browse"],
          title: "Local folder",
          description: "Browse a folder on disk",
          icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => {
            await startAddProjectBrowse(environmentId);
          },
        },
      ];

      if (newProjectsRootFor(environmentId) !== null) {
        sourceItems.unshift({
          kind: "action",
          value: `action:add-project:${environmentId}:new`,
          searchTerms: ["new project", "create", "empty", "repository", "git init"],
          title: "New project",
          description: "Start a new Git repository from a name",
          icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => {
            startNewProject(environmentId, environmentId);
          },
        });
      }

      const orderedSources: ReadonlyArray<AddProjectRemoteSource> = [
        "url",
        ...sortAddProjectProviderSources(readinessBySource),
      ];

      for (const source of orderedSources) {
        const label = addProjectRemoteSourceLabel(source);
        const title = source === "url" ? "Git URL" : `${label} repository`;
        const description =
          source === "url"
            ? "Clone from a remote URL"
            : `Clone ${label} ${addProjectRemoteSourcePathHint(source)}`;
        const readiness = readinessBySource(source);
        const disabledHint = readiness.hint;

        const titleTrailingContent = readiness.ready ? undefined : (
          <span className="ml-auto">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="warning-outline"
                    size="micro"
                    onClick={() => {
                      openSourceControlSettings(environmentId);
                    }}
                  >
                    Setup Required
                  </Button>
                }
              />
              <TooltipPopup align="end" side="left">
                {disabledHint ?? "Open Settings › Source control to configure this provider."}
              </TooltipPopup>
            </Tooltip>
          </span>
        );

        if (!readiness.ready) {
          sourceItems.push({
            kind: "action",
            value: `action:add-project:${environmentId}:${source}:not-ready`,
            searchTerms: ["clone", "remote", "repository", "repo", "git", label, "setup required"],
            title,
            description,
            disabled: true,
            icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
            ...(titleTrailingContent ? { titleTrailingContent } : {}),
            run: async () => {},
          });
          continue;
        }

        sourceItems.push({
          kind: "action",
          value: `action:add-project:${environmentId}:${source}`,
          searchTerms: ["clone", "remote", "repository", "repo", "git", label],
          title,
          description,
          icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
          ...(titleTrailingContent ? { titleTrailingContent } : {}),
          keepOpen: true,
          run: async () => {
            startAddProjectClone(environmentId, source);
          },
        });
      }

      return [{ value: `sources:${environmentId}`, label: "Sources", items: sourceItems }];
    },
    [
      newProjectsRootFor,
      openSourceControlSettings,
      startAddProjectBrowse,
      startAddProjectClone,
      startNewProject,
    ],
  );

  const startAddProjectSourceSelection = useCallback(
    (environmentId: EnvironmentId): void => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Computer unavailable",
            description: `${environment?.label ?? "The selected computer"} is not connected.`,
          }),
        );
        return;
      }
      setAddProjectEnvironmentId(environmentId);
      setAddProjectCloneFlow(null);
      pushPaletteView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: buildAddProjectSourceGroups(
          environmentId,
          buildPaletteRemoteSourceReadiness(
            browseEnvironmentId === environmentId ? sourceControlDiscovery.data : null,
          ),
        ),
      });
    },
    [
      browseEnvironmentId,
      buildAddProjectSourceGroups,
      environments,
      pushPaletteView,
      sourceControlDiscovery.data,
    ],
  );

  const buildEnvironmentItem = (
    option: AddProjectEnvironmentOption,
    value: string,
    run: (environmentId: EnvironmentId) => void,
  ): CommandPaletteActionItem => ({
    kind: "action",
    value,
    searchTerms: [option.label, option.environmentId, option.isPrimary ? "this device" : ""],
    title: option.label,
    description: option.isConnected
      ? option.isPrimary
        ? "This device"
        : option.environmentId
      : option.status,
    disabled: !option.isConnected,
    icon: <EnvironmentMachineIcon kind={option.machine} className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      run(option.environmentId);
    },
  });
  const addProjectEnvironmentItems = addProjectEnvironmentOptions.map((option) =>
    buildEnvironmentItem(
      option,
      `action:add-project:environment:${option.environmentId}`,
      startAddProjectSourceSelection,
    ),
  );
  const newProjectEnvironmentOptions = addProjectEnvironmentOptions.filter(
    (option) => option.isConnected && newProjectsRootFor(option.environmentId) !== null,
  );

  const addProjectEnvironmentGroups = useMemo<CommandPaletteView["groups"]>(
    () => [
      {
        value: "environments",
        label: "Computers",
        items: addProjectEnvironmentItems,
      },
    ],
    [addProjectEnvironmentItems],
  );

  const openAddProjectFlow = useCallback(() => {
    // With no connected environment there is nothing to browse, so the only
    // useful next step is connecting one.
    if (addProjectEnvironmentOptions.length === 0) {
      setOpen(false);
      void navigate({ to: "/settings/connections" });
      return;
    }

    if (addProjectEnvironmentOptions.length > 1 || defaultAddProjectEnvironmentId === null) {
      pushPaletteView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: addProjectEnvironmentGroups,
      });
      return;
    }

    void startAddProjectSourceSelection(defaultAddProjectEnvironmentId);
  }, [
    addProjectEnvironmentGroups,
    addProjectEnvironmentOptions.length,
    defaultAddProjectEnvironmentId,
    navigate,
    pushPaletteView,
    setOpen,
    startAddProjectSourceSelection,
  ]);

  // New project starts on this device (options list it first); the name step
  // lists the other machines when there is a choice.
  const openNewProjectFlow = () => {
    const firstOption = newProjectEnvironmentOptions[0];
    if (firstOption) startNewProject(firstOption.environmentId, null);
  };

  useLayoutEffect(() => {
    if (openIntent?.kind !== "search") return;
    browseNavigation.invalidate();
    cloneLookupGeneration.current += 1;
    setIsRemoteProjectLookingUp(false);
    setAddProjectCloneFlow(null);
    setNewProjectFlow(null);
    setViewStack([]);
    setLinkedThreadSearch(openIntent);
    setQuery(openIntent.query);
    clearOpenIntent();
  }, [browseNavigation, clearOpenIntent, openIntent]);

  useLayoutEffect(() => {
    if (openIntent?.kind !== "add-project") {
      return;
    }
    clearOpenIntent();
    openAddProjectFlow();
  }, [clearOpenIntent, openAddProjectFlow, openIntent]);

  useLayoutEffect(() => {
    if (openIntent?.kind !== "new-thread-in" || projectThreadItems.length === 0) {
      return;
    }
    clearOpenIntent();
    browseNavigation.invalidate();
    setAddProjectCloneFlow(null);
    setNewProjectFlow(null);
    setViewStack([]);
    setQuery("");
    // projectThreadItems already lists the current project first.
    pushPaletteView({
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: "projects", label: "Projects", items: projectThreadItems }],
    });
  }, [clearOpenIntent, browseNavigation, openIntent, projectThreadItems, pushPaletteView]);

  const focusComposer = useStableCallback(() => composerHandleRef?.current?.focusAtEnd());
  const [uiMode, setUiMode] = useUiMode();
  const actionItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [];
  // Listed with the other appearance actions, so the list opens on starting a chat.
  const appearanceItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    ...buildLayoutActions({
      settings: clientSettings,
      icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
      updateSettings: updateClientSettings,
    }),
    {
      kind: "action",
      value: "action:keyboard-shortcuts",
      title: "Keyboard shortcuts",
      description: "Search your current bindings",
      searchTerms: ["keyboard shortcuts", "cheat sheet", "help", "keybindings", "hotkeys"],
      icon: <KeyboardIcon className={ITEM_ICON_CLASS} />,
      titleTrailingContent: (
        <CommandShortcut>
          {isMacPlatform(navigator.platform) ? "⇧⌘/" : "Ctrl+Shift+/"}
        </CommandShortcut>
      ),
      keepOpen: true,
      run: async () => openOverlayMode("shortcuts"),
    },
    {
      kind: "action",
      value: "action:toggle-discord-mode",
      title: "Toggle Discord mode",
      searchTerms: [
        "discord",
        "interface",
        "appearance",
        "channels",
        uiMode === "discord" ? "off" : "on",
      ],
      icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        setUiMode(uiMode === "discord" ? "default" : "discord");
      },
    },
    {
      kind: "action",
      value: "action:casual-voice",
      title: "Casual voice",
      description: clientSettings.casualVoice
        ? "On. Replies are rewritten in either layout."
        : "Off. Replies stay as the agent wrote them.",
      searchTerms: ["casual voice", "rewrite", "steer", "experimental", "preview"],
      icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        updateClientSettings({
          casualVoice: !clientSettings.casualVoice,
        });
      },
    },
  ];

  if (activeThread || activeDraftThread) {
    actionItems.push({
      kind: "action",
      value: "action:focus-composer",
      title: "Focus composer",
      searchTerms: ["focus composer", "write", "type", "prompt", "message", "input"],
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      // The dialog's finalFocus restores the composer after it releases inert.
      run: async () => {
        focusComposer();
      },
    });
  }

  // A new chat has no project, like Claude Code and Codex.
  if (scratchTargetEnvironmentId !== null || preferredNewChatProject) {
    actionItems.push({
      kind: "action",
      value: "action:new-thread-without-project",
      searchTerms: ["new chat", "new thread", "no project", "without project", "none", "chat"],
      title: "New chat",
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.new",
      run: async () => {
        if (scratchTargetEnvironmentId !== null) {
          await startScratchThread(scratchTargetEnvironmentId);
        } else if (preferredNewChatProject) {
          await handleNewThread(
            scopeProjectRef(preferredNewChatProject.environmentId, preferredNewChatProject.id),
          );
        }
      },
    });
  }

  if (projects.length > 0) {
    const preferredEntry = projectPickerEntries.find((entry) => entry.isPreferred);
    const activeProject =
      preferredEntry?.targetProject ??
      projects.find((project) => project.id === currentProjectId) ??
      null;
    // A chat without a project already has "New chat" above; "New thread in
    // No project" would be the same action under the scratch folder's name.
    const activeProjectTitle =
      activeProject !== null &&
      scratchTargetEnvironmentId !== null &&
      isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId))
        ? null
        : (preferredEntry?.group.displayName ??
          (currentProjectId ? (projectTitleById.get(currentProjectId) ?? null) : null));

    if (activeProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-thread",
        searchTerms: ["new thread", "new chat", "chat", "create", "draft"],
        title: (
          <>
            New chat in <span className="font-semibold">{activeProjectTitle}</span>
          </>
        ),
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.newLocal",
        run: async () => {
          await startNewThreadFromContext({
            activeDraftThread,
            activeThread: activeThread ?? undefined,
            defaultProjectRef,
            handleNewThread,
          });
        },
      });
    }

    actionItems.push({
      kind: "submenu",
      value: "action:new-thread-in",
      searchTerms: ["new thread", "new chat", "project", "pick", "choose", "select"],
      title: "New chat in…",
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
      groups: [{ value: "projects", label: "Projects", items: projectThreadItems }],
    });
  }

  actionItems.push({
    ...pinnedMessagesView,
    kind: "submenu",
    value: "action:pinned-messages",
    title: "Pinned messages",
    searchTerms: ["pinned messages", "find pins", "bookmarks", "saved replies"],
    icon: <PinIcon className={ITEM_ICON_CLASS} />,
  });

  if (activeThreadId && supportsThreadFind) {
    actionItems.push({
      kind: "action",
      value: "find-current-thread",
      title: "Find in current chat",
      searchTerms: ["find", "search", "messages", "plans", "thread"],
      icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.find",
      run: async () => {
        requestThreadFindOpen();
      },
    });
  }

  if (activeThreadId) {
    actionItems.push({
      kind: "action",
      value: "links-current-thread",
      title: "Links in current chat",
      searchTerms: ["links", "urls", "addresses", "web pages"],
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        requestThreadLinksOpen();
      },
    });
  }

  if (paletteRouteTarget !== null) {
    actionItems.push({
      kind: "action",
      value: "action:debug",
      title: "Debug runtime bug",
      searchTerms: ["debug", "/debug", "runtime", "logs"],
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      run: startDebug,
    });
  }

  // Read once per open: the palette is a snapshot of the composer, not a live view of it.
  const promptLinkTarget = paletteRouteTarget
    ? paletteRouteTarget.kind === "server"
      ? paletteRouteTarget.threadRef
      : paletteRouteTarget.draftId
    : null;
  const promptLinkProjectRef = activeThread ?? activeDraftThread;
  const promptLinkInput =
    promptLinkTarget === null
      ? null
      : {
          target: promptLinkTarget,
          project: projects.find(
            (project) =>
              project.environmentId === promptLinkProjectRef?.environmentId &&
              project.id === promptLinkProjectRef.projectId,
          ),
          providers:
            environments.find(
              (environment) => environment.environmentId === promptLinkProjectRef?.environmentId,
            )?.serverConfig?.providers ?? [],
          threadModelSelection: activeThread?.modelSelection ?? null,
        };
  const plainPromptLink = promptLinkInput
    ? composerPromptLink({ ...promptLinkInput, withContext: false })
    : null;
  if (promptLinkInput !== null && plainPromptLink !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-prompt-link",
      searchTerms: ["copy", "share", "prompt", "link"],
      title: "Copy prompt link",
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      run: () => copyPromptLink(plainPromptLink),
    });
    if (promptLinkRepositoryOf(promptLinkInput.project) !== null) {
      const contextLink = composerPromptLink({ ...promptLinkInput, withContext: true });
      if (contextLink !== null) {
        actionItems.push({
          kind: "action",
          value: "action:copy-prompt-link-with-context",
          searchTerms: ["copy", "share", "prompt", "link", "repository", "model"],
          title: "Copy prompt link with repo and model",
          icon: <LinkIcon className={ITEM_ICON_CLASS} />,
          run: () => copyPromptLink(contextLink),
        });
      }
    }
  }

  if (activeThreadReferenceCopyTarget !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-thread-reference",
      searchTerms: ["copy", "pull request", "pr link", "thread id", "chat id", "reference"],
      title:
        activeThreadReferenceCopyTarget.kind === "pull-request" ? "Copy PR link" : "Copy chat ID",
      description:
        activeThreadReferenceCopyTarget.kind === "pull-request"
          ? privateLabel(
              "PR",
              activeThreadReferenceCopyTarget.value,
              activeThreadReferenceCopyTarget.value,
            )
          : activeThreadReferenceCopyTarget.value,
      icon: <LinkIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "thread.copyReference",
      run: copyActiveThreadReference,
    });
  }

  if (lastReply !== null) {
    actionItems.push({
      kind: "action",
      value: "action:copy-last-reply",
      title: "Copy last reply",
      searchTerms: ["copy", "last reply", "latest response", "answer", "markdown"],
      icon: <CopyIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        if (await writeTextToClipboard(renderCodexDirectivesForCopy(lastReply), "reply")) {
          toastManager.add({ type: "success", title: "Reply copied" });
        }
      },
    });
  }

  if (activeThread && terminalHandoff.showAction) {
    actionItems.push({
      kind: "action",
      value: "action:open-terminal",
      title: "Open in Terminal",
      description: terminalHandoff.unavailableReason ?? "Continue this chat in your CLI",
      icon: <FolderIcon className={ITEM_ICON_CLASS} />,
      searchTerms: ["terminal", "cli", "resume", "handoff"],
      disabled:
        !terminalHandoff.allowed ||
        terminalHandoff.unavailableReason !== null ||
        terminalHandoff.status?.phase !== "here",
      run: () => terminalHandoff.open(),
    });
  }

  // "Send to <bot>…" for the open chat, when its server has bots and it is not a bot's own chat.
  const activeThreadBots = serverBotsView(activeThreadServerConfig);
  if (
    activeThread &&
    activeThreadBots.active &&
    botForThread(activeThreadBots, activeThread.id) === undefined
  ) {
    for (const savedBot of activeThreadBots.list) {
      const bot = displayBot(savedBot, privateLabel);
      const { environmentId, id: threadId } = activeThread;
      actionItems.push({
        kind: "action",
        value: `action:send-to-bot:${bot.id}`,
        searchTerms: ["send", "bot", "share", "message", bot.name],
        title: sendToBotLabel(bot.name),
        icon: <BotsIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          openSendToBot(environmentId, threadId, bot.id);
        },
      });
    }
  }

  if (
    activeThread !== null &&
    threadPullRequestLinkMode(activeThreadServerConfig?.environment.capabilities) !== "unsupported"
  ) {
    const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    actionItems.push({
      kind: "action",
      value: "action:link-pull-request",
      searchTerms: ["link", "pull request", "pr", "attach", "stack", "thread"],
      title: "Link pull request to chat",
      icon: <PullRequestGlyph.link className={ITEM_ICON_CLASS} />,
      run: async () => {
        openLinkPullRequestDialog(threadRef);
      },
    });
    if (activeThreadServerConfig?.environment.capabilities.threadPullRequests === true) {
      actionItems.push({
        kind: "action",
        value: "action:open-thread-pull-requests",
        searchTerms: ["pull requests", "linked", "stack", "prs"],
        title: "Show linked pull requests",
        disabled: visibleThreadPullRequests(activeThread.pullRequests).length === 0,
        icon: <PullRequestGlyph.link className={ITEM_ICON_CLASS} />,
        run: async () => {
          useRightPanelStore.getState().open(threadRef, "pull-requests");
        },
      });
    }
  }

  if (activeThread) {
    const activeRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    for (const item of chatWindowMenuItems())
      actionItems.push({
        kind: "action",
        value: `action:${item.id}`,
        title: item.label,
        searchTerms: ["new window", "own window", "pop out", "detach"],
        icon: <AppWindowIcon className={ITEM_ICON_CLASS} />,
        run: async () => runChatWindowMenuItem(activeRef),
      });
  }

  if (
    activeThread &&
    !activeThread.source.comparison &&
    !activeThread.archivedAt &&
    !isChatWindow()
  ) {
    const activeRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    actionItems.push({
      kind: "submenu",
      value: "action:open-beside",
      title: "Open beside",
      description: "Choose a chat for a second pane",
      searchTerms: ["open beside", "split", "side by side", "two chats", "pane"],
      shortcutCommand: "chat.openBeside",
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      addonIcon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      buildGroups: () => [
        {
          value: "open-beside",
          label: "Chats",
          items: threadsForSecondPane(threads)
            .filter(
              (thread) =>
                !sameSplitThread(activeRef, scopeThreadRef(thread.environmentId, thread.id)),
            )
            .map((thread) => ({
              kind: "action" as const,
              value: `open-beside:${thread.environmentId}:${thread.id}`,
              title: displayThreadTitle(thread.title),
              description: projectTitleById.get(thread.projectId),
              searchTerms: [thread.title],
              icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
              run: () => openBeside(scopeThreadRef(thread.environmentId, thread.id)),
            })),
        },
      ],
    });
    const index = splitPaneIndex(splitChat, activeRef);
    if (splitChat && index !== -1) {
      actionItems.push({
        kind: "action",
        value: "action:focus-other-pane",
        title: "Focus other pane",
        searchTerms: ["split", "focus", "switch pane"],
        shortcutCommand: "chat.focusOtherPane",
        icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(splitChat.panes[index === 0 ? 1 : 0]),
            replace: true,
          });
        },
      });
    }
  }

  if (activeThread !== null) {
    const thread = activeThread;
    actionItems.push({
      kind: "action",
      value: "action:restart-agent-session",
      searchTerms: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
      title: RESTART_AGENT_LABEL,
      icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
      // Failures throw into executeItem's error toast.
      run: async () => {
        const { environmentId } = thread;
        const { stop, refresh } = restartAgentSteps(
          thread,
          projectByKey.get(`${environmentId}:${thread.projectId}`),
        );
        if (stop) {
          const stopped = await stopThreadSession({
            environmentId,
            input: { threadId: thread.id },
          });
          if (stopped._tag === "Failure") throw squashAtomCommandFailure(stopped);
        }
        toastManager.add({ type: "success", ...RESTART_AGENT_DONE });
        if (!refresh) return;
        const refreshed = await refreshProviders({ environmentId, input: refresh });
        if (refreshed._tag === "Failure") throw squashAtomCommandFailure(refreshed);
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:broadcast",
    searchTerms: [
      "broadcast",
      "message all",
      "every agent",
      "everyone",
      "subagents",
      "send to all",
    ],
    title: "Broadcast a message",
    description: "To every working or waiting agent",
    icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openBroadcast(null);
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:use-in-another-app",
    searchTerms: [
      "mcp",
      "connector",
      "another app",
      "outside agents",
      "poke",
      "claude",
      "chatgpt",
      "grok",
      "muse",
      "instinct",
      "openclaw",
      "hermes",
    ],
    title: "Use SSHCode in another app (MCP)",
    icon: <PlugIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openUseInAnotherApp(currentProjectEnvironmentId ?? primaryEnvironmentId);
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:open-file-picker",
    searchTerms: ["go to file", "open file", "file picker", "find file", "quick open"],
    title: "Go to file",
    icon: <FileSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "filePicker.toggle",
    run: async () => {
      openOverlayMode("files");
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:search-project-contents",
    searchTerms: ["search project", "find in files", "grep", "content search", "text search"],
    title: "Search project contents",
    icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "projectSearch.toggle",
    run: async () => {
      openOverlayMode("content");
    },
  });

  if (newProjectEnvironmentOptions.length > 0) {
    actionItems.push({
      kind: "action",
      value: "action:new-project",
      searchTerms: ["new project", "create project", "empty", "repository", "repo", "git init"],
      title: "New project",
      icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        openNewProjectFlow();
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:add-project",
    searchTerms: [
      "add project",
      "open",
      "existing",
      "folder",
      "directory",
      "browse",
      "clone",
      "remote",
      "repository",
      "repo",
      "git",
      // Every host's name, spelled as a word: "azure devops" searches as `azure` and `devops`.
      ...sourceControlClients.definitions.flatMap((definition) =>
        definition.pickerLabel
          .toLowerCase()
          .split(/[^a-z0-9]+/u)
          .filter(Boolean),
      ),
      "url",
      "environment",
    ],
    title: "Add project",
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      openAddProjectFlow();
    },
  });

  if (wslAddProjectEnvironmentOption) {
    actionItems.push({
      kind: "action",
      value: "action:add-project:wsl-folder",
      searchTerms: ["add project", "open", "wsl", "linux", "folder", "directory"],
      title: "Open WSL folder",
      description: wslAddProjectEnvironmentOption.label,
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        await startAddProjectBrowse(wslAddProjectEnvironmentOption.environmentId);
      },
    });
  }

  const changeThemeItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-theme",
    searchTerms: ["change theme", "appearance", "colors", "palette"],
    title: "Change theme",
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "theme.select",
    groups: [
      {
        value: "themes",
        label: "Change theme",
        items: themeCards.map(({ id, label, previews }) => ({
          kind: "action",
          value: id === null ? "theme:standard" : `theme:palette:${id}`,
          title: label,
          description: previews.length === 1 ? `For ${previews[0]!.mode} mode` : undefined,
          searchTerms: [label, "theme", "appearance"],
          icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
          titleTrailingContent: (
            <span className="flex shrink-0 items-center gap-2">
              {(themeHalves?.[resolvedTheme] ?? getThemeDefinition(theme)?.id ?? null) === id ? (
                <span className="text-xs text-muted-foreground">Current</span>
              ) : null}
              <span className="flex items-center gap-1" aria-hidden>
                {previews.map((preview) => (
                  <ThemePreviewCircle
                    key={preview.mode}
                    colors={preview.colors}
                    mode={preview.mode}
                    className="size-3 border-0"
                  />
                ))}
              </span>
            </span>
          ),
          run: async () => {
            const saved =
              previews.length === 1 && id !== null
                ? setThemeHalf(previews[0]!.mode, id)
                : setTheme(id ?? appearanceMode);
            if (!saved) {
              notifyThemeSaveFailure();
            } else if (harnessTheme) {
              // The chat on screen wears its harness's look over the saved theme.
              toastManager.add({
                id: "harness-theme-covers-theme",
                title: `${label} saved`,
                description: `This chat keeps its ${harnessTheme.definition.label} look. Change that under Harness themes in Settings › Appearance.`,
              });
            }
          },
        })),
      },
    ],
  };
  actionItems.push(changeThemeItem);

  const changeAppearanceItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-appearance",
    searchTerms: ["change appearance", "light", "dark", "system", "mode", "toggle"],
    title: "Change appearance",
    icon: <MonitorIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <MonitorIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "appearance.cycle",
    searchChildren: true,
    groups: [
      {
        value: "appearance",
        label: "Change appearance",
        items: APPEARANCE_OPTIONS.map(({ mode, label, icon: Icon }) => ({
          kind: "action",
          value: `appearance:${mode}`,
          title: `Appearance: ${label}`,
          searchTerms: [`Appearance ${label}`, label, "appearance", "mode"],
          icon: <Icon className={ITEM_ICON_CLASS} />,
          titleTrailingContent:
            appearanceMode === mode ? (
              <span className="text-xs text-muted-foreground">Current</span>
            ) : undefined,
          run: async () => {
            if (!setAppearanceMode(mode)) notifyThemeSaveFailure();
          },
        })),
      },
    ],
  };
  actionItems.push(changeAppearanceItem, ...appearanceItems);

  useLayoutEffect(() => {
    if (openIntent?.kind !== "change-theme" && openIntent?.kind !== "pinned-messages") return;
    clearOpenIntent();
    browseNavigation.invalidate();
    cloneLookupGeneration.current += 1;
    setIsRemoteProjectLookingUp(false);
    setAddProjectCloneFlow(null);
    setNewProjectFlow(null);
    setViewStack([]);
    pushPaletteView(
      openIntent.kind === "pinned-messages"
        ? pinnedMessagesView
        : {
            addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
            groups: [{ value: "themes", label: "Change theme", items: [] }],
          },
    );
  }, [browseNavigation, clearOpenIntent, openIntent, pushPaletteView]);

  actionItems.push({
    kind: "action",
    value: "action:harness-themes",
    searchTerms: [
      "harness themes",
      "codex",
      "claude",
      "grok",
      "muse",
      "mistral",
      "vibe",
      "qwen",
      "appearance",
      "look",
    ],
    title: harnessThemeSettings.enabled ? "Turn off harness themes" : "Turn on harness themes",
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const saved = updateHarnessThemeSettings((current) => ({
        ...current,
        enabled: !current.enabled,
      }));
      if (!saved) notifyThemeSaveFailure();
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:theme-editor",
    searchTerms: ["theme", "appearance", "colors", "palette", "customize"],
    title: "Toggle theme editor",
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "themeEditor.toggle",
    run: async () => {
      toggleThemeEditorForTheme({
        theme,
        themeHalves,
        initialAppearance: resolvedTheme,
      });
    },
  });

  if (
    environments.some(
      (environment) => environment.serverConfig?.environment.capabilities.pullRequests === true,
    )
  ) {
    actionItems.push({
      kind: "action",
      value: "action:pull-requests",
      searchTerms: ["pull requests", "prs", "pr", "github", "review", "merge", "branch"],
      title: "Open pull requests",
      icon: <PullRequestGlyph.pullRequest className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:board",
    searchTerms: ["board", "boxes", "all chats"],
    title: "Open Board",
    icon: <LayoutGridIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/board" });
    },
  });

  if (overviewEnabled) {
    actionItems.push({
      kind: "action",
      value: "action:overview",
      searchTerms: ["overview", "briefing", "summary"],
      title: "Open Overview",
      icon: <NewspaperIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/overview" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:notes",
    searchTerms: ["notes", "ideas", "checklist"],
    title: "Open notes",
    icon: <ListChecksIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "notes.open",
    run: async () => {
      await navigate({ to: "/notes" });
    },
  });

  if (
    environments.some((environment) => environment.serverConfig?.settings.workflowsBeta === true)
  ) {
    actionItems.push({
      kind: "action",
      value: "action:workflows",
      searchTerms: ["workflows", "agents", "team", "graph", "beta"],
      title: "Open workflows",
      icon: <WorkflowIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/workflows" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:usage",
    searchTerms: ["usage", "use", "tokens", "cost", "spend", "limits", "stats", "analytics"],
    title: "Open usage",
    icon: <ChartNoAxesColumnIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "usage.open",
    run: async () => {
      await navigate({ to: "/usage" });
    },
  });

  if (wrappedYear !== null) {
    actionItems.push({
      kind: "action",
      value: "action:wrapped",
      searchTerms: ["wrapped", "year", "review", "recap", "stats", String(wrappedYear)],
      title: `Your ${wrappedYear} in SSHCode`,
      icon: <MountainIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/wrapped" });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:settings",
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
    title: "Open settings",
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings" });
    },
  });

  actionItems.push({
    kind: "submenu",
    value: "action:settings-sections",
    title: "Go to settings section",
    searchTerms: ["settings sections", "preferences", "configuration"],
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <SettingsIcon className={ADDON_ICON_CLASS} />,
    searchChildren: true,
    groups: [
      {
        value: "settings-sections",
        label: "Settings",
        items: buildSettingsSectionActions({
          availableItems: availableSettingsSearchItems,
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          navigate: async (to) => {
            await navigate({ to });
          },
        }),
      },
    ],
  });

  // Target the active thread or draft's project, falling back to the first
  // sidebar group. The scratch folder behind chats without a project is not a
  // project to configure, so such a chat offers no project settings.
  const isScratchGroup = (group: (typeof projectGroups)[number]) =>
    group.memberProjects.every((member) =>
      isScratchProject(member, scratchWorkspaceRootFor(member.environmentId)),
    );
  const activeProjectGroup = contextualProjectRef
    ? projectGroupByTargetKey.get(
        `${contextualProjectRef.environmentId}:${contextualProjectRef.projectId}`,
      )
    : undefined;
  const contextualProjectGroup =
    activeProjectGroup !== undefined
      ? isScratchGroup(activeProjectGroup)
        ? null
        : activeProjectGroup
      : (projectGroups.find((group) => !isScratchGroup(group)) ?? null);
  if (contextualProjectGroup) {
    actionItems.push({
      kind: "action",
      value: "action:project-settings",
      searchTerms: [
        "project",
        "settings",
        "name",
        "icon",
        "scripts",
        "model",
        "workspace",
        "grouping",
        "checkout",
        "remove",
        "t3.json",
      ],
      title: "Project settings",
      description: contextualProjectGroup.displayName,
      icon: <FolderIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/projects/$projectKey",
          params: { projectKey: contextualProjectGroup.projectKey },
        });
      },
    });
  }

  const recentActionItems = recentPaletteActionItems(actionItems, recentActionValues);
  const actionRegistry = commandPaletteActionRegistry(actionItems);
  const rootGroups = buildRootGroups({ actionItems, recentThreadItems, recentActionItems });
  const settingsSearchItems = useMemo<CommandPaletteActionItem[]>(
    () =>
      searchSettings(deferredQuery, availableSettingsSearchItems).map((item) => ({
        kind: "action",
        value: `setting:${item.id}`,
        searchTerms: [item.title, SETTINGS_SECTION_LABELS[item.to], ...(item.searchTerms ?? [])],
        title: item.title,
        titleTrailingContent: (
          <span className="max-w-2/5 truncate text-xs text-muted-foreground">
            {SETTINGS_SECTION_LABELS[item.to]}
          </span>
        ),
        ...(item.secondary ? { secondary: true } : {}),
        icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          await navigate({
            to: item.to,
            hash: item.targetId ?? item.id,
            replace: pathname === item.to,
            hashScrollIntoView: false,
          });
        },
      })),
    [availableSettingsSearchItems, deferredQuery, navigate, pathname],
  );
  const sourceSelectionViewValue =
    addProjectEnvironmentId === null ? null : `sources:${addProjectEnvironmentId}`;
  const activeGroups =
    addProjectEnvironmentId !== null &&
    currentView !== null &&
    currentView.groups[0]?.value === sourceSelectionViewValue
      ? buildAddProjectSourceGroups(
          addProjectEnvironmentId,
          buildPaletteRemoteSourceReadiness(sourceControlDiscovery.data),
        )
      : currentView?.groups[0]?.value === "themes"
        ? changeThemeItem.groups
        : currentView?.groups[0]?.value === "appearance"
          ? changeAppearanceItem.groups
          : (currentView?.groups ?? rootGroups);

  const filteredGroups = filterCommandPaletteGroups({
    activeGroups,
    privacy,
    query: chatFilter?.query ?? deferredQuery,
    onlyChats: chatFilter !== null,
    heldChatKeys,
    isInSubmenu: currentView !== null,
    projectSearchItems: projectSearchItems,
    settingsSearchItems,
    threadSearchItems:
      linkedThreadSearch?.linkedThreads && deferredQuery === linkedThreadSearch.query
        ? buildLinkedThreadActionItems({
            ...linkedThreadSearch.linkedThreads,
            query: linkedThreadSearch.query,
            icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
            runThread: async (thread) => {
              await navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
              });
            },
          })
        : threadSearchItems,
  });

  const handleAddProjectForEnvironment = useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly rawCwd: string;
      readonly platform: string;
      readonly currentProjectCwd: string | null;
    }) => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Computer unavailable",
            description: `${environment?.label ?? "The selected computer"} is not connected.`,
          }),
        );
        return;
      }
      const rawCwd = input.rawCwd;

      if (isUnsupportedWindowsProjectPath(rawCwd.trim(), input.platform)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not add project",
            description: "Windows-style paths are only supported on Windows.",
          }),
        );
        return;
      }

      if (isExplicitRelativeProjectPath(rawCwd.trim()) && !input.currentProjectCwd) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not add project",
            description: "Relative paths require an active project.",
          }),
        );
        return;
      }

      const cwd = resolveProjectPathForDispatch(rawCwd, input.currentProjectCwd);
      if (cwd.length === 0) return;

      const existing = findProjectByPath(
        projects.filter((project) => project.environmentId === input.environmentId),
        cwd,
      );
      if (existing) {
        const latestThread = getLatestThreadForProject(
          personThreads.filter((thread) => thread.environmentId === existing.environmentId),
          existing.id,
          clientSettings.sidebarThreadSortOrder,
        );
        if (latestThread && latestThread.settledOverride !== "settled") {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(latestThread.environmentId, latestThread.id),
            ),
          });
        } else {
          const navigationResult = await settlePromise(() =>
            handleNewThread(scopeProjectRef(existing.environmentId, existing.id)),
          );
          if (navigationResult._tag === "Failure") {
            const error = squashAtomCommandFailure(navigationResult);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not open project",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
            return;
          }
        }
        closeWhenDone();
        return;
      }

      if (!readEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Cannot add project",
            description: "This connection cannot add projects.",
          }),
        );
        return;
      }
      if (addingProjectRef.current) return;
      addingProjectRef.current = true;
      const addFolder = () =>
        sendOnceWithinMinutes(["add folder", input.environmentId, cwd], async (id) => {
          const projectId = ProjectId.make(id);
          const result = await createProject({
            environmentId: input.environmentId,
            input: {
              commandId: CommandId.make(id),
              projectId,
              title: inferProjectTitleFromPath(cwd),
              workspaceRoot: cwd,
              createWorkspaceRootIfMissing: true,
              defaultModelSelection: null,
            },
          });
          return mapAtomCommandResult(result, (project) => ({
            projectId,
            removedSince: Boolean(project?.deletedAt),
          }));
        });
      let createResult = await addFolder();
      // The unanswered first try had arrived, and its project was removed since. The computer
      // answers with that one, so ask for a new project.
      if (createResult._tag === "Success" && createResult.value.removedSince)
        createResult = await addFolder();
      if (createResult._tag === "Failure") {
        addingProjectRef.current = false;
        toastCommandFailure(createResult, "Could not add project", {
          unconfirmed: "Check the project list before adding this folder again.",
        });
        return;
      }
      const { projectId } = createResult.value;

      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(input.environmentId, projectId)),
      );
      addingProjectRef.current = false;
      if (navigationResult._tag === "Failure") {
        const error = squashAtomCommandFailure(navigationResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not add project",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
        return;
      }
      closeWhenDone();
    },
    [
      closeWhenDone,
      handleNewThread,
      createProject,
      environments,
      navigate,
      primaryEnvironmentId,
      projects,
      providers,
      clientSettings.sidebarThreadSortOrder,
      personThreads,
    ],
  );

  const handleAddProject = useCallback(
    async (rawCwd: string) => {
      if (!browseEnvironmentId) return;
      await handleAddProjectForEnvironment({
        environmentId: browseEnvironmentId,
        rawCwd,
        platform: browseEnvironmentPlatform,
        currentProjectCwd: currentProjectCwdForBrowse,
      });
    },
    [
      browseEnvironmentId,
      browseEnvironmentPlatform,
      currentProjectCwdForBrowse,
      handleAddProjectForEnvironment,
    ],
  );

  const newProjectPublishTargets =
    newProjectFlow === null ? [] : getNewProjectPublishTargets(sourceControlDiscovery.data ?? null);
  const newProjectPublishTarget = getNewProjectPublishTarget(
    newProjectPublishTargets,
    newProjectPublishKind,
  );
  const newProjectName = query.trim();
  const canSubmitNewProject =
    newProjectFlow !== null &&
    newProjectName.length > 0 &&
    !isCreatingNewProject &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);

  async function submitNewProject(): Promise<void> {
    if (newProjectFlow === null || !canSubmitNewProject || newProjectSubmittingRef.current) {
      return;
    }
    newProjectSubmittingRef.current = true;
    setIsCreatingNewProject(true);
    await createNewProject({
      environmentId: newProjectFlow.environmentId,
      name: newProjectName,
      publishTo: newProjectPublishes ? newProjectPublishTarget : null,
    })
      .then((created) => {
        if (created) closeWhenDone();
      })
      .finally(() => {
        newProjectSubmittingRef.current = false;
        setIsCreatingNewProject(false);
      });
  }

  function getDefaultCloneParentPath(environmentId: EnvironmentId): string {
    return getAddProjectInitialQueryForEnvironment(environmentId);
  }

  async function submitAddProjectCloneFlow(destinationPathInput?: string): Promise<void> {
    if (!addProjectCloneFlow) {
      return;
    }
    if (!canCreateProjectInEnvironment(browseEnvironment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Computer unavailable",
          description: `${browseEnvironment?.label ?? "The selected computer"} is not connected.`,
        }),
      );
      return;
    }

    if (addProjectCloneFlow.step === "repository") {
      const rawRepository = query.trim();
      if (rawRepository.length === 0 || isRemoteProjectLookingUp) {
        return;
      }

      const provider = addProjectRemoteSourceProvider(addProjectCloneFlow.source);
      if (!provider) {
        const destinationPath = getCloneDestinationPath(
          getDefaultCloneParentPath(addProjectCloneFlow.environmentId),
          getCloneDirectoryName(rawRepository),
        );
        setAddProjectCloneFlow({
          step: "confirm",
          environmentId: addProjectCloneFlow.environmentId,
          source: addProjectCloneFlow.source,
          repositoryInput: rawRepository,
          repository: null,
          remoteUrl: normalizePastedCloneUrl(rawRepository),
        });
        setHighlightedItemValue(null);
        setQuery(destinationPath);
        setBrowseGeneration((generation) => generation + 1);
        return;
      }

      setIsRemoteProjectLookingUp(true);
      const lookupGeneration = ++cloneLookupGeneration.current;
      const lookupResult = await lookupRepository({
        environmentId: addProjectCloneFlow.environmentId,
        input: {
          provider,
          repository: rawRepository,
        },
      });
      if (lookupGeneration !== cloneLookupGeneration.current) return;
      setIsRemoteProjectLookingUp(false);
      if (lookupResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(lookupResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not find the repository",
              description: errorMessage(squashAtomCommandFailure(lookupResult)),
            }),
          );
        }
        return;
      }
      const repository = lookupResult.value;
      const destinationPath = getCloneDestinationPath(
        getDefaultCloneParentPath(addProjectCloneFlow.environmentId),
        getCloneDirectoryName(repository.nameWithOwner),
      );
      setAddProjectCloneFlow({
        step: "confirm",
        environmentId: addProjectCloneFlow.environmentId,
        source: addProjectCloneFlow.source,
        repositoryInput: rawRepository,
        repository,
        remoteUrl: getDefaultCloneUrl(repository),
      });
      setHighlightedItemValue(null);
      setQuery(destinationPath);
      setBrowseGeneration((generation) => generation + 1);
      return;
    }

    const rawDestination = (destinationPathInput ?? query).trim();
    if (
      !readEnvironmentScope(addProjectCloneFlow.environmentId, AuthSourceControlWriteScope) ||
      !readEnvironmentScope(addProjectCloneFlow.environmentId, AuthOrchestrationOperateScope)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Clone unavailable",
          description: "This connection needs permission to write source control and add projects.",
        }),
      );
      return;
    }
    if (rawDestination.length === 0 || isRemoteProjectCloning) return;

    if (isUnsupportedWindowsProjectPath(rawDestination, browseEnvironmentPlatform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Clone failed",
          description: "Windows-style paths are only supported on Windows.",
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawDestination) && !currentProjectCwdForBrowse) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Clone failed",
          description: "Relative paths require an active project.",
        }),
      );
      return;
    }

    const destinationPath = resolveProjectPathForDispatch(
      rawDestination,
      currentProjectCwdForBrowse,
    );
    if (destinationPath.length === 0) {
      return;
    }

    // Older servers only offer the blocking clone: the palette has to wait
    // for git so it can add the project afterwards.
    if (browseEnvironment?.serverConfig?.environment.capabilities.projectCloneTracking !== true) {
      setIsRemoteProjectCloning(true);
      const cloneResult = await cloneRepository({
        environmentId: addProjectCloneFlow.environmentId,
        input: {
          remoteUrl: addProjectCloneFlow.remoteUrl,
          destinationPath,
        },
      });
      setIsRemoteProjectCloning(false);
      if (cloneResult._tag === "Failure") {
        toastCommandFailure(cloneResult, "Clone failed", {
          unconfirmed: "Check the destination folder before cloning again.",
        });
        return;
      }
      await handleAddProject(cloneResult.value.cwd);
      return;
    }

    // The server creates the project and clones in the background; progress
    // shows in a toast and in the draft's composer banner, so the palette
    // closes as soon as the clone is under way. Only problems found before
    // git runs (bad destination, unknown repository) come back here.
    const projectId = newProjectId();
    setIsRemoteProjectCloning(true);
    const startResult = await startProjectClone({
      environmentId: addProjectCloneFlow.environmentId,
      input: {
        projectId,
        title: inferProjectTitleFromPath(destinationPath),
        createdAt: new Date().toISOString(),
        remoteUrl: addProjectCloneFlow.remoteUrl,
        destinationPath,
      },
    });
    setIsRemoteProjectCloning(false);
    if (startResult._tag === "Failure") {
      toastCommandFailure(startResult, "Clone failed", {
        unconfirmed: "Check the project list before cloning again.",
      });
      return;
    }
    closeWhenDone();
    const projectRef = scopeProjectRef(addProjectCloneFlow.environmentId, projectId);
    // The create event usually lands before this call returns; give the shell
    // stream a moment so the draft opens with its project resolved instead of
    // flashing the project picker.
    await waitForProject(projectRef, 3_000).catch(() => null);
    const navigationResult = await settlePromise(() => handleNewThread(projectRef));
    if (navigationResult._tag === "Failure") {
      const error = squashAtomCommandFailure(navigationResult);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open project",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    }
  }

  const browseTo = useCallback(
    async (name: string): Promise<void> => {
      const nextQuery = pinnedCloneDirectoryName
        ? getCloneDestinationBrowsePath({
            browseDirectoryPath: browsePath.directoryPath,
            selectedDirectoryName: name,
            cloneDirectoryName: pinnedCloneDirectoryName,
            caseSensitive: !isWindowsPlatform(browseEnvironmentPlatform),
          })
        : appendBrowsePathSegment(folderQuery, name);
      await browseNavigation.run(
        () => prefetchBrowsePath(getBrowseDirectoryPath(nextQuery)),
        () => {
          setHighlightedItemValue(null);
          setQuery(nextQuery);
          setBrowseGeneration((generation) => generation + 1);
        },
      );
    },
    [
      browseNavigation,
      browseEnvironmentPlatform,
      browsePath.directoryPath,
      pinnedCloneDirectoryName,
      prefetchBrowsePath,
      folderQuery,
      setBrowseGeneration,
      setHighlightedItemValue,
    ],
  );

  const browseUp = useCallback(async (): Promise<void> => {
    const parentPath = browsePath.parentPath;
    if (parentPath === null) {
      return;
    }

    const nextQuery = getCloneDestinationPath(parentPath, pinnedCloneDirectoryName);
    await browseNavigation.run(
      () => prefetchBrowsePath(parentPath),
      () => {
        setHighlightedItemValue(null);
        setQuery(nextQuery);
        setBrowseGeneration((generation) => generation + 1);
      },
    );
  }, [
    browseNavigation,
    browsePath.parentPath,
    pinnedCloneDirectoryName,
    prefetchBrowsePath,
    setBrowseGeneration,
    setHighlightedItemValue,
  ]);

  // Resolve the add-project path from browse data when available. When the
  // query has a trailing separator (e.g. "~/projects/foo/"), parentPath is the
  // directory itself. Otherwise the user typed a partial leaf name, so we need
  // the exact browse entry's fullPath or fall back to the raw query.
  const resolvedAddProjectPath = hasTrailingPathSeparator(folderQuery)
    ? (browseResult?.parentPath ?? folderQuery.trim())
    : (exactBrowseEntry?.fullPath ?? folderQuery.trim());

  const canBrowseUp = !relativePathNeedsActiveProject && browsePath.canBrowseUp;

  const browseGroups = buildBrowseGroups({
    browseEntries: visibleBrowseEntries,
    browseQuery: query,
    canBrowseUp,
    upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
    directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
    browseUp,
    browseTo,
  });
  const cloneDestinationBrowseGroups = useMemo(
    () =>
      browseGroups.map((group) =>
        group.value === "directories" ? { ...group, label: "Select where to clone" } : group,
      ),
    [browseGroups],
  );

  const remoteProjectContext = useMemo(() => {
    if (addProjectCloneFlow?.step !== "confirm") {
      return null;
    }

    return {
      title: addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.repositoryInput,
      description: addProjectCloneFlow.repository?.url ?? addProjectCloneFlow.remoteUrl,
      icon: remoteProjectSourceIcon(addProjectCloneFlow.source, ITEM_ICON_CLASS),
    };
  }, [addProjectCloneFlow]);

  const newProjectsRoot = newProjectFlow ? newProjectsRootFor(newProjectFlow.environmentId) : null;
  const newProjectPathPreview =
    newProjectsRoot === null ? null : getNewProjectPathPreview(newProjectsRoot, newProjectName);
  const newProjectPublishToggleValue = "new-project:publish";
  // The name step's way out to folders and clones, for the selected machine.
  // It replaces the name step (and a sources view for another machine under
  // it), so Back returns to wherever New project was opened from.
  const showExistingProjectSources = useStableCallback((environmentId: EnvironmentId) => {
    const sourcesEnvironmentId = newProjectFlow?.sourcesEnvironmentId ?? null;
    if (sourcesEnvironmentId === environmentId) {
      popView();
      return;
    }
    if (sourcesEnvironmentId !== null) {
      setViewStack((previousViews) => previousViews.slice(0, -1));
    }
    popView();
    startAddProjectSourceSelection(environmentId);
  });
  // Switching machines keeps the typed name; the GitHub option follows the
  // machine because source control discovery reads addProjectEnvironmentId.
  const switchNewProjectEnvironment = (environmentId: EnvironmentId) => {
    setNewProjectFlow((flow) => (flow === null ? flow : { ...flow, environmentId }));
    setAddProjectEnvironmentId(environmentId);
  };
  const selectedNewProjectEnvironment =
    newProjectFlow === null
      ? undefined
      : newProjectEnvironmentOptions.find(
          (option) => option.environmentId === newProjectFlow.environmentId,
        );
  // Shown when there is a choice, or when the selected machine went away and
  // another one can take over.
  const showNewProjectMachines =
    newProjectFlow !== null &&
    (newProjectEnvironmentOptions.length > 1 ||
      (selectedNewProjectEnvironment === undefined && newProjectEnvironmentOptions.length > 0));
  const newProjectEnvironmentLabel = showNewProjectMachines
    ? (selectedNewProjectEnvironment?.label ??
      environmentLabelById.get(newProjectFlow.environmentId) ??
      null)
    : null;
  const newProjectMachineGroup: CommandPaletteView["groups"][number] | null =
    !showNewProjectMachines || newProjectFlow === null
      ? null
      : {
          value: "new-project-machines",
          label: "Computers",
          items: newProjectEnvironmentOptions.map((option) => ({
            ...buildEnvironmentItem(
              option,
              `new-project:environment:${option.environmentId}`,
              switchNewProjectEnvironment,
            ),
            // The create in flight keeps the machine it started on.
            ...(isCreatingNewProject ? { disabled: true } : {}),
            ...(option.environmentId === newProjectFlow.environmentId
              ? {
                  titleTrailingContent: (
                    <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground/70" />
                  ),
                }
              : {}),
          })),
        };
  const newProjectExistingGroup: CommandPaletteView["groups"][number] | null =
    newProjectFlow === null
      ? null
      : {
          value: "new-project-existing",
          label: "",
          items: [
            {
              kind: "action",
              value: "new-project:existing",
              searchTerms: [],
              title: "Add existing project",
              description: "Open a folder or clone a repository",
              icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
              titleTrailingContent: (
                <ChevronRightIcon className="-me-0.5 ms-auto size-4 shrink-0 text-muted-foreground/70" />
              ),
              keepOpen: true,
              run: async () => {
                showExistingProjectSources(newProjectFlow.environmentId);
              },
            },
          ],
        };
  const newProjectOptionGroups: CommandPaletteView["groups"] =
    newProjectPublishTarget === null || newProjectPathPreview === null
      ? []
      : [
          {
            value: "new-project-options",
            label: "Options",
            items: [
              {
                kind: "action",
                value: newProjectPublishToggleValue,
                searchTerms: [],
                title:
                  newProjectPublishTargets.length > 1
                    ? "Create private repository"
                    : `Create private repository on ${newProjectPublishTarget.definition.label}`,
                description:
                  newProjectName.length > 0
                    ? getNewProjectRepository(newProjectPublishTarget, newProjectPathPreview)
                    : (newProjectPublishTarget.owner ??
                      `Your ${newProjectPublishTarget.definition.label} account`),
                icon: sourceControlHostIcon(newProjectPublishTarget.definition, ITEM_ICON_CLASS),
                titleTrailingContent: (
                  <span className="ms-auto flex items-center gap-2">
                    {newProjectPublishTargets.length > 1 ? (
                      // The row toggles on click, so the picker keeps its clicks to itself. The
                      // row also cancels pointerdown to keep focus in the input, which drops the
                      // mousedown Select opens on, so the picker opens on click instead.
                      <span
                        className="flex"
                        onClick={(event) => {
                          event.stopPropagation();
                          // React bubbles the popup's clicks here through its portal; only the
                          // trigger opens the picker.
                          if (!event.currentTarget.contains(event.target as Node)) return;
                          if (!isCreatingNewProject) setNewProjectHostPickerOpen(true);
                        }}
                      >
                        <Select
                          disabled={isCreatingNewProject}
                          open={newProjectHostPickerOpen}
                          onOpenChange={setNewProjectHostPickerOpen}
                          value={newProjectPublishTarget.definition.kind}
                          onValueChange={(kind) => {
                            if (kind !== null) setNewProjectPublishKind(kind);
                          }}
                        >
                          <SelectTrigger
                            size="xs"
                            variant="ghost"
                            aria-label="Host for the new repository"
                          >
                            <SelectValue>
                              {(kind: SourceControlProviderKind) =>
                                sourceControlClients.get(kind).label
                              }
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup align="end" alignItemWithTrigger={false}>
                            {newProjectPublishTargets.map((target) => (
                              <SelectItem
                                key={target.definition.kind}
                                hideIndicator
                                value={target.definition.kind}
                              >
                                <span className="inline-flex items-center gap-1.5">
                                  {sourceControlHostIcon(target.definition, "size-3.5")}
                                  {target.definition.label}
                                </span>
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      </span>
                    ) : null}
                    <span className="pointer-events-none flex">
                      <Checkbox checked={newProjectPublishes} tabIndex={-1} aria-hidden />
                    </span>
                  </span>
                ),
                // The create in flight keeps the choice it started with.
                ...(isCreatingNewProject ? { disabled: true } : {}),
                keepOpen: true,
                run: async () => {
                  setNewProjectPublishes((publishes) => !publishes);
                },
              },
            ],
          },
        ];

  const pins = usePinnedMessages({
    open: viewingPins,
    query: deferredQuery,
    hidden: privacy,
    heldKeys: heldChatKeys,
    threads,
    computers: environmentLabelById,
    connected: environmentIds,
    projects: projectByKey,
  });
  let displayedGroups: CommandPaletteView["groups"] = pins?.groups ?? filteredGroups;
  if (newProjectFlow !== null) {
    displayedGroups = [
      ...(newProjectMachineGroup ? [newProjectMachineGroup] : []),
      ...newProjectOptionGroups,
      ...(newProjectExistingGroup ? [newProjectExistingGroup] : []),
    ];
  } else if (addProjectCloneFlow?.step === "repository") {
    displayedGroups = [];
  } else if (addProjectCloneFlow?.step === "confirm") {
    displayedGroups = relativePathNeedsActiveProject ? [] : cloneDestinationBrowseGroups;
  } else if (isBrowsing) {
    displayedGroups = relativePathNeedsActiveProject ? [] : browseGroups;
  }
  // Keep the rows through the pointer in place even when a computer supplies a
  // later page. Keyboard navigation already follows the chosen chat by ID.
  const pointAtChat = useStableCallback((key: string | null) => {
    if (key === null) {
      if (heldChatKeys) setHeldChatKeys(undefined);
      return;
    }
    if (query !== deferredQuery || heldChatKeys?.includes(key)) return;
    const chats = displayedGroups.find(
      (group) =>
        group.value === "threads-search" ||
        group.value === "recent-threads" ||
        group.value === "pinned-messages",
    );
    const index = chats?.items.findIndex((item) => paletteItemKey(item) === key) ?? -1;
    if (chats && index >= 0) setHeldChatKeys(chats.items.slice(0, index + 1).map(paletteItemKey));
  });
  const resultRows = buildCommandPaletteRows(displayedGroups);
  const autoHighlightsFirstRow =
    !isBrowsing && !isRemoteProjectCloneFlow && newProjectFlow === null;

  const inputPlaceholder =
    newProjectFlow !== null
      ? "Project name"
      : (remoteProjectInputPlaceholder(addProjectCloneFlow) ??
        getCommandPaletteInputPlaceholder(paletteMode));
  const isSubmenu = paletteMode === "submenu" || paletteMode === "submenu-browse";
  // Only the project and folder prompts change their controls with the selected row.
  const highlightedItemValue = useAtomValue(highlight, (value) =>
    autoHighlightsFirstRow ? null : value,
  );
  const hasHighlightedBrowseItem = highlightedItemValue?.startsWith("browse:") ?? false;
  const canWriteSourceControl = useEnvironmentScope(
    addProjectCloneFlow?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canCreateClonedProject = useEnvironmentScope(
    addProjectCloneFlow?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canCloneProject = canWriteSourceControl && canCreateClonedProject;
  const isCloneDestinationStep = addProjectCloneFlow?.step === "confirm";
  const canSubmitBrowsePath =
    isBrowsing &&
    !relativePathNeedsActiveProject &&
    canCreateProject &&
    (!isCloneDestinationStep || canCloneProject) &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase);
  const willCreateProjectPath =
    canSubmitBrowsePath &&
    !isBrowsePending &&
    browseAccessError === null &&
    folderQuery.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(folderQuery) ? !browseResult : exactBrowseEntry === null);
  const useMetaForMod = isMacPlatform(navigator.platform);
  const submitModifierLabel = useMetaForMod ? "\u2318" : "Ctrl";
  const submitActionLabel = isCloneDestinationStep
    ? willCreateProjectPath
      ? "Create & Clone"
      : "Clone"
    : willCreateProjectPath
      ? "Create & Add"
      : "Add";
  const addShortcutLabel = hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter";
  const hasHighlightedNewProjectItem = newProjectFlow !== null && highlightedItemValue !== null;
  const createShortcutLabel = hasHighlightedNewProjectItem
    ? `${submitModifierLabel} Enter`
    : "Enter";
  const remoteProjectButtonLabel = addProjectCloneFlow
    ? addProjectCloneFlow.source === "url"
      ? "Continue"
      : "Lookup"
    : null;
  const isRemoteProjectPending = isRemoteProjectLookingUp || isRemoteProjectCloning;
  const canSubmitRemoteProjectFlow =
    addProjectCloneFlow?.step === "repository" &&
    query.trim().length > 0 &&
    canCreateProjectInEnvironment(browseEnvironment?.connection.phase) &&
    !isRemoteProjectPending;
  const fileManagerName = getLocalFileManagerName(navigator.platform);
  const canOpenProjectFromFileManager =
    isBrowsing &&
    browseEnvironmentId !== null &&
    // For a desktop-local (WSL) env, only offer the picker once we have resolved
    // its desktop pool instance id. Without it pickFolder can't be routed to the
    // WSL filesystem and would open the primary (Windows) picker, then add the
    // chosen Windows path against the WSL env -- a wrong-path footgun. Stay
    // hidden until the bootstrap mapping is available rather than mis-routing.
    (browseEnvironmentId === primaryEnvironmentId ||
      (browseEnvironmentIsDesktopLocal && browseDesktopInstanceId !== null)) &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined;
  const fileManagerInitialPath = useMemo(() => {
    if (!canOpenProjectFromFileManager) {
      return undefined;
    }

    const trimmedQuery = folderQuery.trim();
    if (trimmedQuery.length === 0) {
      return undefined;
    }

    const initialPath = hasTrailingPathSeparator(folderQuery)
      ? (browseResult?.parentPath ?? trimmedQuery)
      : browseDirectoryPath || trimmedQuery;

    const resolvedPath = resolveProjectPathForDispatch(initialPath, currentProjectCwdForBrowse);
    return resolvedPath.length > 0 ? resolvedPath : undefined;
  }, [
    browseDirectoryPath,
    browseResult?.parentPath,
    canOpenProjectFromFileManager,
    currentProjectCwdForBrowse,
    folderQuery,
  ]);

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function goToItem(itemIndex: number): void {
    const value = resultRows.itemValues[itemIndex] ?? null;
    highlightClearedRef.current = false;
    chosenItemValueRef.current = value;
    setHighlightedItemValue(value);
    scrollCommandPaletteRowIntoView(
      resultListRef.current,
      resultRows.rowIndexByItemIndex[itemIndex] ?? 0,
    );
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    // Enter that confirms an IME composition is part of typing.
    const isEnter =
      event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229;
    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: { modelPickerOpen: false },
    });
    if (threadJumpIndexFromCommand(command ?? "") !== null) {
      event.preventDefault();
      event.stopPropagation();
      const matchingItem = displayedGroups
        .flatMap((group) => group.items)
        .find((item) => item.shortcutCommand === command);
      if (matchingItem) {
        executeItem(matchingItem);
      }
      return;
    }
    if (command === "thread.copyReference") {
      event.preventDefault();
      event.stopPropagation();
      if (activeThreadReferenceCopyTarget === null) return;
      setOpen(false);
      void copyActiveThreadReference();
      return;
    }
    // ChatView ignores shortcuts while the palette is open, so handle find here
    // instead of letting the browser's own Find open.
    if (command === "chat.find" && activeThreadId && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      requestThreadFindOpen();
      return;
    }

    if (addProjectCloneFlow?.step === "repository" && isEnter) {
      event.preventDefault();
      void submitAddProjectCloneFlow();
      return;
    }

    // Enter creates the project unless an item below the name is
    // highlighted, in which case it runs that item. Mod+Enter always creates.
    if (
      newProjectFlow !== null &&
      isEnter &&
      (!hasHighlightedNewProjectItem || isPrimaryModifierPressed(event))
    ) {
      // Base UI would otherwise also click the highlighted row.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      void submitNewProject();
      return;
    }

    const shouldSubmitBrowsePath =
      canSubmitBrowsePath &&
      isEnter &&
      (!hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      if (isCloneDestinationStep) {
        void submitAddProjectCloneFlow(resolvedAddProjectPath);
      } else {
        void handleAddProject(resolvedAddProjectPath);
      }
      return;
    }

    if (event.key === "Backspace" && query === "" && isSubmenu) {
      event.preventDefault();
      popView();
      return;
    }

    // Base UI ignores navigation keys with modifiers, so these fallbacks do too.
    if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
    // Base UI only keeps a hidden highlight on the first row when it auto-highlights.
    const firstItemValue = autoHighlightsFirstRow ? resultRows.itemValues[0] : undefined;
    if (
      event.key === "ArrowDown" &&
      highlightClearedRef.current &&
      firstItemValue &&
      !event.nativeEvent.isComposing
    ) {
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      goToItem(0);
      return;
    }
    if (
      (event.key === "ArrowDown" || event.key === "ArrowUp") &&
      chosenItemValueRef.current !== null &&
      !event.nativeEvent.isComposing
    ) {
      const { itemValues } = resultRows;
      const index = itemValues.indexOf(chosenItemValueRef.current);
      // A moved choice follows its chat. If it left the list, start afresh.
      if (itemValues.length && (index === -1 || index !== baseHighlightIndexRef.current)) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        const from = index === -1 && step === -1 ? 0 : index;
        goToItem((from + step + itemValues.length) % itemValues.length);
        return;
      }
    }

    // Base UI clicks the highlighted row on Enter, which does nothing once the
    // virtualized list has unmounted it, so run the tracked highlight directly.
    if (isEnter) {
      if (
        autoHighlightsFirstRow &&
        highlightClearedRef.current &&
        event.currentTarget.value !== deferredQuery
      ) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        enterWaitsForRowsRef.current = true;
        return;
      }
      const highlightedItem = findHighlightedCommandPaletteItem(
        displayedGroups,
        chosenItemValueRef.current ?? registry.get(highlight) ?? firstItemValue ?? null,
      );
      if (highlightedItem || chosenItemValueRef.current !== null) {
        (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
        event.preventDefault();
        event.stopPropagation();
        if (highlightedItem) executeItem(highlightedItem);
      }
    }
  }

  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem): void {
    if (item.disabled) {
      return;
    }

    if (item.kind === "submenu") {
      pushView(item);
      return;
    }

    if (item.threadSearchKey && currentView === null) {
      props.rememberChatFilter(chatFilter?.prefix ?? null);
    }
    if (!item.keepOpen) {
      setOpen(false);
    }

    // Only the chosen chat needs the message to jump to. Capturing the matches in each
    // chat's action would rebuild the entire list whenever a search answer arrives.
    const match = item.threadSearchKey ? threadContentMatchByKey.get(item.threadSearchKey) : null;
    if (match?.messageId) appAtomRegistry.set(pendingThreadSearchJumpAtom, match);
    void item
      .run()
      .then(() => {
        if (actionRegistry.has(item.value))
          setRecentActionValues(rememberPaletteAction(item.value, recentActionValues));
      })
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not run command",
            description: error instanceof Error ? error.message : "An unexpected error occurred.",
          }),
        );
      });
  }

  useEffect(() => {
    if (!enterWaitsForRowsRef.current || query !== deferredQuery) return;
    enterWaitsForRowsRef.current = false;
    const item = findHighlightedCommandPaletteItem(
      displayedGroups,
      resultRows.itemValues[0] ?? null,
    );
    if (item) executeItem(item);
  });

  const cloneIntoFolder = useCallback(
    (parentPath: string) => {
      setHighlightedItemValue(null);
      setQuery(getCloneDestinationPath(parentPath, pinnedCloneDirectoryName));
      setBrowseGeneration((generation) => generation + 1);
    },
    [pinnedCloneDirectoryName, setBrowseGeneration, setHighlightedItemValue],
  );

  const handleOpenProjectFromFileManager = useCallback(async () => {
    if (!canOpenProjectFromFileManager || isPickingProjectFolder) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }

    setIsPickingProjectFolder(true);
    const pickFolder = async () => {
      const desktopWslState =
        browseEnvironmentId === primaryEnvironmentId && browseEnvironmentPlatform === "Linux"
          ? ((await window.desktopBridge?.getWslState().catch(() => null)) ?? null)
          : null;
      // Route the picker to the browsed env's backend filesystem. The desktop
      // only resolves a "wsl:*" pool instance id, so for a desktop-local env we
      // pass the bootstrap-mapped instance id (not the catalog environmentId).
      // A WSL-only primary has no secondary bootstrap, so resolve its instance
      // id from desktop settings. Windows and combo-mode primaries still omit
      // the target to preserve the native primary picker. The desktop converts
      // a WSL UNC selection back to a Linux path before returning.
      const pickerTargetEnvironmentId = resolveProjectPickerTarget({
        browseEnvironmentId,
        primaryEnvironmentId,
        desktopInstanceId: browseDesktopInstanceId,
        wslConfiguration: desktopWslState,
      });
      const pickerOptions = {
        ...(fileManagerInitialPath ? { initialPath: fileManagerInitialPath } : {}),
        ...(pickerTargetEnvironmentId ? { targetEnvironmentId: pickerTargetEnvironmentId } : {}),
      };
      const pickedPath = await api.dialogs.pickFolder(
        Object.keys(pickerOptions).length > 0 ? pickerOptions : undefined,
      );
      return { pickedPath, desktopWslState };
    };
    // A refused picker leaves the palette open.
    const choice = await pickFolder().catch(() => null);
    setIsPickingProjectFolder(false);
    if (!choice?.pickedPath) return;
    const { pickedPath } = choice;
    if (parseWslUncPath(pickedPath)) {
      const desktopWslState =
        choice.desktopWslState ??
        (await window.desktopBridge?.getWslState().catch(() => null)) ??
        null;
      const selection = resolveWslProjectSelection(
        pickedPath,
        applyWslEnvironmentConfiguration(
          environments.flatMap((environment) => {
            const backendId = desktopLocalBackendId(environment.entry.target);
            if (!backendId) {
              return [];
            }

            const bootstrap = desktopLocalBootstraps.find(
              (candidate) => candidate.httpBaseUrl === environment.displayUrl,
            );
            const runningDistro = bootstrap?.runningDistro ?? null;
            return [{ environmentId: environment.environmentId, backendId, runningDistro }];
          }),
          primaryEnvironmentId,
          desktopWslState,
          primaryWslDistro(),
        ),
      );
      if (!selection) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not add WSL project",
            description: "Start the matching WSL backend, then choose the folder again.",
          }),
        );
        return;
      }
      if (isCloneDestinationStep) return cloneIntoFolder(selection.linuxPath);
      await handleAddProjectForEnvironment({
        environmentId: selection.environmentId,
        rawCwd: selection.linuxPath,
        platform: "Linux",
        currentProjectCwd: null,
      });
      return;
    }
    if (isCloneDestinationStep) return cloneIntoFolder(pickedPath);
    await handleAddProject(pickedPath);
  }, [
    browseDesktopInstanceId,
    browseEnvironmentId,
    browseEnvironmentPlatform,
    canOpenProjectFromFileManager,
    cloneIntoFolder,
    desktopLocalBootstraps,
    environments,
    fileManagerInitialPath,
    handleAddProject,
    handleAddProjectForEnvironment,
    isCloneDestinationStep,
    isPickingProjectFolder,
    primaryEnvironmentId,
    setIsPickingProjectFolder,
  ]);

  const inputAccessory =
    newProjectFlow !== null ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
              aria-label={`Create (${createShortcutLabel})`}
              disabled={!canSubmitNewProject}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                void submitNewProject();
              }}
            />
          }
        >
          <span>{isCreatingNewProject ? "Creating" : "Create"}</span>
          <KbdGroup className="pointer-events-none -me-0.5">
            <Kbd>{createShortcutLabel}</Kbd>
          </KbdGroup>
        </TooltipTrigger>
        <TooltipPopup side="top">{`Create (${createShortcutLabel})`}</TooltipPopup>
      </Tooltip>
    ) : addProjectCloneFlow?.step === "repository" ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
              aria-label={`${remoteProjectButtonLabel ?? "Continue"} (Enter)`}
              disabled={!canSubmitRemoteProjectFlow}
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                void submitAddProjectCloneFlow();
              }}
            />
          }
        >
          <span>{isRemoteProjectPending ? "Working" : remoteProjectButtonLabel}</span>
          <KbdGroup className="pointer-events-none -me-0.5">
            <Kbd>Enter</Kbd>
          </KbdGroup>
        </TooltipTrigger>
        <TooltipPopup side="top">{remoteProjectButtonLabel ?? "Continue"} (Enter)</TooltipPopup>
      </Tooltip>
    ) : isBrowsing ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="outline"
              size="xs"
              tabIndex={-1}
              className="absolute inset-e-2.5 top-1/2 -translate-y-1/2"
              aria-label={`${submitActionLabel} (${addShortcutLabel})`}
              disabled={
                !canCreateProject ||
                !canCreateProjectInEnvironment(browseEnvironment?.connection.phase) ||
                relativePathNeedsActiveProject ||
                (isCloneDestinationStep && (!canCloneProject || isRemoteProjectPending))
              }
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                if (relativePathNeedsActiveProject) {
                  return;
                }
                if (isCloneDestinationStep) {
                  void submitAddProjectCloneFlow(resolvedAddProjectPath);
                } else {
                  void handleAddProject(resolvedAddProjectPath);
                }
              }}
            />
          }
        >
          <span>
            {isCloneDestinationStep && isRemoteProjectPending ? "Cloning" : submitActionLabel}
          </span>
          <KbdGroup className="pointer-events-none -me-0.5">
            <Kbd>{hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter"}</Kbd>
          </KbdGroup>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {isCloneDestinationStep && !canCloneProject
            ? "This connection needs permission to write source control and add projects."
            : canCreateProject
              ? `${submitActionLabel} (${addShortcutLabel})`
              : "This connection cannot add projects."}
        </TooltipPopup>
      </Tooltip>
    ) : null;

  const footerActionLabel =
    newProjectFlow !== null
      ? highlightedItemValue === null
        ? "Create"
        : highlightedItemValue === newProjectPublishToggleValue
          ? "Toggle"
          : "Select"
      : addProjectCloneFlow?.step === "repository"
        ? (remoteProjectButtonLabel ?? "Continue")
        : !canSubmitBrowsePath || hasHighlightedBrowseItem
          ? "Select"
          : undefined;

  const footerTrailing = canOpenProjectFromFileManager ? (
    <CommandFooterAction
      disabled={isPickingProjectFolder}
      onClick={() => {
        void handleOpenProjectFromFileManager();
      }}
    >
      {`Open in ${fileManagerName}`}
    </CommandFooterAction>
  ) : props.lastChatFilter && !query && paletteMode === "root" && autoHighlightsFirstRow ? (
    <CommandFooterAction
      aria-label={`Reuse filter ${props.lastChatFilter}`}
      onClick={(event) => {
        event.currentTarget.closest("[data-command-palette]")?.querySelector("input")?.focus();
        handleQueryChange(`${props.lastChatFilter} `);
      }}
    >
      <HistoryIcon />
      {props.lastChatFilter}
    </CommandFooterAction>
  ) : null;

  return (
    <CommandPaletteContent
      key={`${viewStack.length}-${browseGeneration}-${isBrowsing}-${newProjectFlow ? "new-project" : (addProjectCloneFlow?.step ?? "none")}`}
      aria-label="Command palette"
      autoHighlight={autoHighlightsFirstRow ? "always" : false}
      footerActionLabel={pins ? "Open" : footerActionLabel}
      footerTrailing={footerTrailing}
      inputAccessory={inputAccessory}
      inputProps={{
        // The submit button is absolutely positioned over the field, so the
        // inner input must reserve enough room for the full action label.
        className: hasHighlightedNewProjectItem
          ? "*:data-[slot=autocomplete-input]:pe-38!"
          : addProjectCloneFlow?.step === "repository" || newProjectFlow !== null
            ? "*:data-[slot=autocomplete-input]:pe-32!"
            : isBrowsing
              ? browseInputEndPaddingClass({
                  willCreateProjectPath,
                  hasHighlightedBrowseItem,
                })
              : undefined,
        placeholder: pins
          ? privacy
            ? "Search by chat or computer"
            : "Search pinned messages"
          : inputPlaceholder,
        ...(isSubmenu
          ? {
              startAddon: (
                <button
                  type="button"
                  className="flex cursor-pointer items-center"
                  aria-label="Back"
                  onClick={popView}
                >
                  <ArrowLeftIcon />
                </button>
              ),
            }
          : isBrowsing
            ? { startAddon: <FolderPlusIcon /> }
            : {}),
        onKeyDown: handleKeyDown,
        onPaste: (event) => {
          // Pasting a full path after the suggested folder would create a new folder under it.
          if (!isBrowsing || isCloneDestinationStep || query !== currentView?.initialQuery) return;
          const input = event.currentTarget;
          if (
            input.selectionStart === input.value.length &&
            isFullPath(event.clipboardData.getData("text/plain").trim())
          ) {
            input.select();
          }
        },
      }}
      mode="none"
      items={resultRows.itemValues}
      virtualized
      onItemHighlighted={(value, eventDetails) => {
        baseHighlightIndexRef.current = eventDetails.index;
        const chosen = chosenItemValueRef.current;
        if (eventDetails.reason === "none") {
          if (highlightClearedRef.current) return;
          // A chat can stop matching just before Enter. A replacement at the
          // same index is not a choice until the person moves or types again.
          if (chosen !== null && (autoHighlightsFirstRow || resultRows.itemValues.includes(chosen)))
            return;
        }
        const itemValue = typeof value === "string" ? value : null;
        highlightClearedRef.current = false;
        chosenItemValueRef.current = eventDetails.reason === "none" ? null : itemValue;
        setHighlightedItemValue(itemValue);
        const rowIndex = resultRows.rowIndexByItemIndex[eventDetails.index];
        if (eventDetails.reason === "keyboard" && rowIndex !== undefined) {
          scrollCommandPaletteRowIntoView(resultListRef.current, rowIndex);
        }
      }}
      onValueChange={handleQueryChange}
      showBackHint={isSubmenu}
      value={query}
    >
      {newProjectPathPreview !== null ? (
        <div className="p-2 pb-0">
          <div className="flex min-h-8 items-center gap-2 rounded-sm px-2 py-1.5">
            <FolderGit2Icon className={ITEM_ICON_CLASS} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-foreground text-sm">
                {newProjectName.length > 0 ? newProjectName : "New project"}
              </span>
              <span className="truncate text-muted-foreground text-xs">
                {newProjectName.length > 0
                  ? `Creates ${newProjectPathPreview}`
                  : `Goes in ${newProjectsRoot}`}
                {newProjectEnvironmentLabel === null ? null : ` on ${newProjectEnvironmentLabel}`}
              </span>
            </span>
          </div>
        </div>
      ) : null}
      {remoteProjectContext ? (
        <div className="p-2 pb-0">
          <div className="px-2 py-1.5 font-medium text-muted-foreground text-xs">Repository</div>
          <div className="flex min-h-8 items-center gap-2 rounded-sm px-2 py-1.5">
            {remoteProjectContext.icon}
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-foreground text-sm">{remoteProjectContext.title}</span>
              <span className="truncate text-muted-foreground text-xs">
                {remoteProjectContext.description}
              </span>
            </span>
          </div>
        </div>
      ) : null}
      {browseAccessError ? (
        <div role="alert" className="px-4 py-3 text-sm text-muted-foreground">
          {browseAccessError}
        </div>
      ) : isBrowsePending && browseResult === null ? (
        <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
          Loading folders…
        </div>
      ) : null}
      <PaletteThreadSearchQueryContext
        value={chatFilter?.pr ? chatFilter.query : threadSearchQuery}
      >
        <CommandPaletteVirtualizedResults
          rows={resultRows.rows}
          onPointAtChat={pointAtChat}
          listRef={resultListRef}
          highlight={highlight}
          isActionsOnly={isActionsOnly}
          keybindings={keybindings}
          onExecuteItem={executeItem}
          {...(addProjectCloneFlow?.step === "repository"
            ? {
                emptyStateMessage:
                  addProjectCloneFlow.source === "url"
                    ? "Enter a Git clone URL and press Enter to continue."
                    : "Enter a repository path and press Enter to look it up.",
              }
            : addProjectCloneFlow?.step === "confirm"
              ? { emptyStateMessage: "Choose a destination path and press Enter to clone." }
              : relativePathNeedsActiveProject
                ? { emptyStateMessage: "Relative paths require an active project." }
                : willCreateProjectPath
                  ? {
                      emptyStateMessage:
                        "Press Enter to create this folder and add it as a project.",
                    }
                  : pins
                    ? { emptyStateMessage: pins.empty }
                    : searchNotice !== null
                      ? { emptyStateMessage: searchNotice }
                      : {})}
        />
        {pins?.status ? (
          <div
            role="status"
            className="flex items-center justify-between gap-2 px-4 py-2 text-xs text-muted-foreground"
          >
            {pins.status}
            {pins.retry ? (
              <Button size="xs" variant="ghost" onClick={pins.retry}>
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}
        <ThreadSearchMoreButton
          pagination={pins ? undefined : threadSearch.pagination}
          className="mx-1.5 mb-1.5 w-[calc(100%-0.75rem)] text-muted-foreground hover:bg-accent/70 hover:text-foreground active:bg-accent"
        />
      </PaletteThreadSearchQueryContext>
    </CommandPaletteContent>
  );
}

function ProjectSearchDescription(props: {
  readonly environmentLabels: ReadonlyArray<string>;
  readonly grouped: boolean;
  readonly location: {
    readonly kind: "local" | "remote";
    readonly label: string;
    readonly machine: EnvironmentMachineKind;
  };
  readonly workspaceRoot: string;
}) {
  if (!props.grouped) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <span className="inline-flex min-w-0 items-center gap-1">
          {props.location.kind === "remote" ? (
            <EnvironmentMachineIcon
              aria-hidden
              kind={props.location.machine}
              className={COMMAND_PALETTE_META_ICON_CLASS}
            />
          ) : null}
          <span className="truncate">{props.location.label}</span>
        </span>
        <CommandPaletteMetaDot />
        <span className="truncate">{props.workspaceRoot}</span>
      </span>
    );
  }

  return <span className="truncate">{props.environmentLabels.join(" · ")}</span>;
}
