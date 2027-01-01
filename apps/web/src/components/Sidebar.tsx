import { copyNavigationName } from "./copyNavigationName";
import { chatDeletionQuestion, chatsDeletionQuestion } from "../worktreeCleanup";
import { subagentUsageLimitStatusLine } from "@t3tools/client-runtime/state/subagent-display";
import {
  pendingQuestionLine,
  threadRowPreview,
} from "@t3tools/client-runtime/state/thread-row-preview";
import { useSearchQueryHistoryStore } from "../searchQueryHistoryStore";
import { displayThreadTitle } from "@t3tools/client-runtime/privacy";
import { chatRowDetailVisibility } from "@t3tools/client-runtime/chat-row-details";
import { LinkedChatGlyph } from "./chat/LinkedChatGlyph";
import { LinkChatDialogFor, useUnlinkChat } from "./chat/LinkChatDialog";
import { RemoteLinkSettingsDialog } from "./chat/RemoteLinkSettingsDialog";
import {
  parseThreadLinkActionId,
  supportsRemoteThreadLinks,
  threadLinkActionMenuItems,
  threadLinkEntries,
  threadLinkEntryById,
  type LinkMenuItemId,
} from "@t3tools/client-runtime/thread-links";
import { useOpenChatBeside, isSplittableChat } from "../hooks/useOpenChatBeside";
import { useSplitChatStore } from "../splitChatStore";
import { useShallow } from "zustand/react/shallow";
import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import { TerminalSessionList } from "./sidebar/TerminalSessionList";
import { terminalListEnvironmentId } from "@t3tools/client-runtime/terminal-sessions";
import {
  pendingThreadSearchJumpAtom,
  threadSearchNotice,
} from "@t3tools/client-runtime/state/thread-search";
import {
  comparisonRowRef,
  groupComparisonThreads,
} from "@t3tools/client-runtime/state/model-comparison";
import { connectionWorkLabel, connectionWorkStatus } from "@t3tools/client-runtime/connection";
import { sessionBoxActivity } from "@t3tools/shared/sessionBoxes";
import {
  sessionBoxStepText,
  sessionBoxConnectionPresentation,
  workStatusLines,
} from "@t3tools/client-runtime/state/session-boxes";
import { hasSubagentsToMessage, openBroadcast, openMessageToChats } from "../state/broadcast";
import {
  useBackgroundComputerPhases,
  useEnvironmentPresentationValue,
} from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { harnessMascotIdentity } from "@t3tools/shared/harnessThemes";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { WorkingStatusIndicator } from "./WorkingStatusIndicator";
import { StatusCrossfade } from "./StatusCrossfade";
import { type ScopedProjectRef } from "@t3tools/contracts";
import {
  ThreadHoverCard,
  ThreadHoverCardLastMessage,
  ThreadHoverCardPopup,
} from "./ThreadHoverCard";
import { resolveRenameCommit } from "../lib/renameCommit";
import { toastCommandFailure } from "../state/commandFailureToast";
import { isUnconfirmed } from "@t3tools/client-runtime/state/send-once";
import { keepTypedName, renameOrOfferAgain } from "../lib/renameFailedToast";
import { Collapsible, CollapsiblePanel } from "./ui/collapsible";
import {
  useSidebarChatTabCatalog,
  useSidebarChatTabSelection,
} from "./sidebar/useSidebarChatTabSelection";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
import {
  setThreadChangeRequestSnapshot,
  ThreadTerminalStatusButton,
} from "./ThreadStatusIndicators";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import {
  dropThreadContext,
  endThreadContextDrag,
  moveThreadContextDrag as moveThreadContextDragGhost,
} from "./chat/threadContextDrag";
import { discardComposerDraft } from "../lib/discardComposerDraft";
import { requestCustomSnooze } from "./customSnoozeDialogStore";
import { useSupportsMultiplePullRequests } from "~/hooks/useSupportsMultiplePullRequests";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/shared/threadPullRequests";
import { useAtomValue } from "@effect/atom-react";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import {
  longRunningFactsForShell,
  pinnedWaitingLine,
  turnWait,
  turnWaitLabel,
} from "@t3tools/shared/chatControls";
import {
  antigravityCommandWaitLine,
  antigravityCommandWaitMinutes,
  presentBackgroundWaitInThreadRow,
  waitingChatProgress,
} from "@t3tools/client-runtime/state/thread-execution";
import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  DndContext,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import { rectSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import { restrictToFirstScrollableAncestor, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import {
  createInboxReturnTracker,
  failureNeedsYou,
  UNOPENED_FAILURE_ATTENTION_MS,
} from "@t3tools/client-runtime/state/thread-inbox";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import {
  createOrderHoldController,
  resolveSettledThreadTimestamp,
  sortSettledThreads,
  type OrderHoldController,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  threadSearchMatchKey,
  type EnvironmentThreadSearchMatch,
} from "@t3tools/client-runtime/state/thread-search";
import {
  resolveThreadWaitingStartedAt,
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  parseScopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  CHAT_TAB_NAME_MAX_LENGTH,
  CLAUDE_RC_TAB,
  cleanChatTabName,
  type ChatTabsCommand,
  type CommandId,
  type ContextMenuItem,
  EnvironmentId,
  type EnvironmentMachineKind,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import {
  ALL_CHATS_TAB,
  buildChatTabs,
  chatTabKey,
  chatTabShowsThread,
  resolveSelectedChatTab,
  type ChatTabView,
} from "@t3tools/client-runtime/state/chat-tabs";
import {
  CHAT_FINISHED_SETTLE_MS,
  chatIsUnread,
  chatNeedsYou,
  isChatOnSettledShelf,
} from "@t3tools/client-runtime/state/chat-order";

import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  MessageSquareIcon,
  ArchiveIcon,
  AlarmClockIcon,
  AlarmClockOffIcon,
  ArrowRightLeftIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleDotDashedIcon,
  ClockIcon,
  GitBranchIcon,
  HashIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  MessageCircleQuestionIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  ShieldQuestionIcon,
  SquarePenIcon,
  TerminalIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useLocation, useParams, useRouter, useRouterState } from "@tanstack/react-router";

import { useRightPanelStore } from "../rightPanelStore";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useShortcutModifierState } from "../shortcutModifierState";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { isMacPlatform } from "~/lib/utils";
import { selectFromStart } from "../lib/selectFromStart";
import { useOpenPrLink } from "../lib/openPullRequestLink";
import { readLocalApi } from "../localApi";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { selectProjectGroupingSettings } from "../logicalProject";
import {
  projectGroupsSpanEnvironments,
  getSidebarProjectSettingsKey,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { useUiStateStore } from "../uiStateStore";
import {
  getThreadKeysToDeselectAfterDelete,
  useThreadSelectionStore,
} from "../threadSelectionStore";
import { chatReadTargets, useMarkChatsRead } from "../hooks/useMarkChatsRead";
import { useAcknowledgeThreadWoke, useThreadActions } from "../hooks/useThreadActions";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import { useSidebarProjectGroups } from "../hooks/useSidebarProjectGroups";
import { useTerminalFocus } from "../hooks/useTerminalFocus";
import {
  CHAT_WINDOW_MENU_ID,
  type ChatWindowMenuId,
  chatWindowMenuItems,
  runChatWindowMenuItem,
  useHasChatWindow,
} from "../chatWindow/chatWindows";
import { useSettingsJump } from "./sidebar/ThreadSidebarPane";
import { isCommandPaletteOpen, openCommandPalette } from "../commandPaletteBus";
import { restoreSidebarFocus } from "./sidebar/restoreSidebarFocus";
import { ownsResultWalk } from "../subagentResults";
import { registerSettleAndAdvance } from "../settleAndAdvance";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings } from "../hooks/useSettings";
import { useClockTimeFormatter } from "../hooks/useClockTimeFormatter";
import { useCopyToClipboard } from "../hooks/useCopyToClipboard";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { useAtomCommand } from "../state/use-atom-command";
import { SidebarChatTabs, chatTabDropAt } from "./sidebar/SidebarChatTabs";
import {
  chatTabStripMenuItems,
  isChatTabMenuId,
  moveToChatTabMenuItem,
  parseChatTabMenuId,
  type ChatTabMenuId,
} from "./sidebar/chatTabMenus";
import { SessionBox, type SessionBoxPaint } from "./sessionBoxes/SessionBox";
import {
  auraLookProps,
  RowAura,
  rowAuraBase,
  RowWorkingGlow,
  type RowAuraBase,
} from "./sessionAura/RowAura";
import { ChatAgentLogo, ChatRowPicture } from "./ChatRowPieces";
import { ChatLookDialogFor } from "./sessionAura/ChatLookDialogFor";
import { useThreadAppearance } from "../state/threadAppearance";
import {
  compareSessionBoxes,
  presentSessionBoxCached,
  sessionBoxFacesFor,
  sessionBoxGroup,
  sessionBoxSiblingShare,
  type SessionBoxGroup,
  type SessionBoxPresentation,
} from "@t3tools/client-runtime/state/session-boxes";
import { useUiMode } from "../hooks/useTheme";
import {
  DiscordServerRail,
  DiscordMachineHeader,
  DiscordUserPanel,
  MachineFilterMenu,
} from "./discord/DiscordNavigation";
import {
  discordServers,
  groupDiscordChannels,
  machineAttentionCounts,
  machineFilterVisible,
  nextAttentionThreadKey,
  threadIsUnread,
  threadNeedsYouCount,
} from "./discord/discordShell.logic";
import { DiscordServerSettings } from "./discord/DiscordServerSettings";
import { useEnvironments } from "../state/environments";
import { copySelectedChatIds } from "./sidebar/copySelectedChatIds";
import { useSidebarLayout } from "./sessionBoxes/sidebarLayout";
import { useSnoozeNow } from "../hooks/useChatAttentionNow";
import { useNowMinuteMs, useNowMinuteValue } from "../hooks/useNowMinute";
import { useNowSecond } from "../hooks/useNowSecond";
import { TurnWaitClock } from "./TurnWaitClock";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
  usePrimaryEnvironmentPending,
} from "../state/environments";
import { chatNotificationMenu } from "./chatNotificationMenu";
import { ThreadMutedMark } from "./ThreadMutedMark";
import { ChatWindowMark } from "./ChatWindowMark";
import {
  readEnvironmentSupportsNotificationMute,
  readThreadShell,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useAttentionThreadShells,
  useSidebarRowThread,
} from "../state/entities";
import { rowProviderEntriesAtom, type RowProviderEntry } from "../state/rowProviders";
import { environmentServerConfigsAtom, primaryServerKeybindingsAtom } from "../state/server";
import { vcsEnvironment } from "../state/vcs";
import { environmentThreadDetails, threadEnvironment } from "../state/threads";
import { useEnvironmentQuery } from "../state/query";
import { useThreadSearch } from "../state/queries";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { readEnvironmentScope, readOperateRefusal, useEnvironmentScope } from "../state/session";
import {
  buildThreadRouteParams,
  resolveActiveThreadRouteRef,
  resolveThreadRouteTarget,
} from "../threadRoutes";
import { clockTimeCallback, formatRelativeTimeLabel, parseTimestampDate } from "../timestampFormat";
import type { SidebarThreadSummary } from "../types";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { cn } from "~/lib/utils";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import {
  buildDraftActionMenuItems,
  archiveActionLabel,
  monitorsToStop,
  buildThreadActionMenuItems,
  bulkReadMenuItems,
  threadActionRequiresOperate,
  type ThreadActionMenuId,
} from "./threadActionMenu.logic";
import { exportChat } from "../lib/exportChat";
import {
  animateSidebarLayoutChanges,
  applySidebarThreadDrop,
  filterSidebarV2VisibleThreads,
  filterSidebarSearchArchives,
  sidebarSearchComputers,
  filterSidebarThreads,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  copyChatIdsMenuItem,
  deleteSelectedThreadEntries,
  formatWorkingDurationLabel,
  workingDurationShownMs,
  focusSidebarRow,
  firstValidTimestampMs,
  hasUnseenSnoozeWake,
  isSidebarNestedLinkClick,
  isSidebarThreadWorking,
  isSidebarUsageLimitReset,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  planSidebarThreadDrop,
  resolveAdjacentThreadId,
  resolveSidebarHoverFailureText,
  resolveSidebarInputStatusLabel,
  resolveSidebarSearchNavigation,
  resolveSidebarRootThreadRef,
  shouldActivateSidebarRow,
  resolveSidebarSweepKeys,
  resolveSidebarDropTarget,
  resolveSidebarDropVerb,
  resolveSidebarThreadSection,
  resolveSidebarRowAccessibility,
  type SidebarDropVerb,
  resolveSidebarThreadStatus,
  resolveSidebarDisplayStatus,
  resolveCollapsedGroupStatus,
  resolveThreadLastVisitedAt,
  rankSidebarSearchResults,
  shouldCreateNewThreadInCurrentProject,
  nextThreadKeyAfterPark,
  shouldNavigateAfterThreadPark,
  msUntilQuiet,
  resolveLastActivityAt,
  resolveWorkingStartedAt,
  sidebarListItemId,
  sidebarMessagePreview,
  sidebarPrefetchRevision,
  sidebarLastMessagePreview,
  sidebarStoredPreview,
  isSidebarSessionBusy,
  isSidebarSubagentThread,
  sidebarThreadIsUnread,
  sidebarAttentionStatus,
  sidebarMarkerId,
  sidebarThreadKeyAtY,
  sortPinnedThreadsForSidebar,
  belongsInSidebarSettledShelf,
  sidebarSessionActivityAt,
  sidebarSessionNeedsYou,
  holdSidebarOrder,
  joinHeldOrder,
  sidebarOrderKeys,
  sortSidebarSessions,
  sortWorkingThreadsBySend,
  useThreadJumpHintVisibility,
  useRetainedValue,
  withoutRemovedCheckout,
  useSidebarRowSubscriptionLease,
  deriveSidebarThreadCapabilitiesSignature,
  parseSidebarThreadCapabilities,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  type SidebarQuickFilter,
  statusSlotIdentity,
  pausableListeners,
  createSidebarListKeepers,
} from "./Sidebar.logic";
import { resolveLocalCheckoutBranchMismatch } from "./BranchToolbar.logic";
import {
  createSidebarCollisionDetection,
  createSidebarSortingStrategy,
  restrictBelowSidebarLabel,
} from "./Sidebar.drag";
import { SIDEBAR_AUTO_SCROLL, SidebarDragLifecycle, SidebarPointerSensor } from "./Sidebar.pointer";
import { hoverChat } from "./chat/chatIntent";
import { createSidebarPrefetch } from "./Sidebar.prefetch";
import { createSidebarPendingActions, type SidebarPendingAction } from "./Sidebar.optimistic";
import { createSidebarListMotion, STATIC_ROW_ATTRIBUTE } from "./Sidebar.motion";
import { resolveSidebarRowStatePlacement, waitDetailAfterWaitingState } from "./Sidebar.rowState";
import {
  ThreadPullRequestBadgeControl,
  ThreadPullRequestsMiniList,
  ThreadWorktreeIndicator,
  prStatusIndicator,
  resolveThreadPullRequestBadge,
  terminalStatusFromRunningIds,
  threadChangeRequestSnapshotsAtom,
  type ThreadChangeRequestSnapshot,
  type TerminalStatusIndicator,
  useLinkedThreadPullRequest,
  ThreadSearchPullRequestNumber,
} from "./ThreadStatusIndicators";
import { resolveSnoozePresets, snoozeWakeLabel, type SnoozePreset } from "./Sidebar.snooze";
import { ProjectFavicon, type ProjectFaviconProject } from "./ProjectFavicon";
import {
  HighlightedSearchText,
  ThreadSearchMatchDetails,
  ThreadSearchMatchExcerpt,
  ThreadSearchMoreButton,
  threadSearchMatchHasExcerpt,
} from "./ThreadSearchMatch";
import { makeWorkspaceFileDropHandlers } from "./chat/workspaceFileDrop";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { getTriggerDisplayModelLabel } from "./chat/providerIconUtils";
import { shouldShowInstanceBadge } from "../providerInstances";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useCommittedRef } from "../hooks/useCommittedRef";
import { useStableCallback } from "../hooks/useStableCallback";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { InlineButton } from "./ui/button";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import {
  SidebarChromeFooter,
  SidebarChromeHeader,
  SidebarUtilityMenu,
} from "./sidebar/SidebarChrome";
import { SidebarStatusDock } from "./sidebar/SidebarStatusDock";
import { SidebarDayStrip } from "./sidebar/SidebarDayStrip";
import { SidebarNotesLink } from "./sidebar/SidebarNotesLink";
import { SidebarWorkflowsLink } from "./sidebar/SidebarWorkflowsLink";
import { SidebarBotsGroup } from "./sidebar/SidebarBotsGroup";
import {
  useHiddenWorkflowChatKeys,
  useWorkflowLeadSummary,
  withoutWorkflowRunChats,
} from "./workflows/WorkflowRunChatsTracker";
import { WorkflowLeadLine } from "./workflows/WorkflowLeadLine";
import { SidebarBoardLink } from "./sidebar/SidebarBoardLink";
import { SidebarOverviewLink } from "./sidebar/SidebarOverviewLink";
import { SidebarQuickLinks } from "./sidebar/SidebarQuickLinks";
import { SidebarThreadHeader } from "./sidebar/SidebarThreadHeader";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { MiddleTruncate } from "./ui/middle-truncate";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  useThreadHasUnsentDraft,
  type ComposerThreadDraftState,
  type DraftSessionState,
} from "../composerDraftStore";

// Settled-tail paging: recent history is the common lookup; the deep tail
// stays behind an explicit Show more.
const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, RowProviderEntry> = new Map();
// Collapsed shelves share one empty list so a route change alone does not
// give the sidebar list a new identity.
const EMPTY_THREADS: readonly EnvironmentThreadShell[] = [];
const EMPTY_SORTABLE_IDS: string[] = [];

const SESSION_LIST_INITIAL_COUNT = 30;
const SESSION_LIST_PAGE_COUNT = 30;
// Fresh keys deliberately reset both shelves to collapsed for existing users.
const SNOOZED_SHELF_EXPANDED_KEY = "t3code:sidebar:snoozed-expanded";
// Settled history pages like the session list above it: recent wrap-ups are
// the common lookup, the deep tail stays behind Show more.
const SETTLED_TAIL_INITIAL_COUNT = 10;
const SETTLED_TAIL_PAGE_COUNT = 25;
const SETTLED_SHELF_EXPANDED_KEY = "t3code:sidebar:settled-expanded";
const WORKING_SHELF_EXPANDED_KEY = "t3code:sidebar:working-expanded";

// Working beta: when this client saw each thread leave the Working shelf.
// Module scope keeps the inbox order across routes that unmount the sidebar.
const inboxReturns = createInboxReturnTracker();

function canOperateThreads(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  return threads.every((thread) =>
    readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
  );
}

function checkThreadOperations(
  threads: ReadonlyArray<Pick<SidebarThreadSummary, "environmentId">>,
): boolean {
  if (canOperateThreads(threads)) return true;
  toastManager.add({
    type: "error",
    title: "Chat action unavailable",
    description: "This connection cannot change one or more selected chats.",
  });
  return false;
}

function compactSidebarTimeLabel(label: string): string {
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

// A minute tick only needs to update the timestamp on an idle row. Spelled out ("1h ago")
// where the time stands alone under a title; a bare "1h" there read as nothing.
function SidebarThreadTime({
  timestamp,
  spelled = false,
}: {
  timestamp: string | null;
  spelled?: boolean;
}) {
  return useNowMinuteValue((nowMs) => {
    if (timestamp === null) return "";
    const label = formatRelativeTimeLabel(timestamp, nowMs);
    return spelled && label !== "just now" ? label : compactSidebarTimeLabel(label);
  });
}

const sidebarThreadPaintings = new WeakMap<EnvironmentThreadShell, SessionBoxPaint>();

/**
 * The row a series of clicks began on, none for one that began on a row's button: by the second
 * click of a double click on Settle another chat can be under the pointer, which it must not rename.
 */
const clickSeries: { row: string | null } = { row: null };

// List rows use only the painting. A box's changing age label or sort score can
// replace its presentation object while the painting itself is still the same.
function sidebarThreadPainting(
  thread: EnvironmentThreadShell,
  presentation: SessionBoxPresentation | undefined,
): SessionBoxPaint | undefined {
  if (presentation === undefined) return undefined;
  const { hue, face, badge, tone } = presentation;
  const previous = sidebarThreadPaintings.get(thread);
  if (
    previous?.hue === hue &&
    previous.face === face &&
    previous.badge === badge &&
    previous.tone === tone
  ) {
    return previous;
  }
  const painting = { hue, face, badge, tone };
  sidebarThreadPaintings.set(thread, painting);
  return painting;
}

// Floats at the row's right edge, vertically centered, while the jump
// modifier is held. An overlay pill instead of an inline slot: the hint
// must neither displace the status/time label (holding ⌘ used to blank
// out "Working") nor shift any layout when it appears. pointer-events-none
// so it never swallows clicks meant for the settle/un-settle buttons it
// can overlap.
function JumpHintBadge(props: { label: string }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute right-1.5 top-1/2 z-10 inline-flex h-5 -translate-y-1/2 items-center rounded-full border border-border/80 bg-background/95 px-1.5 font-mono text-3xs font-medium tracking-tight text-foreground shadow-sm"
    >
      {props.label}
    </span>
  );
}

/**
 * Watches the held modifier keys for the chat list. It sits beside the list instead of in it:
 * every Cmd, Ctrl, Shift and Alt press renders whoever watches them.
 */
function ThreadJumpHintKeys(props: {
  terminalOpen: boolean;
  onShouldShowChange: (shouldShow: boolean) => void;
}) {
  const { onShouldShowChange } = props;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const shortcutModifiers = useShortcutModifierState();
  const terminalFocused = useTerminalFocus();
  // Same predicate as v1: hints show only while the held modifiers exactly
  // match a thread-jump binding. Adding Shift (screenshots) or Alt no
  // longer matches ⌘1..9, so the overlay hides for chords like ⌘⇧4.
  const shouldShow = shouldShowThreadJumpHintsForModifiers(shortcutModifiers, keybindings, {
    platform: navigator.platform,
    context: {
      terminalFocus: terminalFocused,
      terminalOpen: props.terminalOpen,
      modelPickerOpen: isModelPickerOpen(),
      isWeb: !isElectron,
      isDesktop: isElectron,
    },
  });
  useEffect(() => {
    onShouldShowChange(shouldShow);
  }, [onShouldShowChange, shouldShow]);
  return null;
}

/**
 * True once a working chat has shown no activity for SIDEBAR_QUIET_AFTER_MS. One timer per
 * working row, re-armed by every new event, so an active chat never ticks for this.
 */
function useQuietTurn(lastActivityAt: string | null): boolean {
  const lastActivityMs = lastActivityAt === null ? Number.NaN : Date.parse(lastActivityAt);
  const [quietForMs, setQuietForMs] = useState<number | null>(() =>
    !Number.isNaN(lastActivityMs) && msUntilQuiet(lastActivityMs, Date.now()) === 0
      ? lastActivityMs
      : null,
  );
  useEffect(() => {
    if (Number.isNaN(lastActivityMs)) return;
    const remaining = msUntilQuiet(lastActivityMs, Date.now());
    const id = window.setTimeout(() => setQuietForMs(lastActivityMs), remaining);
    return () => window.clearTimeout(id);
  }, [lastActivityMs]);
  return !Number.isNaN(lastActivityMs) && quietForMs === lastActivityMs;
}

// Only the duration re-renders when the displayed label changes, sharing one clock across all running rows.
function WorkingDuration(props: { startedAt: string | null }) {
  const startedMs = props.startedAt !== null ? Date.parse(props.startedAt) : Number.NaN;
  const active = !Number.isNaN(startedMs);
  const shownMs = useNowSecond(active, (now) =>
    active ? workingDurationShownMs(now - startedMs) : 0,
  );
  if (!active) return null;
  return <span className="tabular-nums">{formatWorkingDurationLabel(shownMs)}</span>;
}

function terminalProcessLabel(count: number): string {
  return `${count} terminal ${count === 1 ? "process" : "processes"} running`;
}

type SidebarPreview = ReturnType<typeof sidebarMessagePreview>;
type SidebarPrefetch = ReturnType<typeof createSidebarPrefetch<SidebarPreview>>;
type SidebarThreadPrefetch = ReturnType<typeof createSidebarPrefetch<boolean>>;

const SIDEBAR_THREAD_PREFETCH_CACHE_MS = 60_000;
const SIDEBAR_THREAD_POINTER_DOWN_HANDOFF_MS = 1_500;

async function prefetchSidebarThread(key: string, signal: AbortSignal): Promise<boolean> {
  const ref = parseScopedThreadKey(key);
  if (!ref || signal.aborted) return false;
  const atom = environmentThreadDetails.stateAtom(ref);
  const node = appAtomRegistry.getNodes().get(atom) as
    | AtomRegistry.Node<EnvironmentThreadState>
    | undefined;
  const existing = node && Option.getOrNull(node.valueOption());
  if (existing && existing.status === "live" && Option.isSome(existing.data)) return true;
  return new Promise<boolean>((resolve, reject) => {
    let finished = false;
    let release = () => {};
    let unsubscribe = () => {};
    const cleanup = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      unsubscribe();
      release();
    };
    const succeed = (warmed: boolean) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(warmed);
    };
    const fail = (reason: string) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error(reason));
    };
    const abort = () => succeed(false);
    const timeout = setTimeout(() => fail("timeout"), 5_000);
    const observe = (state: EnvironmentThreadState) => {
      if (state.status === "deleted") succeed(true);
      else if (Option.isSome(state.error)) fail(state.error.value);
      else if (state.status === "live" && Option.isSome(state.data)) succeed(true);
    };
    release = appAtomRegistry.mount(atom);
    unsubscribe = appAtomRegistry.subscribe(atom, observe);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else observe(appAtomRegistry.get(atom));
  });
}

async function loadSidebarPreview(key: string, signal: AbortSignal): Promise<SidebarPreview> {
  const ref = parseScopedThreadKey(key);
  if (!ref || signal.aborted) return null;
  const atom = environmentThreadDetails.stateAtom(ref);
  const node = appAtomRegistry.getNodes().get(atom) as
    | AtomRegistry.Node<EnvironmentThreadState>
    | undefined;
  const existing = node && Option.getOrNull(node.valueOption());
  if (existing && Option.isSome(existing.data))
    return sidebarLastMessagePreview(existing.data.value.visibleTurnItems);
  const services = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(connectionAtomRuntime)));
  if (!services) return null;
  const cache = Context.get(services, Persistence.EnvironmentCacheStore);
  let stored: Parameters<typeof sidebarStoredPreview>[0]["stored"] = null;
  // The preview read skips decoding the whole cached thread, which blocked the
  // window for long chats while the pointer crossed the sidebar.
  if (cache.loadThreadPreview) {
    const cachedPreview = await Effect.runPromise(
      cache.loadThreadPreview(ref.environmentId, ref.threadId),
      { signal },
    );
    if (signal.aborted) return null;
    stored = Option.getOrNull(cachedPreview);
  } else {
    const cached = await Effect.runPromise(cache.loadThread(ref.environmentId, ref.threadId), {
      signal,
    });
    if (signal.aborted) return null;
    if (Option.isSome(cached))
      return sidebarLastMessagePreview(cached.value.projection.visibleTurnItems);
  }
  const shell = readThreadShell(ref);
  const known = sidebarStoredPreview({
    stored,
    replyPreview: shell?.source.replyPreview,
    isWorking: shell?.runtime?.activeRunId != null,
  });
  if (known !== null) return known;
  return new Promise<SidebarPreview>((resolve) => {
    let finished = false;
    let release = () => {};
    let unsubscribe = () => {};
    const finish = (preview: SidebarPreview) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      unsubscribe();
      release();
      resolve(preview);
    };
    const abort = () => finish(null);
    const timeout = setTimeout(abort, 5_000);
    const observe = (state: EnvironmentThreadState) => {
      if (state.status === "deleted" || Option.isSome(state.error)) finish(null);
      else if (state.status === "live" && Option.isSome(state.data))
        finish(sidebarLastMessagePreview(state.data.value.visibleTurnItems));
    };
    release = appAtomRegistry.mount(atom);
    unsubscribe = appAtomRegistry.subscribe(atom, observe);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else observe(appAtomRegistry.get(atom));
  });
}

function useSidebarPrefetchIntent(
  key: string,
  prefetch: SidebarPrefetch,
  threadPrefetch: SidebarThreadPrefetch,
  revision: string,
  skipThreadPrefetch: boolean,
) {
  const pointer = useRef<{ leave: () => void; chat: ReturnType<typeof hoverChat> } | null>(null);
  const leaveRow = useCallback(() => {
    pointer.current?.leave();
    pointer.current?.chat?.leave();
    pointer.current = null;
  }, []);
  const prepare = () => {
    const hover = pointer.current;
    if (!hover || skipThreadPrefetch) return;
    if (!hover.chat) hover.chat = hoverChat(key);
    return hover.chat;
  };
  const pointerDown = useRef<(() => void) | null>(null);
  const pointerDownTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focus = useRef<(() => void) | null>(null);
  const lastPrefetchScopeRef = useRef<{
    key: string;
    prefetch: SidebarPrefetch;
    threadPrefetch: SidebarThreadPrefetch;
  } | null>(null);
  useEffect(() => {
    lastPrefetchScopeRef.current = { key, prefetch, threadPrefetch };
    return () => {
      leaveRow();
      focus.current?.();
      if (pointerDownTimer.current !== null) {
        clearTimeout(pointerDownTimer.current);
        pointerDownTimer.current = null;
      }
      pointerDown.current?.();
      pointerDown.current = null;
    };
  }, [key, leaveRow, prefetch, threadPrefetch]);
  return {
    onPointerEnter: (event: ReactPointerEvent) => {
      if (event.pointerType !== "mouse" || event.buttons !== 0) return;
      leaveRow();
      pointer.current = { leave: prefetch.request(key, revision), chat: undefined };
    },
    // Opening a shelf or scrolling can put a row under a stationary mouse. Its
    // tooltip still needs a preview, but prepare the full chat only on movement or press.
    onPointerMove: (event: ReactPointerEvent) => {
      if (event.pointerType === "mouse" && event.buttons === 0) prepare();
    },
    onPointerLeave: leaveRow,
    // Remote chats and quick clicks start reading on press.
    onPointerDown: (event: ReactPointerEvent) => {
      if (
        skipThreadPrefetch ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      prepare()?.press();
      if (pointerDownTimer.current !== null) clearTimeout(pointerDownTimer.current);
      pointerDown.current?.();
      const release = threadPrefetch.request(key, revision, { immediate: true });
      pointerDown.current = release;
      pointerDownTimer.current = setTimeout(() => {
        pointerDownTimer.current = null;
        if (pointerDown.current === release) {
          pointerDown.current = null;
          release();
        }
      }, SIDEBAR_THREAD_POINTER_DOWN_HANDOFF_MS);
    },
    onFocus: (event: ReactFocusEvent) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
        return;
      focus.current?.();
      focus.current = prefetch.request(key, revision);
    },
    onBlur: (event: ReactFocusEvent) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
        return;
      focus.current?.();
      focus.current = null;
    },
  };
}

function SidebarThreadMessagePreview({
  thread,
  prefetch,
}: {
  thread: SidebarThreadSummary;
  prefetch: SidebarPrefetch;
}) {
  const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const revision = sidebarPrefetchRevision(thread);
  const { isMobile, open, openMobile } = useSidebar();
  useEffect(() => {
    if (!(isMobile ? openMobile : open) || document.hidden) return;
    return prefetch.request(key, revision);
  }, [isMobile, open, openMobile, key, prefetch, revision]);
  const subscribe = useCallback(
    (listener: () => void) => prefetch.subscribe(key, listener),
    [key, prefetch],
  );
  const snapshot = useCallback(() => prefetch.snapshot(key), [key, prefetch]);
  const cachedPreview = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (
    <ThreadHoverCardLastMessage
      preview={cachedPreview ?? sidebarMessagePreview(thread.source.latestVisibleMessage)}
    />
  );
}

// Mounted by the open hover card. Long replies can put the timeline timer
// several screens away, and other running chats need no navigation to check.
function SidebarWorkDetail({ thread }: { thread: SidebarThreadSummary }) {
  const now = useNowMinuteMs();
  const formatClockTime = useClockTimeFormatter();
  // The card can show the whole progress line even when the row only
  // has room for counts and one time. Keep decisions ahead of progress.
  const status = resolveSidebarThreadStatus(thread);
  const phases = useBackgroundComputerPhases(thread.pendingBackgroundTasks);
  const progress =
    thread.runtime?.activeRunId == null && (status === "waiting" || status === "ready")
      ? waitingChatProgress(thread.pendingBackgroundTasks, now, formatClockTime, phases)
      : null;
  const lines = progress ? [progress.line] : workStatusLines(thread.source, now);
  if (!lines.length) return null;
  return (
    <div className="space-y-0.5 border-t border-border/60 pt-2 text-xs leading-snug text-muted-foreground">
      {lines.map((line, index) => (
        <p key={line} className={index === 0 ? "font-medium text-foreground" : undefined}>
          {line}
        </p>
      ))}
    </div>
  );
}

function SidebarThreadTooltip({
  thread,
  prefetch,
  project,
  projectDisplayName,
  environmentLabel,
  environmentMachine,
  providerEntry,
  providerEntryByInstanceId,
  showInstanceBadge,
  modelInstanceId,
  modelLabel,
  branchMismatch,
  terminalStatus,
  terminalProcessCount,
}: {
  thread: SidebarThreadSummary;
  prefetch: SidebarPrefetch;
  project: ProjectFaviconProject | null;
  projectDisplayName: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  providerEntry: RowProviderEntry | null;
  providerEntryByInstanceId: ReadonlyMap<string, RowProviderEntry>;
  showInstanceBadge: boolean;
  modelInstanceId: string;
  modelLabel: string;
  branchMismatch: {
    threadBranch: string;
    currentBranch: string;
  } | null;
  terminalStatus: TerminalStatusIndicator | null;
  terminalProcessCount: number;
}) {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const driverKind = providerEntry?.driverKind ?? null;
  const previousProviderNames = thread.providerInstanceHistory
    .filter((instanceId) => instanceId !== modelInstanceId)
    .map((instanceId) => providerEntryByInstanceId.get(instanceId)?.displayName ?? instanceId);
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const hoverFailureText = useNowMinuteValue((nowMs) =>
    resolveSidebarHoverFailureText(thread, nowMs),
  );
  if (privacy)
    return (
      <ThreadHoverCardPopup side="right" align="start" sideOffset={4} className="w-64">
        <ThreadHoverCard title={privateLabel("Chat", thread.id, thread.title)}>
          <p className="text-xs text-muted-foreground">
            Details hidden while screen recording privacy is on.
          </p>
        </ThreadHoverCard>
      </ThreadHoverCardPopup>
    );
  return (
    <ThreadHoverCardPopup side="right" align="start" sideOffset={4} className="w-64">
      <ThreadHoverCard
        title={privateLabel("Chat", thread.id, thread.title)}
        footer={
          <>
            <SidebarWorkDetail thread={thread} />
            <SidebarThreadMessagePreview thread={thread} prefetch={prefetch} />
            {supportsMultiplePullRequests && thread.pullRequests.length > 0 ? (
              <div className="border-t border-border/60 pt-2 pl-0.5 text-xs text-muted-foreground">
                <ThreadPullRequestsMiniList pullRequests={thread.pullRequests} />
              </div>
            ) : null}
          </>
        }
      >
        {projectDisplayName ? (
          <div className="flex min-w-0 items-center gap-2">
            {project ? <ProjectFavicon project={project} className="size-3 shrink-0" /> : null}
            <div className="min-w-0 truncate text-foreground/75">{projectDisplayName}</div>
          </div>
        ) : null}
        {environmentLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            <EnvironmentMachineIcon
              kind={environmentMachine}
              className="size-3 shrink-0 stroke-muted-foreground"
            />
            <div className="min-w-0 truncate text-foreground/75">{environmentLabel}</div>
          </div>
        ) : null}
        {thread.branch ? (
          <div className="flex min-w-0 items-center gap-2">
            <GitBranchIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <MiddleTruncate value={thread.branch} className="flex" />
          </div>
        ) : null}
        {branchMismatch ? (
          <div className="flex min-w-0 items-start gap-2 text-warning-foreground">
            <CircleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
            <div className="min-w-0 flex-1 wrap-break-word leading-5">
              You're currently checked out on another branch.
            </div>
          </div>
        ) : null}
        {driverKind ? (
          <div className="flex min-w-0 items-center gap-2">
            <ProviderInstanceIcon
              model={thread.modelSelection.model}
              driverKind={driverKind}
              displayName={
                providerEntry?.displayName ?? thread.runtime?.providerName ?? modelInstanceId
              }
              accentColor={providerEntry?.accentColor}
              acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
              acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
              // Initials would swallow a size-3 glyph: accent dot, name in label.
              showBadge={showInstanceBadge && providerEntry?.accentColor !== undefined}
              iconClassName="size-3 shrink-0 grayscale opacity-60"
            />
            <div className="min-w-0 truncate text-foreground/75">
              {showInstanceBadge && providerEntry
                ? `${modelLabel} · ${providerEntry.displayName}`
                : modelLabel}
            </div>
          </div>
        ) : null}
        {previousProviderNames.length > 0 ? (
          <div className="flex min-w-0 items-center gap-2">
            <ArrowRightLeftIcon className="size-3 shrink-0 stroke-muted-foreground" />
            <div className="min-w-0 truncate text-foreground/75">
              Handed off from {previousProviderNames.join(", ")}
            </div>
          </div>
        ) : null}
        {terminalStatus ? (
          <div className="flex min-w-0 items-center gap-2">
            <TerminalIcon
              aria-hidden
              className={cn("size-3 shrink-0", terminalStatus.colorClass)}
            />
            <div className="min-w-0 truncate text-foreground/75">
              {terminalProcessLabel(terminalProcessCount)}
            </div>
          </div>
        ) : null}
        {hoverFailureText ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-2",
              thread.runtime?.lastErrorClass === "usage_limit"
                ? "text-warning-foreground"
                : "text-error-foreground",
            )}
          >
            <CircleAlertIcon className="size-3 shrink-0 stroke-current" />
            <div className="min-w-0 truncate">{hoverFailureText}</div>
          </div>
        ) : null}
      </ThreadHoverCard>
    </ThreadHoverCardPopup>
  );
}

/**
 * Hover entry point for snooze: a clock button opening the preset menu.
 * Controlled by the row (which also uses the open state to pin its hover
 * actions while the menu is up).
 */
function SnoozeMenuButton(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat } = props;
  // Presets resolve at open time so "In 1 hour" is relative to the click,
  // not to when the row mounted.
  const presets = useMemo(
    () => (open ? resolveSnoozePresets(new Date(), timestampFormat) : []),
    [open, timestampFormat],
  );
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label="Snooze chat"
                  onClick={(event) => event.stopPropagation()}
                  onDoubleClick={(event) => event.stopPropagation()}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
            />
          }
        >
          <ClockIcon className="size-3.5" />
        </TooltipTrigger>
        <TooltipPopup>Snooze chat</TooltipPopup>
      </Tooltip>
      <MenuPopup side="bottom" align="end">
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              onSnooze(preset);
            }}
          >
            {preset.label}
            <span className="ms-auto text-xs text-muted-foreground tabular-nums">
              {preset.whenLabel}
            </span>
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze();
            if (choice) onSnooze(choice);
          }}
        >
          Custom…
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

// Subset of useSortable applied to a thread row's root <li>. Listeners go
// on the whole row (no dedicated handle): the pointer sensor's distance
// constraint keeps plain clicks working, and we skip dnd-kit's aria
// attributes since there is no keyboard sensor and the row body already
// carries its own button semantics.
type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

/** What a row shows that the list works out for all its rows at once. */
interface SidebarRowFacts {
  /** A lead stays highlighted while a subagent is open. Only the open chat owns its composer. */
  readonly isActive: boolean;
  readonly isOpen: boolean;
  readonly isSplitSecondary: boolean;
  readonly presentation: SessionBoxPresentation | undefined;
  readonly jumpLabel: string | null;
  readonly wokeAt: string | null;
  readonly snoozeWakeLabelText: string | null;
}

type RenderThreadRow = (
  thread: EnvironmentThreadShell,
  section: SidebarSection | "archived",
  facts: SidebarRowFacts,
  sortable?: SortableThreadRowBag,
  box?: SessionBoxPresentation,
  searchOption?: SidebarRowSearchOption,
) => ReactNode;

/**
 * A row's place in the drag order. While agents work the list updates several times a second for
 * one chat or none in it, so each fact is its own prop and only the rows it changed for redraw.
 */
const SortableThreadRow = memo(function SortableThreadRow(
  props: {
    id: string;
    disabled: boolean;
    /** Drags wait while another chat's action is on its way, in every row at once. */
    paused: boolean;
    contextDrag: boolean;
    thread: EnvironmentThreadShell;
    section: SidebarSection;
    render: RenderThreadRow;
  } & SidebarRowFacts,
) {
  const canOperateThread = useEnvironmentScope(
    props.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.id,
    disabled: { draggable: props.disabled || !canOperateThread },
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // Disabling dnd-kit's draggable drops its listeners, so a pause would rerender every
  // memoized row, and again when it ends. The listeners stay and ignore the press instead.
  const isPaused = useStableCallback(() => props.paused);
  const rowListeners = useMemo(() => pausableListeners(listeners, isPaused), [listeners, isPaused]);
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = useMemo(
    () => ({
      listeners: rowListeners,
      setNodeRef,
      transform: props.contextDrag ? null : transform,
      // The lifted row normally follows the pointer without a transition.
      // When it becomes a context ghost, glide its sidebar copy back home.
      transition: props.contextDrag && isDragging ? "transform 150ms ease-out" : transition,
      isDragging: isDragging && !props.contextDrag,
    }),
    [rowListeners, setNodeRef, transform, transition, isDragging, props.contextDrag],
  );
  return props.render(props.thread, props.section, props, bag);
});

/**
 * A filter's or search's row. Its option object holds callbacks and its place among the results,
 * so it is made here and kept: made in the list, every result redrew with each update of any chat.
 */
const SearchResultRow = memo(function SearchResultRow(
  props: {
    thread: EnvironmentThreadShell;
    section: SidebarSection | "archived";
    index: number;
    count: number;
    highlighted: boolean;
    query: string;
    match: EnvironmentThreadSearchMatch | null;
    onHighlight: (index: number) => void;
    onSelect: (thread: EnvironmentThreadShell) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
    onRestoreFocus: (index: number) => void;
    render: RenderThreadRow;
  } & SidebarRowFacts,
) {
  const { count, highlighted, index, match, onKeyDown, query } = props;
  const onHighlight = useStableCallback(() => props.onHighlight(props.index));
  const onSelect = useStableCallback(() => props.onSelect(props.thread));
  const onRestoreFocus = useStableCallback(() => props.onRestoreFocus(props.index));
  const searchOption = useMemo(
    () => ({
      id: `sidebar-thread-search-result-${index}`,
      index,
      count,
      highlighted,
      query,
      match,
      onHighlight,
      onSelect,
      onKeyDown,
      onRestoreFocus,
    }),
    [count, highlighted, index, match, onHighlight, onKeyDown, onRestoreFocus, onSelect, query],
  );
  return props.render(props.thread, props.section, props, undefined, undefined, searchOption);
});

// Unsent work shares one look: the new-thread draft rows and thread rows
// with unsent composer text both use this tint and pen so they read alike.
const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";
const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

// Structural list items — the section headers and the
// empty-section placeholders — take part in the sortable list so they shift
// with the rows and the gap can open on either side of them. They can't be
// picked up, and a marker is the sortable `over` when the pointer is on it,
// which resolveSidebarDropTarget turns into the section the gap sits in.
function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  "data-testid"?: string;
}) {
  const { setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: { draggable: true },
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        // A newly revealed target must not slide from its hidden position.
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

// Empty targets stay measurable without reserving space at rest. The sorting
// strategy opens their hint space during a drag.
function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

// Pointer travel before a press on a row starts a drag, or a press on its
// action button starts a sweep. Shorter presses stay clicks.
const SIDEBAR_DRAG_DISTANCE = 6;

type SidebarSweepAction = "settle" | "unsettle" | "unsnooze";

// Zero-height markers reserve no label space at rest. During a drag the
// sorting strategy opens 24px for a 16px label with 4px clearance on each side.
const SIDEBAR_DRAG_LABEL_HEIGHT = 24;

function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
  /**
   * A section head at rest ("Pinned" over pinned chats, "Chats" over the rest), shown while
   * any chat is pinned. It is the boundary label too, so a drag measures and crosses it.
   */
  head?: string | undefined;
}) {
  if (props.head !== undefined) {
    return (
      <SortableSidebarMarker
        marker={props.marker}
        data-testid={`sidebar-${props.marker}`}
        className={cn("relative mx-0.5", props.marker === "pinned-divider" ? "h-8.5" : "h-7")}
      >
        <div
          data-sidebar-section-head=""
          className={cn(
            "flex h-full items-end px-2 pb-1.25 text-2xs font-semibold tracking-wide transition-colors motion-reduce:transition-none",
            props.isDropTarget ? "text-primary" : "text-muted-foreground",
          )}
        >
          {props.head}
        </div>
      </SortableSidebarMarker>
    );
  }
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="pointer-events-none relative mx-0.5 -mb-px h-0"
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

function useSidebarShelf(
  storageKey: string,
  first: EnvironmentThreadShell | undefined,
  list: RefObject<HTMLUListElement | null>,
) {
  const [expanded, setExpanded] = useLocalStorage(storageKey, false, Schema.Boolean);
  // The header can be the last visible line. Reveal the first chat only for
  // a click here, never on startup or when another window opens the shelf.
  const opening = useRef(false);
  const toggle = useCallback(() => {
    opening.current = !expanded;
    setExpanded((value) => !value);
  }, [expanded, setExpanded]);
  useLayoutEffect(() => {
    if (!opening.current) return;
    opening.current = false;
    if (!expanded || !first) return;
    const key = scopedThreadKey(scopeThreadRef(first.environmentId, first.id));
    list.current
      ?.querySelector(
        `[data-thread-item="${globalThis.CSS.escape(key)}"] [data-sidebar-thread-row]`,
      )
      ?.scrollIntoView({ block: "nearest" });
  }, [expanded, first, list]);
  return [expanded, toggle] as const;
}

// Shelf headers stay visible and keep their measured height while dragging.
function SidebarSectionHeader(props: {
  marker: "working-header" | "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count; the classic look shows it only while the shelf is collapsed. */
  count: number;
  className?: string;
  // While dragging, the settled header reads at full strength and takes the
  // accent while the lifted row is over it.
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf =
    props.marker === "working-header"
      ? "working"
      : props.marker === "snoozed-header"
        ? "snoozed"
        : "settled";
  const snoozed = shelf === "snoozed";
  const redesign = useClientSettings((settings) => settings.redesignEnabled);
  const count = redesign || !props.toggle.expanded ? props.count : null;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        onClick={props.toggle.onToggle}
        expanded={props.toggle.expanded}
        tone={
          props.isDropTarget ? "accent" : props.dragging ? "emphasized" : snoozed ? "info" : "muted"
        }
        data-testid={`sidebar-${shelf}-shelf-toggle`}
        accessory={
          count !== null ? (
            <span className="font-normal text-sidebar-muted-foreground tabular-nums">{count}</span>
          ) : null
        }
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

// One unsent draft session the user has invested content in. Two lines,
// nothing else: project name, then the typed prompt. All the draft's
// settings (model, env mode, branch, worktree) still travel with it —
// clicking is a plain navigation to /draft/$draftId, which touches nothing.
// While the draft is open the row renders a frozen snapshot (see
// SidebarDraftBlock); memoized so per-keystroke block re-renders skip it
// entirely.
const SidebarDraftRow = memo(function SidebarDraftRow(props: {
  draftId: DraftId;
  composer: ComposerThreadDraftState;
  project: ProjectFaviconProject | null;
  projectDisplayName: string | null;
  isActive: boolean;
  onNavigate: (draftId: DraftId) => void;
  onDiscard: (draftId: DraftId) => void;
  onContextMenu: (draftId: DraftId, position: { x: number; y: number }) => void;
}) {
  const { composer, draftId, onContextMenu, onDiscard, onNavigate } = props;
  const privateLabel = usePrivacyLabel();
  const promptPreview =
    replaceComposerContextReferences(composer.prompt, (occurrence) => occurrence.label)
      .trim()
      .split("\n", 1)[0] ?? "";
  // images mirrors persistedAttachments once rehydration finishes; before
  // that only the persisted list is populated, hence max not sum.
  const attachmentCount =
    Math.max(composer.images.length, composer.persistedAttachments.length) +
    composer.files.length +
    composer.terminalContexts.length +
    composer.previewAnnotations.length +
    composer.reviewComments.length;
  const preview = privateLabel(
    "Chat",
    draftId,
    promptPreview.length > 0
      ? promptPreview
      : `${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`,
  );
  const accessibility = resolveSidebarRowAccessibility({
    title: preview,
    statusLabel: "Unsent draft",
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });
  const handleActivate = useCallback(() => onNavigate(draftId), [draftId, onNavigate]);
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      // Keys targeting the nested discard button belong to the button:
      // preventDefault here would swallow Space's synthesized click and
      // navigate instead of discarding.
      if ((event.target as HTMLElement).closest("button")) return;
      if (
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        focusSidebarRow(event.key, event.currentTarget)
      ) {
        event.preventDefault();
        return;
      }
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        onContextMenu(draftId, { x: rect.left, y: rect.bottom });
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (shouldActivateSidebarRow(event)) onNavigate(draftId);
      }
    },
    [draftId, onContextMenu, onNavigate],
  );
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      onContextMenu(draftId, { x: event.clientX, y: event.clientY });
    },
    [draftId, onContextMenu],
  );
  const handleDiscard = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      // The next draft has moved up by the second half of a double click.
      if (isTrailingDoubleClick(event.detail)) return;
      onDiscard(draftId);
    },
    [draftId, onDiscard],
  );
  return (
    <li className="list-none py-0.5">
      <div
        role="link"
        tabIndex={0}
        aria-label={accessibility.label}
        aria-current={accessibility.current}
        data-testid="sidebar-draft-row"
        data-sidebar-thread-row
        className={cn(
          "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-lg text-left text-sidebar-foreground outline-none select-none transition-[background-color,color,scale] duration-100 ease-out motion-reduce:transition-none active:scale-[0.99] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.isActive
            ? "bg-sidebar-row-active ring-1 ring-inset ring-sidebar-border/45"
            : draftSurfaceClassName,
        )}
        onClick={handleActivate}
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
      >
        <span className="sr-only">{preview}</span>
        <div className="relative z-10 h-[3.375rem] px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)">
          <div className="flex h-5 min-w-0 items-center gap-1.5">
            <SquarePenIcon aria-hidden className={draftPenClassName} />
            <span aria-hidden className="min-w-0 flex-1 truncate text-sm text-foreground">
              {preview}
            </span>
            <span className="ml-auto flex h-5 min-w-5 shrink-0 items-center justify-end">
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label="Discard draft"
                      onClick={handleDiscard}
                      className="pointer-events-none inline-flex cursor-pointer items-center rounded-md bg-transparent px-1 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
                    >
                      <XIcon className="size-3" />
                    </button>
                  }
                />
                <TooltipPopup side="top">Discard draft</TooltipPopup>
              </Tooltip>
            </span>
          </div>
          <div aria-hidden className="mt-0.5 truncate text-xs text-secondary-label">
            Unsent draft
          </div>
        </div>
      </div>
    </li>
  );
});

interface SidebarDraftRowData {
  draftId: DraftId;
  session: DraftSessionState;
  composer: ComposerThreadDraftState;
}

function readSidebarDraftSnapshot(routeDraftId: string): SidebarDraftRowData | null {
  const draftId = DraftId.make(routeDraftId);
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  const composer = store.getComposerDraft(draftId);
  return session && session.promotedTo == null && composer && composerDraftHasUserContent(composer)
    ? { draftId, session, composer }
    : null;
}

// Draft sessions with user content, surfaced above the pinned block so an
// interrupted "new thread" stays one click away. Self-contained (own store
// subscription + closing divider) so per-keystroke composer updates
// re-render only this block, never the whole sidebar. Vanishes at count 0.
const SidebarDraftBlock = memo(function SidebarDraftBlock(props: {
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  projectDisplayNameByKey: ReadonlyMap<string, { readonly displayName: string }>;
  routeDraftId: string | null;
  onNavigateToDraft: (draftId: DraftId) => void;
  onDraftContextMenu: (draftId: DraftId, position: { x: number; y: number }) => void;
}) {
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const draftsByThreadKey = useComposerDraftStore(
    useShallow((store) =>
      Object.fromEntries(
        Object.keys(store.draftThreadsByThreadKey).map(
          (key) => [key, store.draftsByThreadKey[key]] as const,
        ),
      ),
    ),
  );
  // The open draft's row is FROZEN at the moment the draft became the route:
  // it stays visible (like a thread row) but never repaints while the user
  // types. A draft that was never navigated away from has no snapshot to
  // freeze, so a fresh typing session shows no row at all. Captured
  // synchronously on route change (setState-during-render derived state) so
  // the row never flickers out for a frame between route change and capture.
  const [frozenActive, setFrozenActive] = useState<{
    routeDraftId: string | null;
    row: SidebarDraftRowData | null;
  }>({ routeDraftId: null, row: null });
  if (frozenActive.routeDraftId !== props.routeDraftId) {
    const row = props.routeDraftId !== null ? readSidebarDraftSnapshot(props.routeDraftId) : null;
    setFrozenActive({ routeDraftId: props.routeDraftId, row });
  }
  const drafts = useMemo(() => {
    const rows: SidebarDraftRowData[] = [];
    // Every non-promoted session with content gets a row, mapped or not:
    // new-thread surfaces mint fresh drafts and leave invested ones behind
    // unmapped, so the mapping only knows about the latest per project.
    for (const [draftKey, session] of Object.entries(draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (draftKey === props.routeDraftId) {
        // Open draft: render the frozen entry snapshot, or nothing for a
        // draft that has never been left. Gated on the LIVE session above so
        // send/discard still removes the row immediately.
        if (frozenActive.routeDraftId === draftKey && frozenActive.row !== null) {
          rows.push(frozenActive.row);
        }
        continue;
      }
      const composer = draftsByThreadKey[draftKey];
      if (!composer || !composerDraftHasUserContent(composer)) {
        continue;
      }
      rows.push({ draftId: DraftId.make(draftKey), session, composer });
    }
    rows.sort((left, right) => right.session.createdAt.localeCompare(left.session.createdAt));
    return rows;
  }, [draftThreadsByThreadKey, draftsByThreadKey, frozenActive, props.routeDraftId]);
  if (drafts.length === 0) {
    return null;
  }
  return (
    <>
      {drafts.map(({ composer, draftId, session }) => {
        const projectKey = `${session.environmentId}:${session.projectId}`;
        return (
          <SidebarDraftRow
            key={draftId}
            draftId={draftId}
            composer={composer}
            project={props.projectByKey.get(projectKey) ?? null}
            projectDisplayName={props.projectDisplayNameByKey.get(projectKey)?.displayName ?? null}
            isActive={draftId === props.routeDraftId}
            onNavigate={props.onNavigateToDraft}
            // The /draft/$draftId route redirects home on its own when the
            // draft it renders disappears, so discarding the open draft needs
            // no special-casing here.
            onDiscard={discardComposerDraft}
            onContextMenu={props.onDraftContextMenu}
          />
        );
      })}
      <li
        aria-hidden
        data-testid="sidebar-draft-divider"
        className="mx-2.5 my-1.5 h-px list-none bg-sidebar-border/60"
      />
    </>
  );
});

// Verb and icon on the lifted row while it hovers over another section. Uses
// the same icons as the row actions and context menu so the drop reads as the
// action it performs.
const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      Pin
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      Unpin
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      Settle
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      Un-settle
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      Wake
    </>
  ),
};

interface SidebarRowSearchOption {
  readonly id: string;
  readonly index: number;
  readonly count: number;
  readonly highlighted: boolean;
  /** The search words, marked in the title; empty for a filter alone. */
  readonly query: string;
  readonly match: EnvironmentThreadSearchMatch | null;
  readonly onHighlight: () => void;
  readonly onSelect: () => void;
  readonly onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  readonly onRestoreFocus: () => void;
}

/**
 * An activated row holds focus until the new chat's composer takes it. During that gap
 * the old chat can still be on screen, so address the draft by the row we opened.
 */
function keepInputWhileOpening(row: Element, target: ScopedThreadRef) {
  if (!(row instanceof HTMLElement) || row !== document.activeElement) return;
  const opening = new AbortController();
  const append = (event: Event, text: string) => {
    if (event.defaultPrevented || event.target !== row || !text) return;
    if (!readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)) return;
    event.preventDefault();
    event.stopPropagation();
    const store = useComposerDraftStore.getState();
    store.setPrompt(target, (store.getComposerDraft(target)?.prompt ?? "") + text);
  };
  row.addEventListener("blur", () => opening.abort(), { once: true });
  row.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.length === 1) append(event, event.key);
    },
    { signal: opening.signal },
  );
  row.addEventListener(
    "paste",
    (event) => {
      if (event.clipboardData && !event.clipboardData.files.length)
        append(event, event.clipboardData.getData("text/plain"));
    },
    { signal: opening.signal },
  );
}

const SidebarThreadRow = memo(function SidebarThreadRow(props: {
  thread: SidebarThreadSummary;
  /** What an idle chat has out ("Waiting on 2 monitors", "Next run 5:00 AM"), under its title. */
  waitingStatus?: string | null;
  prefetch: SidebarPrefetch;
  threadPrefetch: SidebarThreadPrefetch;
  variant: "card" | "slim" | "box" | "discord";
  // The session box to draw in the box layout (ranked and labeled by the list).
  box?: SessionBoxPresentation | undefined;
  // The chat's painting for the start of a list row.
  paint?: SessionBoxPaint | undefined;
  // Topic, color and tone for the row's animated background.
  aura?: RowAuraBase | undefined;
  // Settled rows un-settle, snoozed rows wake, and cards settle.
  variantAction: SidebarSweepAction;
  // False on environments whose server predates thread.settle/unsettle:
  // the lifecycle affordances hide entirely rather than fail on click.
  settlementSupported: boolean;
  // Same contract for thread.snooze/unsnooze.
  snoozeSupported: boolean;
  // Renders the pin glyph. Pinned cards keep the full settle/snooze quick
  // actions: settling clears the pin server-side, and snoozing hides the
  // card until wake with the pin intact underneath. The glyph is also the
  // in-row pin state cue (the pinned block has no header), so it always
  // shows while pinned; it only becomes a clickable unpin quick-action once
  // the pinning capability is confirmed, and stays a passive marker while
  // the descriptor is not loaded. Pinning itself lives in the context menu.
  pinningSupported: boolean;
  isPinned: boolean;
  isPending: boolean;
  // Present on rows whose server supports every drop outcome: dnd-kit
  // sortable bag applied to the row root so the whole row drags (the
  // pointer sensor's distance constraint keeps plain clicks working).
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  // While dragging, the pin marker stays only for a pinned thread still over
  // the pinned section. Any other position shows the verb badge instead, and
  // the badge carries its own icon.
  dragOverPinned: boolean;
  // The action this row will take when the sweep is released.
  sweepAction: SidebarSweepAction | null;
  // Compact wake countdown ("2h") for rows in the snoozed shelf.
  snoozeWakeLabelText: string | null;
  // When a snooze ended (timer or early wake); drives the Woke pill until
  // the user visits the thread.
  wokeAt: string | null;
  isActive: boolean;
  isOpen: boolean;
  isSplitSecondary?: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  readOpensPullRequestsInRightPanel: () => boolean;
  jumpLabel: string | null;
  currentEnvironmentId: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  scratchMachineLabel: string | null;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, RowProviderEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string, originalTitle: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (threadRef: ScopedThreadRef, position: { x: number; y: number }) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onUnpin: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
  changeRequestSnapshot: ThreadChangeRequestSnapshot | null;
  onChangeRequestSnapshot: (
    threadKey: string,
    snapshot: ThreadChangeRequestSnapshot | null,
  ) => void;
  /** In the filter and search list the row is an option of the listbox the search box drives. */
  searchOption?: SidebarRowSearchOption | undefined;
}) {
  const {
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onAcknowledgeWoke,
    onFileDropThreads,
    onRenameTitleChange,
    onSettle,
    onActionSweepStart,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    onUnpin,
    readOpensPullRequestsInRightPanel,
    renamingTitle,
    searchOption,
    thread: listed,
    variant,
    variantAction,
  } = props;
  const thread = useSidebarRowThread(
    listed,
    !searchOption && (variant === "card" || variant === "slim"),
  );
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const hasChatWindow = useHasChatWindow(threadRef);
  const prefetchIntent = useSidebarPrefetchIntent(
    threadKey,
    props.prefetch,
    props.threadPrefetch,
    sidebarPrefetchRevision(thread),
    props.isOpen,
  );
  const canOperateThread =
    useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) && !props.isPending;
  useEffect(() => {
    if ((!canOperateThread || privacy) && isRenaming) onCancelRename();
  }, [canOperateThread, privacy, isRenaming, onCancelRename]);
  const { leaseLiveStatus, rowRef: observeRow } = useSidebarRowSubscriptionLease(props.isOpen);
  const rowRef = useCallback(
    (row: HTMLElement | null) => {
      if (!row) return;
      const stop = observeRow(row);
      return () => {
        stop?.();
        // Settle and Delete can take the row that the menu just returned focus to.
        if (!row.contains(document.activeElement)) return;
        restoreSidebarFocus(row);
      };
    },
    [observeRow],
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const isSelected = useThreadSelectionStore((state) => state.selectedThreadKeys.has(threadKey));
  const openPrLink = useOpenPrLink();
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: thread.environmentId,
    threadId: thread.id,
  });
  const terminalStatus = terminalStatusFromRunningIds(runningTerminalIds);
  const terminalProcessCount = runningTerminalIds.length;
  // Unsent composer text on this thread. The open thread shows its own
  // composer, so the marker only decorates rows you have navigated away from.
  const hasUnsentDraft = useThreadHasUnsentDraft(threadRef) && !props.isOpen;
  const handleDiscardDraftClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      discardComposerDraft(threadRef);
    },
    [threadRef],
  );

  const gitCwd = thread.worktreePath ?? props.project?.workspaceRoot ?? null;
  const linkedPullRequestStatus = useLinkedThreadPullRequest(
    thread.environmentId,
    thread.linkedPullRequest,
    leaseLiveStatus,
    thread.pullRequests,
    thread.branchPullRequest,
  );
  const gitStatus = useEnvironmentQuery(
    leaseLiveStatus && (thread.branch != null || thread.worktreePath !== null) && gitCwd !== null
      ? vcsEnvironment.status({
          environmentId: thread.environmentId,
          input: { cwd: gitCwd, includeRemote: false },
        })
      : null,
  );
  const visibleGitStatus = useRetainedValue(
    JSON.stringify([thread.environmentId, gitCwd]),
    gitStatus.data,
  );
  const checkoutThread = withoutRemovedCheckout(thread, visibleGitStatus);
  const pr = linkedPullRequestStatus?.pr ?? null;
  const supportsMultiplePullRequests = useSupportsMultiplePullRequests(thread.environmentId);
  const currentLinkedPr = supportsMultiplePullRequests
    ? resolveThreadCurrentPullRequestLink(thread.pullRequests)
    : null;

  // Same semantics as the legacy sidebar (never-visited counts as read):
  // switching sidebars must not light up every historical thread as unread.
  const isUnread =
    (variant !== "discord" || !props.isOpen) &&
    sidebarThreadIsUnread(thread, localLastVisitedAt, variant === "discord");
  const pause =
    thread.source.limitRecovery?.autoResume &&
    thread.source.limitRecovery.runId === thread.source.latestRunId
      ? thread.source.limitRecovery.delegated
      : undefined;
  const rawStatus = pause ? "ready" : resolveSidebarThreadStatus(thread);
  const connection = useEnvironmentPresentationValue(
    thread.environmentId,
    (presentation) => presentation?.connection,
  );
  const connectionPhase = connection?.phase;
  const attentionStatus = sidebarAttentionStatus(thread, rawStatus);
  const status =
    attentionStatus === "plan"
      ? "plan"
      : resolveSidebarDisplayStatus(
          attentionStatus,
          connectionPhase,
          connection?.checking,
          hasPausedSubagents(thread.pendingBackgroundTasks),
        );
  const connectionStatus =
    status === "checking" ||
    status === "connecting" ||
    status === "reconnecting" ||
    status === "offline"
      ? status
      : null;
  // A turn that is still open but has shown nothing for a long while: possibly stuck, possibly a
  // slow silent step. The label says only what is known.
  const tryingAgain = status === "working" && thread.runtime?.retryAt !== undefined;
  const lastActivityAt =
    status === "working" && !tryingAgain ? resolveLastActivityAt(thread) : null;
  const isQuiet = useQuietTurn(lastActivityAt);
  // A turn that only waits (a sleep, or other chats) reads as calm as Waiting: no glow or
  // spinner. Its actions stay those of a working chat.
  const runWait = status === "working" ? turnWait(thread.source) : null;
  const box =
    props.box === undefined
      ? undefined
      : sessionBoxConnectionPresentation(props.box, connectionPhase, connection?.checking);
  const paint = props.paint;
  // The chat's picked or found picture, color and background (never seen by agents).
  const appearance = useThreadAppearance(thread.environmentId, thread.id);
  const look = auraLookProps(appearance);
  const rowLook = useClientSettings((settings) => settings.chatRowLook);
  // A real picture (found logo or upload) wins; otherwise the chat's painting. A chat set
  // to no picture shows neither; "Paintings only" keeps the original paintings.
  const hidesPicture = appearance.picture.kind === "none";
  const pictureAt = (size: number, showBadge = true) => (
    <ChatRowPicture appearance={appearance} paint={paint} size={size} showBadge={showBadge} />
  );
  // A list row's picture carries no status badge, so the states that want the owner keep
  // their mark beside the label: the working ring and the question marks. The rest of a
  // painted row's statuses are words alone, as in the mock.
  const showsStatusMark = (icon: string) =>
    !props.paint || icon === "working" || icon === "input" || icon === "approval";
  // A row draws state, never identity: only the open chat keeps its own effect, and every
  // other working chat shares one quiet glow. Settled and snoozed rows follow the same rule, so
  // the list's tail stays flat. "Chat backgrounds" off draws neither.
  const rowDecoration =
    props.sortable?.isDragging || rowLook === "classic" ? null : props.isActive ? (
      props.aura === undefined ? null : (
        <RowAura
          base={props.aura}
          seed={thread.id}
          effectSetting={look.effectSetting}
          tuning={look.tuning}
          color={look.color}
          picture={look.picture}
        />
      )
    ) : status === "working" &&
      !tryingAgain &&
      !isQuiet &&
      runWait === null &&
      connectionStatus === null ? (
      <RowWorkingGlow />
    ) : null;
  // A woken thread reappears at its original position (the sort is
  // deliberately static), so the pill has to carry the weight. Snoozing is
  // an explicit act, so the pill clears only when the user re-engages:
  // reading a completion-triggered wake, clicking the pill, sending a
  // message, settling, archiving, or a change request state that settles the
  // thread. Timer wakes survive a mere visit. An unparseable visit timestamp
  // counts as never-visited, so corrupt local data cannot eat the wake signal.
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = props.wokeAt === null ? null : parseTimestampDate(props.wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  // Color asks for attention. A failure the user has already opened keeps its
  // label but goes quiet, like it does in the Needs you count.
  const failureSeen = useNowMinuteValue(
    (nowMs) =>
      (status === "failed" || status === "limited") &&
      !failureNeedsYou({ ...thread, lastVisitedAt }, nowMs),
  );
  const usageLimitReset = useNowMinuteValue(
    (nowMs) => status === "limited" && isSidebarUsageLimitReset(thread, nowMs),
  );
  // Status hues come from the theme tokens the legacy sidebar's pills share
  // (warning approval, attention input, info working), so a thread reads the
  // same color everywhere it surfaces.
  const topStatus =
    connectionStatus !== null
      ? {
          label: connectionWorkLabel(connectionStatus),
          icon: "waiting" as const,
          className: "text-muted-foreground",
        }
      : status === "working"
        ? runWait !== null
          ? {
              label: turnWaitLabel(runWait),
              icon: "waiting" as const,
              className: "text-muted-foreground",
            }
          : isQuiet || tryingAgain
            ? {
                // Grey, not a warning: quiet is a fact, stuck would be a guess.
                label: tryingAgain ? "Trying again" : "Quiet",
                icon: "waiting" as const,
                className: "text-muted-foreground",
              }
            : {
                // A native /goal keeps the agent going across turns until it is met.
                label: thread.goal?.status === "active" ? "Goal" : "Working",
                icon: "working" as const,
                // No shimmer: a label that animates forever is noise in a sidebar
                // full of them (and repaints every vsync on high-refresh displays).
                // A step quieter than the info color, so "Needs you" leads the eye.
                className: "text-info-foreground/80",
              }
        : status === "waiting"
          ? {
              // Waiting is calm background presence (post-settle background
              // roster), not active progress, so the label keeps full strength.
              label: "Waiting",
              icon: "waiting" as const,
              className: "text-muted-foreground",
            }
          : status === "approval"
            ? {
                label: "Approval",
                icon: "approval" as const,
                className: "text-warning-foreground",
              }
            : status === "input" || status === "plan"
              ? {
                  // The same words as the filter above, the phone and the menu bar.
                  label: status === "plan" ? "Plan ready" : resolveSidebarInputStatusLabel(thread),
                  icon: "input" as const,
                  className: "text-attention-foreground",
                }
              : status === "limited"
                ? {
                    label: usageLimitReset ? "Limit reset" : "Limited",
                    icon: "failed" as const,
                    className: failureSeen ? "text-muted-foreground" : "text-warning-foreground",
                  }
                : status === "failed"
                  ? {
                      label: "Failed",
                      icon: "failed" as const,
                      className: failureSeen ? "text-muted-foreground" : "text-error-foreground",
                    }
                  : isWoke
                    ? {
                        // A reminder the owner set, not a request: strong, never amber.
                        label: "Woke",
                        icon: "woke" as const,
                        className: "text-foreground",
                      }
                    : null;
  const isWokeStatus = topStatus?.icon === "woke";

  const branchMismatch = resolveLocalCheckoutBranchMismatch({
    effectiveEnvMode: thread.worktreePath === null ? "local" : "worktree",
    activeWorktreePath: thread.worktreePath,
    activeThreadBranch: thread.branch,
    currentGitBranch: visibleGitStatus?.refName ?? null,
  });
  const prStatus = prStatusIndicator(
    pr,
    linkedPullRequestStatus?.sourceControlProvider,
    privateLabel,
  );

  const modelInstanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providerEntry = props.providerEntryByInstanceId.get(modelInstanceId) ?? null;
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, props.providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find(
    (model) => model.slug === thread.modelSelection.model,
  );
  const modelLabel = selectedModel
    ? getTriggerDisplayModelLabel(selectedModel)
    : thread.modelSelection.model;

  // The local environment is "this machine" and needs no marker; every other
  // one gets its machine glyph. With no local environment (the hosted app)
  // that is every thread, which is the point: the glyph is what tells rows on
  // different machines apart.
  const isRemote = thread.environmentId !== props.currentEnvironmentId;
  // Settings › Chats › Sidebar › Row details turns each extra off on this device.
  const hiddenRowDetails = useClientSettings((settings) => settings.hiddenChatRowDetails);
  const rowDetails = useMemo(() => chatRowDetailVisibility(hiddenRowDetails), [hiddenRowDetails]);
  const shownBranch = rowDetails.branch ? checkoutThread.branch : null;
  const showsScratchMachine =
    rowDetails.computer && !shownBranch && props.scratchMachineLabel !== null;

  const detailsTooltip = (
    <SidebarThreadTooltip
      thread={checkoutThread}
      prefetch={props.prefetch}
      project={props.project}
      projectDisplayName={props.projectDisplayName}
      environmentLabel={props.environmentLabel}
      environmentMachine={props.environmentMachine}
      providerEntry={providerEntry}
      providerEntryByInstanceId={props.providerEntryByInstanceId}
      showInstanceBadge={showInstanceBadge}
      modelInstanceId={modelInstanceId}
      modelLabel={modelLabel}
      branchMismatch={branchMismatch}
      terminalStatus={terminalStatus}
      terminalProcessCount={terminalProcessCount}
    />
  );

  const handleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (!isTrailingDoubleClick(event.detail)) clickSeries.row = scopedThreadKey(threadRef);
      onThreadClick(event, threadRef);
    },
    [onThreadClick, threadRef],
  );
  const handleAcknowledgeWokeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (props.wokeAt === null) return;
      onAcknowledgeWoke(threadRef, props.wokeAt);
    },
    [onAcknowledgeWoke, props.wokeAt, threadRef],
  );
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      // The menu restores focus here. After Snooze or Settle in a filter, the
      // empty search box would otherwise take the chat's Undo shortcut.
      if (searchOption?.query === "") event.currentTarget.focus({ preventScroll: true });
      onContextMenu(threadRef, { x: event.clientX, y: event.clientY });
    },
    [onContextMenu, searchOption?.query, threadRef],
  );
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.target !== event.currentTarget) return;
      if (
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        focusSidebarRow(event.key, event.currentTarget)
      ) {
        event.preventDefault();
        return;
      }
      if (
        event.key === "F2" &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        canOperateThread
      ) {
        event.preventDefault();
        onStartRename(threadRef, thread.title);
        return;
      }
      // The keyboard's way to the row menu (rename, pin, archive), as on draft rows.
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        onContextMenu(threadRef, { x: rect.left, y: rect.bottom });
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      if (!shouldActivateSidebarRow(event)) return;
      if (!props.isOpen) keepInputWhileOpening(event.currentTarget, threadRef);
      onThreadActivate(threadRef);
    },
    [
      canOperateThread,
      onContextMenu,
      onStartRename,
      onThreadActivate,
      props.isOpen,
      thread.title,
      threadRef,
    ],
  );
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (
        !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
        isRenaming ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      if ((event.target as HTMLElement).closest("button, a, input")) return;
      event.preventDefault();
      if (clickSeries.row === scopedThreadKey(threadRef)) onStartRename(threadRef, thread.title);
    },
    [isRenaming, onStartRename, thread.title, threadRef],
  );
  // How the row is pressed. A search option keeps focus in the search box, which owns the
  // keys (aria-activedescendant): a focused row would lose focus as the results close, and
  // its recovery scrolls the list away from the opened chat.
  const rowPress = searchOption
    ? {
        id: searchOption.id,
        role: "option",
        tabIndex: -1,
        "aria-selected": searchOption.highlighted,
        "aria-posinset": searchOption.index + 1,
        "aria-setsize": searchOption.count,
        onMouseMove: searchOption.onHighlight,
        onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
          prefetchIntent.onPointerDown(event);
          // The browser then sends no mousedown, which opens the Snooze menu and places the
          // cursor in the name being changed.
          if (!(event.target instanceof Element && event.target.closest("button, a, input")))
            event.preventDefault();
        },
        onClick: searchOption.onSelect,
        onKeyDown: searchOption.onKeyDown,
      }
    : {
        // Opens a chat and holds buttons of its own. A button may not hold others: screen
        // readers then skip Settle, Snooze and the pull request.
        role: "link",
        tabIndex: 0,
        onClick: handleClick,
        onDoubleClick: handleDoubleClick,
        onKeyDown: handleKeyDown,
      };
  const searchExcerpt =
    searchOption?.match && !privacy && threadSearchMatchHasExcerpt(searchOption.match) ? (
      <ThreadSearchMatchExcerpt
        compact
        match={{ ...searchOption.match, query: searchOption.query }}
      />
    ) : null;
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const fileDropHandlers = useMemo(
    () =>
      onFileDropThreads
        ? makeWorkspaceFileDropHandlers({
            setDragActive: setIsFileDragOver,
            addFiles: (files) => {
              onFileDropThreads(threadRef, files);
            },
            addFolders: () => {},
          })
        : null,
    [onFileDropThreads, threadRef],
  );
  useEffect(() => {
    if (!isFileDragOver) return;
    const clearFileDrag = () => setIsFileDragOver(false);
    window.addEventListener("dragend", clearFileDrag);
    return () => window.removeEventListener("dragend", clearFileDrag);
  }, [isFileDragOver]);
  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCommitRename(threadRef, renamingTitle, thread.title);
        if (searchOption) {
          searchOption.onRestoreFocus();
        } else {
          event.currentTarget
            .closest<HTMLElement>("[data-sidebar-thread-row]")
            ?.focus({ preventScroll: true });
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCancelRename();
        if (searchOption) {
          searchOption.onRestoreFocus();
        } else {
          event.currentTarget
            .closest<HTMLElement>("[data-sidebar-thread-row]")
            ?.focus({ preventScroll: true });
        }
      }
    },
    [onCancelRename, onCommitRename, renamingTitle, searchOption, thread.title, threadRef],
  );
  const handleRenameBlur = useCallback(() => {
    if (!renameCommittedRef.current) {
      renameCommittedRef.current = true;
      onCommitRename(threadRef, renamingTitle, thread.title);
    }
  }, [onCommitRename, renamingTitle, thread.title, threadRef]);
  const handleSettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      // The next chat may be under the pointer by the second half of a double click.
      if (isTrailingDoubleClick(event.detail)) return;
      clickSeries.row = null;
      onSettle(threadRef);
    },
    [onSettle, threadRef],
  );
  const handleActionPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      // Action buttons sweep their section rather than picking up the row.
      event.stopPropagation();
      onActionSweepStart(threadRef, variantAction, event.nativeEvent);
    },
    [onActionSweepStart, threadRef, variantAction],
  );
  const handleUnsettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (isTrailingDoubleClick(event.detail)) return;
      clickSeries.row = null;
      onUnsettle(threadRef);
    },
    [onUnsettle, threadRef],
  );
  const handleUnsnoozeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (isTrailingDoubleClick(event.detail)) return;
      clickSeries.row = null;
      onUnsnooze(threadRef);
    },
    [onUnsnooze, threadRef],
  );
  const handleUnpinClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (isTrailingDoubleClick(event.detail)) return;
      clickSeries.row = null;
      onUnpin(threadRef);
    },
    [onUnpin, threadRef],
  );
  const handleSnoozePreset = useCallback(
    (preset: Pick<SnoozePreset, "snoozedUntil">) => {
      onSnooze(threadRef, preset);
    },
    [onSnooze, threadRef],
  );
  // While the snooze popover is open the pointer leaves the row, which
  // would fade the hover actions out from under the open menu. Pin them and
  // suppress the row tooltip so its portal cannot overlap the popover.
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // Snooze is capability-gated; any chat on a supporting server can snooze.
  const showSnoozeButton = canOperateThread && props.snoozeSupported;
  // The card row draws its action slot whenever one of these may appear in it.
  const hasRowActions = props.settlementSupported || showSnoozeButton || hasUnsentDraft;
  // Picture rows unpin from the right-click menu or by dragging out of Pinned: a hover
  // Unpin sat mid-row, where clicks on the title landed on it.
  const rowActionsShown = hasRowActions;
  // If the thread becomes blocked while the popover is open, the button
  // unmounts without firing onOpenChange(false). Deriving the flag keeps a
  // stale true from permanently hiding the status label / pinning the
  // hover actions, and the effect clears the raw state so the popover
  // doesn't resurrect if the button later remounts.
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  if (!showSnoozeButton && snoozeMenuOpenRaw) {
    setSnoozeMenuOpen(false);
  }
  const handlePrClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>, targetUrl?: string) => {
      const url = targetUrl ?? pr?.url ?? currentLinkedPr?.url;
      if (!url) return;
      const showInRightPanel = targetUrl !== undefined || readOpensPullRequestsInRightPanel();
      const openedInRightPanel = openPrLink(event, url, showInRightPanel ? threadRef : undefined);
      if (openedInRightPanel && showInRightPanel && !props.isOpen) {
        onThreadActivate(threadRef);
      }
    },
    [
      onThreadActivate,
      openPrLink,
      readOpensPullRequestsInRightPanel,
      pr,
      currentLinkedPr,
      props.isOpen,
      threadRef,
    ],
  );

  // All sidebar rows share one surface model. Live threads used to look
  // like elevated cards while settled threads were plain rows, leaving neither
  // a useful hierarchy nor a reliable hover cue. Status now lives in the row
  // content; surface is reserved for interaction (hover, multi-select, route).
  // Picture rows (`card`) are quieter still: the open chat is one neutral fill without an
  // edge, and a chat waiting on the owner carries a faint amber fill, the same for every chat.
  const isAsking = status === "input" || status === "approval" || status === "plan";
  const rowSurfaceClassName = (card: boolean) =>
    cn(
      "group/sidebar-row relative isolate w-full cursor-pointer overflow-hidden rounded-lg text-left outline-none select-none transition-[background-color,color,scale] duration-100 ease-out motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      props.isActive
        ? card
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "bg-sidebar-row-active text-sidebar-foreground ring-1 ring-inset ring-sidebar-border/45"
        : props.isSplitSecondary
          ? "bg-sidebar-row-active/55 text-sidebar-foreground ring-1 ring-inset ring-sidebar-border/30 hover:bg-sidebar-row-active/80"
          : isSelected || props.sweepAction !== null
            ? "bg-sidebar-row-selected text-sidebar-foreground"
            : card && isAsking
              ? "bg-warning/8 text-sidebar-foreground hover:bg-sidebar-row-hover active:bg-sidebar-row-active"
              : hasUnsentDraft
                ? cn(draftSurfaceClassName, "text-sidebar-foreground")
                : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover active:bg-sidebar-row-active",
      !props.sortable?.isDragging && "active:scale-[0.99] motion-reduce:active:scale-100",
      isFileDragOver && "ring-1 ring-inset ring-primary/70",
      isFileDragOver && !props.isActive && !isSelected && "bg-sidebar-row-hover",
      // The search result the arrow keys are on.
      searchOption?.highlighted && !props.isActive && "bg-sidebar-row-hover",
      // The lifted row is an opaque card so the rows beneath it never show
      // through. The row tint is translucent in dark themes and the pointer
      // keeps the hover color applied, so both the tint and the solid sidebar
      // color are stacked as background images.
      props.sortable?.isDragging &&
        "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
    );
  // dnd-kit props for the row root. Same bag on both variants: every row in
  // the list translates around the gap as the drag passes it.
  const sortable = props.sortable;
  const sortableRootProps = sortable
    ? {
        ref: sortable.setNodeRef,
        style: {
          transform: CSS.Translate.toString(sortable.transform),
          transition: sortable.transition,
          // A zero-height boundary also makes dnd-kit scale the source to
          // zero. Only projected peers use scaleY as a visibility sentinel.
          visibility:
            !sortable.isDragging && sortable.transform?.scaleY === 0
              ? ("hidden" as const)
              : undefined,
        },
        ...sortable.listeners,
      }
    : {};
  // Sweeps reuse the corresponding row-drop action badge.
  const destinationVerb = sortable?.isDragging
    ? props.dropVerb
    : props.sweepAction === "unsnooze"
      ? "wake"
      : props.sweepAction;
  const dragDestination =
    destinationVerb !== null ? (
      <span
        role="status"
        className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
      >
        {dropVerbBadge[destinationVerb]}
      </span>
    ) : null;

  const questionId =
    !privacy &&
    rowDetails.preview &&
    thread.hasPendingUserInput &&
    variant === "card" &&
    connectionStatus === null
      ? thread.source.pendingRuntimeRequest?.id
      : undefined;
  const {
    data: requests,
    refresh: refreshRequests,
    isPending: readingRequests,
  } = useEnvironmentQuery(
    useMemo(
      () =>
        questionId
          ? serverEnvironment.needsYou({ environmentId: thread.environmentId, input: {} })
          : null,
      [thread.environmentId, questionId],
    ),
  );
  const question = pendingQuestionLine(requests?.items, thread.id, questionId);
  // The shared query may already be mounted for another chat. Revalidate a
  // cache miss once for a new request, never on every token or reconnect.
  const checkedQuestion = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      !questionId ||
      question ||
      !requests ||
      readingRequests ||
      checkedQuestion.current === questionId
    )
      return;
    checkedQuestion.current = questionId;
    refreshRequests();
  }, [questionId, question, requests, readingRequests, refreshRequests]);
  const quietSince =
    !privacy && (status === "working" || status === "waiting")
      ? thread.source.antigravityCommandQuietSince
      : undefined;
  const showBackground =
    !privacy &&
    (status === "ready" || status === "waiting") &&
    thread.runtime?.activeRunId == null &&
    variantAction === "settle" &&
    thread.pendingBackgroundTasks.length > 0;
  // Settled while its subagents still work: it keeps its card, and settling again says nothing.
  const settledAtWork = variantAction === "settle" && thread.settledOverride === "settled";
  const progressAt = useNowMinuteValue((now) => (quietSince || showBackground ? now : 0));
  const quietMinutes = antigravityCommandWaitMinutes(quietSince, progressAt);
  const phases = useBackgroundComputerPhases(thread.pendingBackgroundTasks);
  const background =
    showBackground && quietMinutes === null
      ? waitingChatProgress(
          thread.pendingBackgroundTasks,
          progressAt,
          clockTimeCallback(props.timestampFormat),
          phases,
        )
      : null;
  const progress =
    !privacy && pause
      ? subagentUsageLimitStatusLine(pause, clockTimeCallback(props.timestampFormat))
      : quietMinutes !== null
        ? antigravityCommandWaitLine(quietMinutes)
        : (background?.line ?? "");
  const shownStatus = question || progress || (topStatus?.label ?? (isUnread ? "Unread" : null));
  const mutedLabel = thread.notificationsMuted ? "Notifications muted" : null;
  // Kept out of the call below: the React Compiler can't take a condition inside its ||.
  const rowStatusLabel =
    shownStatus && mutedLabel ? `${shownStatus}, ${mutedLabel}` : shownStatus || mutedLabel;
  const accessibility = resolveSidebarRowAccessibility({
    title: privateLabel("Chat", thread.id, thread.title),
    // The row's label replaces its contents for screen readers, so the
    // unread dot's own "Unread" label is never read; carry it here.
    // The mute mark's label is lost the same way.
    statusLabel: rowStatusLabel,
    projectDisplayName: props.projectDisplayName,
    isActive: props.isActive,
  });

  const prBadgeShape = supportsMultiplePullRequests
    ? resolveThreadPullRequestBadge(thread.pullRequests)
    : null;
  const diff = rowDetails.changes ? latestRunDiff(thread) : null;
  const showsPullRequest =
    rowDetails.pullRequest &&
    (prBadgeShape?.kind === "stack" || Boolean(pr) || Boolean(currentLinkedPr));
  // A painted card with nothing under its title (no branch, machine, PR or diff) gives the
  // title both lines, so look-alike chats read apart instead of cutting off after a word.
  // What an idle chat has out ("1 subagent running", "Waiting on 2 monitors",
  // "Next run Tue 5:00 AM") crowded the status slot, so it gets the line under the title.
  const waitingLine =
    (progress || null) ??
    (rowDetails.waiting
      ? ((status === "waiting"
          ? presentBackgroundWaitInThreadRow(thread.pendingBackgroundTasks)
          : null) ??
        props.waitingStatus ??
        null)
      : null);
  // A workflow's lead shows its run under the title instead of "N subagents running".
  const workflowLeadSummary = useWorkflowLeadSummary(thread.environmentId, thread.id);
  const workflowLead = rowDetails.waiting ? workflowLeadSummary : null;
  const liveLine =
    !privacy && rowDetails.preview && status === "working" && connectionStatus === null && !isQuiet
      ? threadRowPreview({
          stepText: thread.source.currentStep
            ? sessionBoxStepText(
                sessionBoxActivity(thread.source.currentStep),
                thread.source.currentStep,
              )
            : null,
          replyPreview: thread.source.replyPreview,
        })?.text
      : null;
  // A failed run's own words, as on the phone; the hover card keeps the details.
  const errorLine =
    !privacy && rowDetails.preview && (status === "failed" || status === "limited")
      ? thread.runtime?.lastError || null
      : null;
  const detailLine =
    question ?? errorLine ?? waitingLine ?? (workflowLead === null ? liveLine : null);
  const leadsWithWorkflow = !question && !errorLine && !progress && workflowLead !== null;
  // Every card reads the same way: the title, ended by its time; what the chat is doing leads
  // the line below, so a growing duration never pushes the title out of view and the time and
  // the marks keep one column each from row to row. One elapsed time at most per row.
  const placement = resolveSidebarRowStatePlacement({
    statusIcon: topStatus?.icon ?? null,
    statusCounts: status === "working" || status === "waiting",
    progressShown: progress !== "",
  });
  const stateBelow = variant === "card" && placement.stateBelow;
  // A card's time sits under its title, after its state, so the end of the row is the
  // agent's logo alone: the time never crowds it.
  const timeBelow = variant === "card" && placement.titleEnd === "time";
  // A picture row puts the agent's logo in a column of its own at the row's end.
  const agentColumn = variant === "card" && props.paint !== undefined;
  // "Watching build" and "2 subagents running" already explain the wait.
  // Give that progress the whole line, including its own time, without a
  // second elapsed clock squeezing the important words off a narrow card.
  const progressAsStatus = stateBelow && topStatus?.icon === "waiting" && progress !== "";
  const wrapsTitle =
    !stateBelow &&
    !timeBelow &&
    !detailLine &&
    workflowLead === null &&
    thread.source.comparison == null &&
    variant !== "slim" &&
    variant !== "discord" &&
    // A list row with its picture hidden wraps too, instead of keeping an empty second line.
    (props.paint !== undefined || (props.box === undefined && !rowDetails.picture)) &&
    !shownBranch &&
    !showsScratchMachine &&
    diff === null &&
    !showsPullRequest &&
    // A search result keeps a line under its title for what matched.
    !searchOption?.query;
  // A lone Settle (28px) fits inside the time's slot (at least 32px), so the title stays whole.
  const settleFitsStatusSlot =
    placement.titleEnd === "time" &&
    !timeBelow &&
    // Plain pinned rows still add Unpin beside Settle; picture rows no longer do.
    (variant === "card" || !props.isPinned) &&
    !hasUnsentDraft &&
    !showSnoozeButton;
  // How far the hover actions reach over the title: their own width (Discard 26px, Snooze
  // and Settle 28px, 2px apart) less the time's slot (at least 32px) they cover first. Snooze plus Settle at the end of a title with no time reach 58px.
  const hoverActionsWidth =
    (hasUnsentDraft ? 26 + 2 : 0) +
    (showSnoozeButton ? 28 + 2 : 0) +
    (props.settlementSupported ? 28 + 2 : 0) -
    2;
  const titleFadeReach = Math.max(
    28,
    hoverActionsWidth - (placement.titleEnd === "time" && !timeBelow ? 32 : 0),
  );
  const renamingInline = isRenaming && canOperateThread && !privacy;
  const titleContent = renamingInline ? (
    <input
      autoFocus
      value={renamingTitle}
      aria-label="Chat title"
      data-chat-title-input
      onChange={(event) => onRenameTitleChange(event.target.value)}
      onFocus={(event) => selectFromStart(event.currentTarget)}
      onKeyDown={handleRenameKeyDown}
      onBlur={handleRenameBlur}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-sm font-medium text-card-foreground outline-none focus:border-foreground"
    />
  ) : (
    <span
      aria-hidden
      dir="auto"
      className={cn(
        "min-w-0 flex-1 text-left transition-[color,opacity] duration-100 ease-out motion-reduce:transition-none",
        "text-sm",
        variant === "slim" && !props.isActive
          ? "text-foreground/78 group-hover/sidebar-row:text-foreground group-focus-visible/sidebar-row:text-foreground"
          : "text-foreground",
        // Logical single-line clamping keeps RTL and mixed LTR/RTL titles starting at
        // their opening words and avoids leaving empty search highlights behind the "…".
        !wrapsTitle && "line-clamp-1 break-all",
        // The hover actions lie over the end of the title; it fades out under them, clear
        // for all but the leftmost 1rem of their reach. A lone Settle fits inside a status
        // label's slot, so the title stays whole there. A wrapping title keeps clear of the
        // slot instead.
        !wrapsTitle &&
          rowActionsShown &&
          !isWokeStatus &&
          !settleFitsStatusSlot &&
          (snoozeMenuOpen
            ? "[mask-image:linear-gradient(to_left,transparent_calc(var(--title-fade-reach)-1rem),black_calc(var(--title-fade-reach)+0.5rem))]"
            : "group-any-hover/sidebar-row:[mask-image:linear-gradient(to_left,transparent_calc(var(--title-fade-reach)-1rem),black_calc(var(--title-fade-reach)+0.5rem))] group-has-[[data-sidebar-row-actions]_:focus-visible]/sidebar-row:[mask-image:linear-gradient(to_left,transparent_calc(var(--title-fade-reach)-1rem),black_calc(var(--title-fade-reach)+0.5rem))]"),
        isRegeneratingTitle && "opacity-55",
        // A picture row's title is medium; an unread one is heavier, beside its dot.
        variant === "card" && (isUnread ? "font-semibold" : "font-medium"),
        // New design: a chat you've read recedes until you point at it, so unread ones lead.
        !isUnread &&
          !props.isActive &&
          "redesign:text-foreground/75 redesign:group-hover/sidebar-row:text-foreground redesign:group-focus-visible/sidebar-row:text-foreground",
      )}
      style={{ "--title-fade-reach": `${titleFadeReach}px` } as CSSProperties}
    >
      {searchOption?.query && !privacy ? (
        <HighlightedSearchText
          text={displayThreadTitle(thread.title)}
          query={searchOption.query}
          correction={searchOption.match?.titleCorrection}
        />
      ) : (
        privateLabel("Chat", thread.id, thread.title)
      )}
    </span>
  );
  const title =
    threadLinkEntries(thread).length === 0 ? (
      titleContent
    ) : wrapsTitle ? (
      <>
        <span className="me-1 inline-flex align-text-bottom">
          <LinkedChatGlyph thread={thread} />
        </span>
        {titleContent}
      </>
    ) : (
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <LinkedChatGlyph thread={thread} />
        {titleContent}
      </span>
    );
  const comparisonBadge = thread.source.comparison ? (
    <span
      role="img"
      aria-label={`${thread.source.comparison.threadIds.length} models`}
      className="absolute -right-1 -bottom-1 flex min-w-3 items-center justify-center rounded-full bg-muted px-0.5 text-3xs leading-3 text-muted-foreground tabular-nums"
    >
      {thread.source.comparison.threadIds.length}
    </span>
  ) : null;
  const accessibleTitle = isRenaming ? null : (
    <span className="sr-only">{privateLabel("Chat", thread.id, thread.title)}</span>
  );
  const unreadDot =
    isUnread && topStatus === null ? (
      <span role="img" aria-label="Unread" className="size-1.5 shrink-0 rounded-full bg-primary" />
    ) : null;

  // Stacks show their layer count; multiple unrelated links show their total count.
  // Either opens the thread's pull requests tab; a single PR link opens that PR and still
  // supports opening the host in a new tab.
  const handlePrListClick = useCallback(() => {
    useRightPanelStore.getState().open(threadRef, "pull-requests");
    if (!props.isOpen) onThreadActivate(threadRef);
  }, [onThreadActivate, props.isOpen, threadRef]);
  const prBadge = showsPullRequest ? (
    <ThreadPullRequestBadgeControl
      render={<InlineButton />}
      badge={prBadgeShape}
      pullRequests={thread.pullRequests}
      number={pr?.number ?? currentLinkedPr?.number}
      url={pr?.url ?? currentLinkedPr?.url}
      status={prStatus}
      onOpenList={handlePrListClick}
      onOpenPullRequest={handlePrClick}
    />
  ) : null;
  // A search for a pull request names the one that matched, when the row shows none.
  const searchPrNumber =
    searchOption?.query && !showsPullRequest ? (
      <ThreadSearchPullRequestNumber
        thread={thread}
        query={searchOption.query}
        enabled={leaseLiveStatus}
        settled={variant === "slim"}
      />
    ) : null;
  const processStatusIcons = rowDetails.activity ? (
    <>
      <ThreadTerminalStatusButton
        threadRef={threadRef}
        terminalIds={runningTerminalIds}
        onThreadActivate={onThreadActivate}
      />
    </>
  ) : null;
  // Same pen the new-thread draft rows lead with, so both kinds of unsent
  // work read the same way in the list.
  const draftIndicator = hasUnsentDraft ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label="Unsent draft"
            data-testid={`sidebar-draft-indicator-${thread.id}`}
            className="inline-flex shrink-0 items-center"
          />
        }
      >
        <SquarePenIcon aria-hidden className={draftPenClassName} />
      </TooltipTrigger>
      <TooltipPopup side="top">Unsent draft</TooltipPopup>
    </Tooltip>
  ) : null;
  const rowMarks =
    thread.notificationsMuted || hasChatWindow ? (
      <>
        {thread.notificationsMuted ? <ThreadMutedMark /> : null}
        {hasChatWindow ? <ChatWindowMark threadRef={threadRef} /> : null}
      </>
    ) : null;
  const showPin =
    props.isPinned && (!sortable?.isDragging || (props.dragOverPinned && props.dropVerb === null));
  const canUnpin = showPin && props.pinningSupported && canOperateThread && !sortable?.isDragging;
  // The hover actions lie over the row's right edge, which is where the pin sits: it
  // steps aside while they show, and Unpin joins them (see the actions below).
  const pinYieldsToActions = hasRowActions && !isWokeStatus;
  const pinHiddenUnderActions = !pinYieldsToActions
    ? undefined
    : snoozeMenuOpen
      ? "invisible"
      : "group-any-hover/sidebar-row:invisible group-has-[[data-sidebar-row-actions]_:focus-visible]/sidebar-row:invisible";
  const pinIndicator = showPin ? (
    canUnpin ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Unpin chat"
              onClick={handleUnpinClick}
              className={cn(
                "group/unpin inline-flex cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                pinHiddenUnderActions,
              )}
            />
          }
        >
          {/* Pin marks the pinned state at rest; hover and focus swap in pin-off so the
              icon reads as the action the button performs. */}
          <PinIcon
            aria-hidden
            className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
          />
          <PinOffIcon
            aria-hidden
            className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
          />
        </TooltipTrigger>
        <TooltipPopup>Unpin chat</TooltipPopup>
      </Tooltip>
    ) : (
      <PinIcon
        aria-label="Pinned"
        role="img"
        className={cn("size-3 shrink-0 text-muted-foreground/65", pinHiddenUnderActions)}
      />
    )
  ) : null;

  // The agent's logo ends picture cards and compact rows alike.
  const agentLogo = rowDetails.agent ? (
    <span aria-hidden data-row-agent className="pointer-events-none inline-flex shrink-0">
      <ChatAgentLogo
        thread={thread}
        providerEntryByInstanceId={props.providerEntryByInstanceId}
        column
      />
    </span>
  ) : null;

  if (variant === "box" && box) {
    return (
      <li data-thread-item={threadKey} {...(fileDropHandlers ?? {})} className="list-none">
        <Tooltip>
          <TooltipTrigger
            render={
              <div
                ref={rowRef}
                {...prefetchIntent}
                data-sidebar-thread-row
                data-sidebar-pending={props.isPending || undefined}
                role="link"
                tabIndex={0}
                aria-label={accessibility.label}
                aria-current={accessibility.current}
                data-testid="sidebar-row-box"
                aria-busy={props.isPending || undefined}
                className="group/sidebar-row relative cursor-pointer rounded-xl outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={handleClick}
                onKeyDown={handleKeyDown}
                onContextMenu={handleContextMenu}
              />
            }
          >
            {accessibleTitle}
            <SessionBox
              identity={thread.id}
              box={box}
              {...harnessMascotIdentity({
                driver: providerEntry?.driverKind ?? null,
                instanceId: modelInstanceId,
                model: thread.modelSelection.model,
                agentId: providerEntry?.acpRegistryAgentId ?? null,
              })}
              isActive={props.isActive}
              isSelected={isSelected}
              isPinned={props.isPinned}
              machineLabel={isRemote ? props.environmentLabel : null}
              accessory={
                draftIndicator || rowMarks ? (
                  <>
                    {draftIndicator}
                    {rowMarks}
                  </>
                ) : null
              }
            />
            {isRenaming && canOperateThread && !privacy ? (
              <div className="absolute inset-x-1 bottom-1 flex">{title}</div>
            ) : null}
            {props.jumpLabel ? (
              <span className="absolute top-1 left-1/2 -translate-x-1/2">
                <JumpHintBadge label={props.jumpLabel} />
              </span>
            ) : null}
          </TooltipTrigger>
          {detailsTooltip}
        </Tooltip>
      </li>
    );
  }

  if (variant === "discord") {
    const count = threadNeedsYouCount(thread, localLastVisitedAt);
    return (
      <li
        data-thread-item={threadKey}
        role={searchOption ? "presentation" : undefined}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className="dc-channel-item list-none [content-visibility:auto] [contain-intrinsic-size:auto_34px]"
      >
        <Tooltip disabled={sortable?.isDragging || snoozeMenuOpen || isRenaming}>
          <TooltipTrigger
            render={
              <div
                ref={rowRef}
                {...prefetchIntent}
                data-sidebar-thread-row
                data-sidebar-pending={props.isPending || undefined}
                {...rowPress}
                aria-label={`${accessibility.label}${count ? `, ${count} need you` : ""}`}
                aria-current={accessibility.current}
                data-selected={props.isActive || isSelected || searchOption?.highlighted}
                aria-busy={props.isPending || undefined}
                data-unread={isUnread}
                className="dc-channel-row group/sidebar-row"
                onContextMenu={handleContextMenu}
              />
            }
          >
            <span className="relative shrink-0">
              <HashIcon aria-hidden className="dc-channel-hash" />
              {comparisonBadge}
            </span>
            {title}
            {progress && (
              <span className="max-w-[48%] truncate text-xs text-muted-foreground">{progress}</span>
            )}
            {connectionStatus !== null ? (
              <span className="text-xs text-muted-foreground">
                {connectionWorkLabel(connectionStatus)}
              </span>
            ) : null}
            {draftIndicator}
            {rowMarks}
            {props.isPinned ? <PinIcon aria-label="Pinned" size={12} /> : null}
            {count > 0 ? (
              <span className="dc-channel-badge" role="img" aria-label={`${count} need you`}>
                {count}
              </span>
            ) : null}
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
            <span className="dc-channel-actions">
              {canOperateThread && props.settlementSupported ? (
                <button
                  type="button"
                  aria-label={
                    variantAction === "unsettle"
                      ? "Un-settle"
                      : variantAction === "unsnooze"
                        ? "Wake chat"
                        : "Settle chat"
                  }
                  onClick={
                    variantAction === "unsettle"
                      ? handleUnsettleClick
                      : variantAction === "unsnooze"
                        ? handleUnsnoozeClick
                        : handleSettleClick
                  }
                  onPointerDown={handleActionPointerDown}
                >
                  <CircleCheckIcon size={15} />
                </button>
              ) : null}
              {canOperateThread ? (
                <button
                  type="button"
                  aria-label="Rename chat"
                  onClick={(event) => {
                    event.stopPropagation();
                    onStartRename(threadRef, thread.title);
                  }}
                >
                  <SquarePenIcon size={14} />
                </button>
              ) : null}
              <button
                type="button"
                aria-label="Chat actions"
                onClick={(event) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  onContextMenu(threadRef, { x: rect.left, y: rect.bottom });
                }}
              >
                <EllipsisIcon size={16} />
              </button>
            </span>
            {sortable?.isDragging ? dragDestination : null}
          </TooltipTrigger>
          {detailsTooltip}
        </Tooltip>
      </li>
    );
  }

  if (variant === "slim") {
    return (
      <li
        data-thread-item={threadKey}
        role={searchOption ? "presentation" : undefined}
        {...sortableRootProps}
        {...(fileDropHandlers ?? {})}
        className={cn(
          // Matches the h-9 row so unrendered rows never shift the list when they paint.
          "list-none [content-visibility:auto] [contain-intrinsic-size:auto_36px]",
          sortable?.isDragging && "relative z-20",
        )}
      >
        <Tooltip disabled={sortable?.isDragging || isRenaming}>
          <TooltipTrigger
            render={
              <div
                ref={rowRef}
                {...prefetchIntent}
                data-sidebar-thread-row
                data-sidebar-pending={props.isPending || undefined}
                {...rowPress}
                aria-label={accessibility.label}
                aria-current={accessibility.current}
                data-testid="sidebar-row-slim"
                aria-busy={isRegeneratingTitle || props.isPending || undefined}
                className={cn(
                  rowSurfaceClassName(false),
                  "flex items-center gap-2.5 px-2.5",
                  searchExcerpt ? "min-h-9 py-1" : "h-9",
                )}
                onContextMenu={handleContextMenu}
              />
            }
          >
            {accessibleTitle}
            {rowDecoration}
            {(paint && !hidesPicture) || comparisonBadge ? (
              <span className="relative shrink-0">
                {paint ? pictureAt(22) : <HashIcon aria-hidden className="size-5" />}
                {comparisonBadge}
              </span>
            ) : null}
            {draftIndicator}
            {unreadDot}
            {searchExcerpt ? (
              <span className="flex min-w-0 flex-1 flex-col">
                {title}
                {searchExcerpt}
              </span>
            ) : (
              title
            )}
            {rowMarks}
            {pinIndicator}
            {processStatusIcons}
            {isRegeneratingTitle ? (
              <span role="status" className="sr-only">
                Regenerating title
              </span>
            ) : null}
            {searchPrNumber}
            {/* The PR badge stays outside the hover-fading slot: it must
              remain visible AND clickable while the row is hovered. Only
              the time/jump label yields to the settle affordance. */}
            {prBadge}
            {sortable?.isDragging ? (
              dragDestination
            ) : (
              <span
                className={cn(
                  "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end",
                  props.sweepAction !== null && "hidden",
                )}
              >
                <span
                  className={cn(
                    "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                    !isWoke && "group-any-hover/sidebar-row:opacity-0",
                  )}
                >
                  {connectionStatus !== null ? (
                    <span className="text-xs">{connectionWorkLabel(connectionStatus)}</span>
                  ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                    // Snoozed rows show when they come BACK, not when they were
                    // last touched — the return ticket is the row's whole story.
                    // The clock says paused; blue is kept for work in progress.
                    <span className="inline-flex items-center gap-1 text-xs tabular-nums">
                      <ClockIcon aria-hidden className="size-3 shrink-0" />
                      {props.snoozeWakeLabelText}
                    </span>
                  ) : isWoke ? (
                    // A wake can land straight in the settled tail (e.g. PR
                    // merged while snoozed); the signal must survive the trip.
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label="Dismiss Woke notification"
                            onClick={handleAcknowledgeWokeClick}
                            className="inline-flex cursor-pointer items-center gap-1 rounded-sm text-xs font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <AlarmClockIcon aria-hidden className="size-3" />
                            <span>Woke</span>
                          </button>
                        }
                      />
                      <TooltipPopup side="top">Dismiss Woke notification</TooltipPopup>
                    </Tooltip>
                  ) : progress && variantAction !== "unsettle" ? (
                    <span className="max-w-28 truncate text-xs">{progress}</span>
                  ) : (
                    <span className="text-xs">
                      <SidebarThreadTime
                        timestamp={
                          variantAction === "unsettle"
                            ? resolveSettledThreadTimestamp(thread)
                            : sidebarSessionActivityAt(thread)
                        }
                      />
                    </span>
                  )}
                </span>
                {variantAction === "unsnooze" ? (
                  !props.snoozeSupported ? null : (
                    <button
                      type="button"
                      aria-label="Wake chat now"
                      disabled={props.isPending}
                      onClick={handleUnsnoozeClick}
                      onPointerDown={handleActionPointerDown}
                      className={cn(
                        "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                        isWoke && "group-any-hover/sidebar-row:static",
                      )}
                    >
                      <AlarmClockOffIcon className="mb-px size-3" />
                    </button>
                  )
                ) : !props.settlementSupported ? null : variantAction === "unsettle" ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-label="Un-settle chat"
                          disabled={props.isPending}
                          onClick={handleUnsettleClick}
                          onPointerDown={handleActionPointerDown}
                          className={cn(
                            "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                            isWoke && "group-any-hover/sidebar-row:static",
                          )}
                        />
                      }
                    >
                      <Undo2Icon className="mb-px size-3.5" />
                    </TooltipTrigger>
                    <TooltipPopup side="top">Un-settle chat</TooltipPopup>
                  </Tooltip>
                ) : (
                  <button
                    type="button"
                    aria-label="Settle chat"
                    disabled={props.isPending}
                    onClick={handleSettleClick}
                    onPointerDown={handleActionPointerDown}
                    className={cn(
                      "pointer-events-none absolute inset-y-0 right-0 my-auto inline-flex size-7 cursor-pointer items-center justify-center rounded-md bg-transparent text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                      isWoke && "group-any-hover/sidebar-row:static",
                    )}
                  >
                    <CheckIcon className="size-3.5" />
                  </button>
                )}
              </span>
            )}
            {agentLogo}
            {props.sweepAction !== null ? dragDestination : null}
            {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
          </TooltipTrigger>
          {detailsTooltip}
        </Tooltip>
      </li>
    );
  }

  const trailingIcons = (
    <span
      aria-hidden
      data-row-icons
      className="pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1"
    >
      {rowDetails.computer && isRemote && !showsScratchMachine ? (
        <span className="inline-flex shrink-0 items-center text-sidebar-muted-foreground/70">
          <EnvironmentMachineIcon
            aria-hidden
            kind={props.environmentMachine}
            className="size-3.5"
          />
        </span>
      ) : null}
      {rowDetails.agent && !agentColumn ? (
        <ChatAgentLogo
          thread={thread}
          providerEntryByInstanceId={props.providerEntryByInstanceId}
        />
      ) : null}
    </span>
  );
  const agentMark = agentColumn ? agentLogo : null;
  // The time under the title: after the state ("Failed · 5m"), or leading the line on a quiet
  // chat ("37m · branch"). A question already says what is needed, so it goes without.
  // A quiet chat says what its agent last said, as on the phone.
  const idleReply =
    timeBelow && !stateBelow && !privacy && rowDetails.preview && !detailLine
      ? thread.source.replyPreview?.trim() || null
      : null;
  const idleDetailFollows =
    !stateBelow &&
    (searchExcerpt !== null ||
      (leadsWithWorkflow && workflowLead !== null) ||
      Boolean(detailLine) ||
      Boolean(idleReply) ||
      Boolean(shownBranch) ||
      showsScratchMachine);
  // Its own item of the line, so the gap is the same on both sides of every dot.
  const lineDot = (
    <span aria-hidden className="shrink-0">
      ·
    </span>
  );
  const timeUnderTitle =
    timeBelow && !question ? (
      <span className="flex shrink-0 items-center gap-1.5">
        {stateBelow && !sortable?.isDragging ? lineDot : null}
        <span data-row-time className="shrink-0 tabular-nums">
          <SidebarThreadTime timestamp={sidebarSessionActivityAt(thread)} spelled />
        </span>
      </span>
    ) : null;
  // A detail brings its own dot, so where neither fits no dot is left behind.
  const idleDot = timeUnderTitle !== null && idleDetailFollows ? lineDot : null;
  const detailDot = idleDot ?? (stateBelow && !progressAsStatus ? lineDot : null);
  // Room for a word or two, or it is left out: three letters and an ellipsis say nothing.
  const detailClassName = "flex min-w-18 flex-1 items-center gap-1.5";
  // A painted row's picture carries no badge; with chat backgrounds on, the states that want
  // the owner keep their mark (see showsStatusMark).
  const statusMark = (icon: NonNullable<typeof topStatus>["icon"]) =>
    !showsStatusMark(icon) ? null : icon === "working" ? (
      <WorkingStatusIndicator className="size-4 shrink-0" />
    ) : icon === "waiting" ? (
      <CircleDotDashedIcon aria-hidden className="size-4 shrink-0" />
    ) : icon === "input" ? (
      <MessageCircleQuestionIcon aria-hidden className="size-4 shrink-0" />
    ) : icon === "approval" ? (
      <ShieldQuestionIcon aria-hidden className="size-4 shrink-0" />
    ) : icon === "failed" ? (
      <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
    ) : null;
  // What the chat is doing, at the start of the line under the title.
  const stateLabel =
    topStatus === null || isWokeStatus ? null : (
      <StatusCrossfade
        // A failure ends the moment a new run starts: that swap is immediate, so two
        // statuses are never painted at once.
        key={statusSlotIdentity(topStatus.icon)}
        scopeKey={thread.id}
        statusKey={`${topStatus.icon}:${topStatus.label}:${topStatus.className}`}
        align="start"
        snapshot={
          <span
            data-row-status={topStatus.icon}
            className={cn(
              "inline-flex min-w-0 max-w-full items-center gap-1 font-medium",
              topStatus.className,
            )}
          >
            {statusMark(topStatus.icon)}
            <span className="truncate">{topStatus.label}</span>
          </span>
        }
      >
        <span
          data-row-status={topStatus.icon}
          className={cn(
            "inline-flex min-w-0 max-w-full items-center gap-1 font-medium",
            topStatus.className,
          )}
        >
          {statusMark(topStatus.icon)}
          {/* Not a live region: with many chats at work a screen reader would hear "Working"
              over and over without a name. `announce` says what matters, with the chat's title. */}
          <span className="truncate">{topStatus.label}</span>
          {!placement.stateClock ? null : runWait !== null ? (
            <span aria-hidden>
              <TurnWaitClock wait={runWait} />
            </span>
          ) : status === "working" ? (
            <span aria-hidden>
              {/* Quiet counts from the last sign of life, not the turn's start. */}
              <WorkingDuration
                startedAt={isQuiet ? lastActivityAt : resolveWorkingStartedAt(thread)}
              />
            </span>
          ) : status === "waiting" ? (
            <span aria-hidden>
              <WorkingDuration startedAt={resolveThreadWaitingStartedAt(thread)} />
            </span>
          ) : null}
        </span>
      </StatusCrossfade>
    );
  // The end of the title's line: when the chat last moved, or the Woke reminder (itself the
  // dismiss button). Empty while the state below counts its own time.
  const endLabel =
    placement.titleEnd === "woke" && topStatus !== null ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="Dismiss Woke notification"
              onClick={handleAcknowledgeWokeClick}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                topStatus.className,
              )}
            >
              <AlarmClockIcon aria-hidden className="size-4 shrink-0" />
              <span>{topStatus.label}</span>
            </button>
          }
        />
        <TooltipPopup side="top">Dismiss Woke notification</TooltipPopup>
      </Tooltip>
    ) : placement.titleEnd === "time" && !timeBelow ? (
      <span data-row-time className="font-medium text-muted-foreground">
        <SidebarThreadTime timestamp={sidebarSessionActivityAt(thread)} />
      </span>
    ) : null;
  // The visible state owns this slot's width: time or Woke at rest, actions on hover/keyboard
  // focus or while the popover is open. Keeping the hidden state out of flow lets the
  // project label reclaim space without either state overlapping it.
  const statusSlot = sortable?.isDragging ? (
    dragDestination
  ) : (
    <span
      className={cn(
        "group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs",
        placement.titleEnd !== null && !timeBelow && "min-w-8",
        props.sweepAction !== null && "hidden",
      )}
    >
      {/* Read-only status labels yield to the hover actions. Woke is
                    itself an action, so it stays pointer-enabled and visible
                    while the other controls appear beside it. */}
      <span
        className={cn(
          // The label keeps its place and only fades: when it left the flow
          // the wider actions took its width and the title re-wrapped
          // under the pointer.
          isWokeStatus
            ? "pointer-events-auto"
            : "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:opacity-0",
          "flex items-center self-center justify-self-end tabular-nums text-secondary-label transition-opacity duration-120 ease-out motion-reduce:transition-none",
          snoozeMenuOpen && !isWokeStatus && "pointer-events-none opacity-0",
          snoozeMenuOpen && isWokeStatus && "pointer-events-none absolute right-0 opacity-0",
        )}
      >
        {endLabel}
      </span>
      {rowActionsShown ? (
        <span
          data-sidebar-row-actions
          className={cn(
            // focus-visible, not focus-within: a mouse click leaves
            // the Settle button focused, and a plain focus-within
            // would keep the controls pinned over the status label
            // once the pointer moves away (e.g. after a failed
            // settle) instead of cross-fading back.
            // Laid over the row's right edge, where the title fades out
            // beneath them. A Woke label stays visible, so there they
            // take their own width beside it as before.
            "pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center gap-0.5 opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
            // A quick press on the title can land on Discard before it appears.
            // Switch hit targets halfway through the fade in, immediately on exit.
            "transition-[opacity,pointer-events] duration-120 ease-linear group-any-hover/sidebar-row:transition-discrete motion-reduce:transition-none",
            isWokeStatus && "has-[:focus-visible]:static group-any-hover/sidebar-row:static",
            snoozeMenuOpen && "pointer-events-auto opacity-100",
            snoozeMenuOpen && isWokeStatus && "static",
          )}
        >
          {hasUnsentDraft ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label="Discard draft"
                    onClick={handleDiscardDraftClick}
                    className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  />
                }
              >
                <XIcon className="size-3.5" />
              </TooltipTrigger>
              <TooltipPopup side="top">Discard draft</TooltipPopup>
            </Tooltip>
          ) : null}
          {showSnoozeButton ? (
            <SnoozeMenuButton
              open={snoozeMenuOpen}
              onOpenChange={setSnoozeMenuOpen}
              onSnooze={handleSnoozePreset}
              timestampFormat={props.timestampFormat}
            />
          ) : null}
          {props.settlementSupported ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={settledAtWork ? "Un-settle chat" : "Settle chat"}
                    disabled={props.isPending}
                    onClick={settledAtWork ? handleUnsettleClick : handleSettleClick}
                    onPointerDown={handleActionPointerDown}
                    className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-transparent text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
              >
                {/* Icon only, named by its tooltip: with the word the actions
                                were three times the status they replace and hid the title. */}
                {settledAtWork ? (
                  <Undo2Icon className="size-3.5" />
                ) : (
                  <CheckIcon className="size-3.5" />
                )}
              </TooltipTrigger>
              <TooltipPopup>{settledAtWork ? "Un-settle chat" : "Settle chat"}</TooltipPopup>
            </Tooltip>
          ) : null}
        </span>
      ) : null}
    </span>
  );
  const regeneratingTitleStatus = isRegeneratingTitle ? (
    <span role="status" className="sr-only">
      Regenerating title
    </span>
  ) : null;
  // Each wrapper is `contents` unless the title wraps: then the leading marks sit on its
  // first line, and the status stacks over the icons in a column of their own.
  const firstLine = wrapsTitle
    ? "flex h-4.75 shrink-0 items-center gap-1.5 empty:hidden"
    : "contents";

  return (
    <li
      data-thread-item={threadKey}
      role={searchOption ? "presentation" : undefined}
      {...sortableRootProps}
      {...(fileDropHandlers ?? {})}
      className={cn(
        // Matches the h-13 content box; the pb-px and the list's gap-px set rows 2px apart.
        "list-none pb-px [content-visibility:auto] [contain-intrinsic-size:auto_53px]",
        sortable?.isDragging && "relative z-20",
      )}
    >
      <Tooltip disabled={snoozeMenuOpen || sortable?.isDragging || isRenaming}>
        <TooltipTrigger
          render={
            <div
              ref={rowRef}
              {...prefetchIntent}
              data-sidebar-thread-row
              data-sidebar-pending={props.isPending || undefined}
              {...rowPress}
              aria-label={accessibility.label}
              aria-current={accessibility.current}
              data-testid="sidebar-row-card"
              data-sidebar-row-card=""
              aria-busy={isRegeneratingTitle || props.isPending || undefined}
              className={cn(rowSurfaceClassName(true), "rounded-xl")}
              onContextMenu={handleContextMenu}
            />
          }
        >
          {accessibleTitle}
          {rowDecoration}
          <div
            className={cn(
              "relative z-10 h-13",
              props.paint
                ? "flex items-center gap-2.5 ps-2 pe-2.5"
                : "px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
            )}
          >
            {pictureAt(32, false)}
            {/* Without a painting the two lines keep the row's own layout. */}
            <div className={props.paint ? "min-w-0 flex-1" : "contents"}>
              {/* The rename field takes the first line's flex layout; a field is not text to wrap. */}
              {wrapsTitle && !renamingInline ? (
                <div className="@container container-unskipped flex h-full min-w-0 items-start gap-1.5">
                  <span className={firstLine}>
                    {draftIndicator}
                    {unreadDot}
                  </span>
                  {/* The time (or Woke) floats at the end of the title's first line in a slot
                  as wide as the widest status, and the icons float at the end of its second, so
                  the hover actions never move a word of the title onto another line. A narrow
                  sidebar gives the title some of that slot back (see data-row-status-column in
                  index.css). */}
                  <div className="line-clamp-2 h-full min-w-0 flex-1 text-sm leading-4.75 break-words">
                    <div>
                      <div
                        data-row-status-column
                        className="float-right ms-1.5 flex h-4.75 items-center justify-end gap-1.5"
                      >
                        {statusSlot}
                        {props.sweepAction !== null ? dragDestination : null}
                      </div>
                      <div className="clear-right float-right ms-1.5 flex h-4.75 items-center gap-1.5 text-secondary-label text-xs">
                        {processStatusIcons}
                        {rowMarks}
                        {trailingIcons}
                      </div>
                      {title}
                    </div>
                  </div>
                  {regeneratingTitleStatus}
                </div>
              ) : (
                <div
                  className={cn("flex min-w-0 items-center gap-1.5", props.paint ? "h-4.5" : "h-5")}
                >
                  {draftIndicator}
                  {unreadDot}
                  {title}
                  {regeneratingTitleStatus}
                  {statusSlot}
                  {/* A sweep hides the slot rather than unmounting it, so the
                  pressed action button stays connected and a cancelled sweep's
                  release click still fires and is consumed. */}
                  {props.sweepAction !== null ? dragDestination : null}
                </div>
              )}
              {wrapsTitle ? null : (
                <div
                  className={cn(
                    "flex min-w-0 items-center gap-1.5 text-xs",
                    props.paint ? "mt-px h-4 text-muted-foreground" : "mt-0.5 text-secondary-label",
                  )}
                >
                  {/* The state, time and detail share one line. What does not fit wraps to a
                  second line this box cuts off, so nothing runs under the agent's logo. */}
                  <span className="flex h-4 min-w-0 flex-1 flex-wrap content-start items-center gap-1.5 overflow-clip [overflow-clip-margin:4px]">
                    {thread.source.comparison ? (
                      <span className="shrink-0 text-muted-foreground">
                        {thread.source.comparison.threadIds.length} models
                      </span>
                    ) : null}
                    {progressAsStatus ? (
                      <span className="sr-only">{topStatus.label}</span>
                    ) : stateBelow && !question && !sortable?.isDragging ? (
                      <span className="flex min-w-0 max-w-full shrink items-center tabular-nums">
                        {stateLabel}
                      </span>
                    ) : null}
                    {timeUnderTitle}
                    {question && topStatus !== null ? (
                      // The question says what is needed, so it stands in for "Needs you", in the
                      // same amber, as on the phone.
                      <Tooltip>
                        <TooltipTrigger
                          render={<span />}
                          className={cn(
                            "flex min-w-0 flex-1 items-center gap-1",
                            topStatus.className,
                          )}
                        >
                          {statusMark(topStatus.icon)}
                          <span className="min-w-0 truncate">{question}</span>
                        </TooltipTrigger>
                        <TooltipPopup side="right" className="max-w-72 break-words">
                          {question}
                        </TooltipPopup>
                      </Tooltip>
                    ) : searchExcerpt ? (
                      // What matched the search, where a quiet chat says what its agent last said.
                      <span className={detailClassName}>
                        {detailDot}
                        {searchExcerpt}
                      </span>
                    ) : leadsWithWorkflow && workflowLead !== null ? (
                      <span className={detailClassName}>
                        {idleDot}
                        <WorkflowLeadLine summary={workflowLead} />
                      </span>
                    ) : progressAsStatus && background?.label ? (
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="min-w-0 truncate">{background.label}</span>
                        {background.elapsed ? (
                          <>
                            {lineDot}
                            <span className="shrink-0 tabular-nums">{background.elapsed}</span>
                          </>
                        ) : null}
                      </span>
                    ) : detailLine ? (
                      <span className={detailClassName}>
                        {detailDot}
                        <span className="min-w-0 truncate">
                          {stateBelow && stateLabel !== null && topStatus?.icon === "waiting"
                            ? waitDetailAfterWaitingState(detailLine)
                            : detailLine}
                        </span>
                      </span>
                    ) : idleReply ? (
                      <span className={detailClassName}>
                        {idleDot}
                        <span className="min-w-0 truncate">{idleReply}</span>
                      </span>
                    ) : shownBranch && !stateBelow ? (
                      <span className={detailClassName}>
                        {idleDot}
                        <ThreadWorktreeIndicator thread={checkoutThread} />
                        <span className="flex min-w-0 flex-1 text-muted-foreground">
                          <MiddleTruncate
                            value={privateLabel("Branch", shownBranch, shownBranch)}
                            showTitle={false}
                          />
                        </span>
                      </span>
                    ) : showsScratchMachine && !stateBelow ? (
                      <span className={detailClassName}>
                        {idleDot}
                        <EnvironmentMachineIcon
                          aria-hidden
                          kind={props.environmentMachine}
                          className="size-3 shrink-0 text-muted-foreground/40"
                        />
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">
                          {props.scratchMachineLabel}
                        </span>
                      </span>
                    ) : null}
                  </span>
                  {question ? null : processStatusIcons}
                  {question ? null : searchPrNumber}
                  {question ? null : prBadge}
                  {!question && diff ? (
                    <span className="shrink-0 font-mono">
                      <span className="text-diff-addition-foreground">
                        +{formatDiffCount(diff.insertions)}
                      </span>{" "}
                      <span className="text-diff-deletion-foreground">
                        −{formatDiffCount(diff.deletions)}
                      </span>
                    </span>
                  ) : null}
                  {rowMarks}
                  {trailingIcons}
                </div>
              )}
            </div>
            {agentMark}
          </div>
          {props.jumpLabel ? <JumpHintBadge label={props.jumpLabel} /> : null}
        </TooltipTrigger>
        {detailsTooltip}
      </Tooltip>
    </li>
  );
});

function latestRunDiff(
  thread: SidebarThreadSummary,
): { insertions: number; deletions: number } | null {
  // Shells don't carry checkpoint summaries; diff stats render only when the
  // shell projection grows them. Kept as a seam so the row layout is ready.
  void thread;
  return null;
}

async function runWithThreadKeyGuard<T>(
  inFlight: Set<string>,
  threadKey: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } finally {
    inFlight.delete(threadKey);
  }
}

const DiscordCollapsedCategoriesSchema = Schema.Array(Schema.String);

function sidebarSessionKey(thread: EnvironmentThreadShell) {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function isChatLoaded(threads: readonly EnvironmentThreadShell[], threadKey: string): boolean {
  const ref = parseScopedThreadKey(threadKey);
  return (
    ref !== null &&
    threads.some(
      (thread) => thread.id === ref.threadId && thread.environmentId === ref.environmentId,
    )
  );
}

/** Whether the middle of a row can be seen in the scrolled list. */
function isRowInView(row: Element): boolean {
  const list = row.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
  if (!list) return true;
  const { top, bottom } = row.getBoundingClientRect();
  const middle = (top + bottom) / 2;
  return middle > list.top && middle < list.bottom;
}

/** Memoized: the layout around it re-renders on every navigation. */
export default memo(function Sidebar() {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  // Only rows the pointer rests on, not every row it crosses on the way to a click.
  const prefetch = useMemo(
    () => createSidebarPrefetch({ load: loadSidebarPreview, delayMs: 250 }),
    [],
  );
  // Warm the chat's decoded snapshot into the 5-minute resume cache on pointerdown, ahead of
  // the click that opens it, capped to one in-flight load at a time.
  const threadPrefetch = useMemo(
    () =>
      createSidebarPrefetch({
        load: prefetchSidebarThread,
        concurrency: 1,
        cacheSize: 16,
        cacheMs: SIDEBAR_THREAD_PREFETCH_CACHE_MS,
      }),
    [],
  );
  // Effect replay cancels work without disabling this reusable controller.
  useEffect(() => {
    return () => {
      prefetch.cancel();
      threadPrefetch.cancel();
    };
  }, [prefetch, threadPrefetch]);
  const pendingActionsStore = useMemo(() => createSidebarPendingActions(), []);
  const pendingActions = useSyncExternalStore(
    pendingActionsStore.subscribe,
    pendingActionsStore.snapshot,
    pendingActionsStore.snapshot,
  );
  useEffect(() => () => pendingActionsStore.cancel(), [pendingActionsStore]);
  const [uiMode] = useUiMode();
  const discordMode = uiMode === "discord";
  const { environments: machineEnvironments, presentationById } = useEnvironments();
  const [machineSelection, setMachineSelection] = useLocalStorage(
    "t3code:sidebar:machine-filter:v1",
    "all",
    Schema.String,
  );
  const selectedMachineId = machineEnvironments.some(
    (environment) => environment.environmentId === machineSelection,
  )
    ? machineSelection
    : "all";
  const [collapsedDiscordCategories, setCollapsedDiscordCategories] = useLocalStorage<
    readonly string[],
    readonly string[]
  >("t3code:discord:collapsed-categories:v1", ["settled"], DiscordCollapsedCategoriesSchema);
  const projects = useProjects();
  // Keep a dropped row at its destination while its server applies the
  // lifecycle command and any order-key writes. The next pickup waits for
  // this hold so a second drop cannot replace an unconfirmed placement.
  const [optimisticDrop, setOptimisticDrop] = useState<{
    readonly key: string;
    readonly sourceSection: SidebarSection;
    readonly section: "pinned" | "active" | "settled";
    readonly id: symbol;
    readonly commandsComplete: boolean;
    readonly occurredAt: string;
    readonly clearsSnooze: boolean;
    /** Full destination order for pinned and active drops. */
    readonly order: readonly string[] | null;
    /** Destination order keys before the drop, to recognize concurrent writes. */
    readonly keysAtDrop: ReadonlyMap<string, string | null>;
    /** The keys this drop writes (one per planned assignment). The
        override holds until all of them appear in canonical state. */
    readonly assignedKeys: ReadonlyMap<string, string | null>;
  } | null>(null);
  const [sidebarLayout] = useSidebarLayout();
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [quickFilter, setQuickFilter] = useState<SidebarQuickFilter>("all");
  const isSearchingThreads = threadSearchQuery.trim().length > 0;
  const isShowingThreadResults = isSearchingThreads || quickFilter !== "all";
  // Boxes rank by last update, Discord paints activity badges and search prefetches by item count.
  const allThreads = useAttentionThreadShells(
    sidebarLayout === "list" && !discordMode && !isShowingThreadResults && optimisticDrop === null,
  );
  const hiddenWorkflowChats = useHiddenWorkflowChatKeys();
  const threads = useMemo(
    () => groupComparisonThreads(withoutWorkflowRunChats(allThreads, hiddenWorkflowChats)),
    [allThreads, hiddenWorkflowChats],
  );
  const machineForThread = useCallback(
    (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) => thread.environmentId,
    [],
  );
  const router = useRouter();
  const openBeside = useOpenChatBeside();
  const unlinkChat = useUnlinkChat();
  const [linkDialogFor, setLinkDialogFor] = useState<ScopedThreadRef | null>(null);
  const [lookDialogFor, setLookDialogFor] = useState<ScopedThreadRef | null>(null);
  const [linkSettingsFor, setLinkSettingsFor] = useState<{
    readonly threadRef: ScopedThreadRef;
    readonly linkId: CommandId;
  } | null>(null);
  const { isMobile, setOpenMobile, open, openMobile } = useSidebar();
  const sidebarVisible = isMobile ? openMobile : open;
  useEffect(() => {
    const cancel = () => {
      prefetch.cancel();
      threadPrefetch.cancel();
    };
    const visibility = () => {
      if (document.hidden) cancel();
    };
    if (!sidebarVisible) cancel();
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [prefetch, threadPrefetch, sidebarVisible]);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const confirmThreadArchive = useClientSettings((s) => s.confirmThreadArchive);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const formatClockTime = useClockTimeFormatter();
  const workingShelfEnabled = useClientSettings((s) => s.sidebarWorkingShelfEnabled);
  const showsRowComputer = useClientSettings((s) => !s.hiddenChatRowDetails.includes("computer"));
  const showsRowPictures = useClientSettings((s) => !s.hiddenChatRowDetails.includes("picture"));
  // The row look picks the aura style everywhere it is drawn (rows and the chat header).
  const chatRowLook = useClientSettings((s) => s.chatRowLook);
  useEffect(() => {
    document.documentElement.dataset.rowLook = chatRowLook;
  }, [chatRowLook]);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const {
    settleThread,
    unsettleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    confirmAndUnpinThread,
    setThreadAutoSettle,
    reorderPinnedThread,
    reorderActiveThread,
    markThreadUnread,
    archiveThread,
    deleteThread,
  } = useThreadActions();
  const markChatsRead = useMarkChatsRead();
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const { copyToClipboard: copyThreadIdToClipboard } = useCopyToClipboard<{ threadId: ThreadId }>({
    onCopy: ({ threadId }) => {
      toastManager.add({
        type: "success",
        title: "Chat ID copied",
        description: threadId,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not copy chat ID",
          description: error instanceof Error ? error.message : "An error occurred.",
        }),
      );
    },
  });
  const newThreadContext = useHandleNewThread();
  const {
    scratchEnvironmentId,
    newChatScratchEnvironmentId,
    preferredNewChatEnvironmentId,
    startScratchThread,
  } = useScratchProject();
  const environments = useEnvironmentIdentities();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryPending = usePrimaryEnvironmentPending();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const setSelectionAnchor = useThreadSelectionStore((s) => s.setAnchor);
  const toggleThreadSelection = useThreadSelectionStore((s) => s.toggleThread);
  const rangeSelectTo = useThreadSelectionStore((s) => s.rangeSelectTo);
  const acknowledgeWoke = useAcknowledgeThreadWoke();
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = useMemo(
    () => resolveActiveThreadRouteRef(routeTarget, routeDraftThread),
    [routeDraftThread, routeTarget],
  );
  // A compared chat highlights its comparison's row.
  const routeThreadKey = routeThreadRef
    ? scopedThreadKey(comparisonRowRef(threads, routeThreadRef))
    : null;
  // Subagents have no row of their own; keep their lead chat highlighted and visible.
  const sidebarActiveThreadKey = useMemo(() => {
    if (!routeThreadRef) return null;
    const rootRef = resolveSidebarRootThreadRef(routeThreadRef, readThreadShell);
    return scopedThreadKey(comparisonRowRef(threads, rootRef));
  }, [routeThreadRef, threads]);
  const splitChat = useSplitChatStore((state) => state.split);
  const splitSecondaryThreadKey = useMemo(() => {
    if (!splitChat || !routeThreadKey) return null;
    const keys = splitChat.panes.map(scopedThreadKey);
    if (keys[0] === routeThreadKey) return keys[1] ?? null;
    if (keys[1] === routeThreadKey) return keys[0] ?? null;
    return null;
  }, [splitChat, routeThreadKey]);
  const splitSecondaryThreadKeyRef = useCommittedRef(splitSecondaryThreadKey);
  const routeThreadKeyRef = useCommittedRef(routeThreadKey);
  // Opening a chat marks it read. Keep it in the Needs-you tier until you
  // leave it so the row you clicked doesn't drop away under the pointer.
  const [heldOpenChat, setHeldOpenChat] = useState<{
    readonly key: string | null;
    readonly held: boolean;
    /** Kept chats left since the pointer came: their rows still stand there to be opened again. */
    readonly left: readonly string[];
  }>({ key: null, held: false, left: [] });
  // While the mouse is over the list, rows keep the order last shown and any
  // reorder lands once it leaves. Window blur, leaving the document and hiding
  // the page also release, so a missed leave can never freeze the list.
  const [heldSearchOrder, setHeldSearchOrder] = useState<{
    readonly machine: string;
    readonly tab: string;
    readonly keys: readonly string[];
  } | null>(null);
  const [heldActiveOrder, setHeldActiveOrder] = useState<readonly string[] | null>(null);
  // Results opened under Unread or Needs you, where they stood. Being read or answered takes a
  // chat out of the filter; its row stays while the chat is open and until the pointer leaves the
  // list, or the next row would move under the pointer as it opens one after the other.
  const [openedResults, setOpenedResults] = useState<
    ReadonlyArray<{ readonly key: string; readonly index: number }>
  >([]);
  const shownActiveKeysRef = useRef<readonly string[]>([]);
  const orderHoldRef = useRef<OrderHoldController | null>(null);
  // Through React, so that a menu or card opened from a row counts as the list too.
  const lastPointerOverListRef = useRef<Event | null>(null);
  useEffect(() => {
    const controller = createOrderHoldController({
      scrollSettleMs: 450,
      onHold: () => setHeldActiveOrder((current) => current ?? shownActiveKeysRef.current),
      onRelease: () => {
        setHeldActiveOrder(null);
        setHeldSearchOrder(null);
        setOpenedResults((current) => (current.length > 1 ? current.slice(-1) : current));
        setHeldOpenChat((current) =>
          current.left.length === 0 ? current : { ...current, left: [] },
        );
      },
      setTimeoutFn: window.setTimeout.bind(window),
      clearTimeoutFn: window.clearTimeout.bind(window),
    });
    orderHoldRef.current = controller;
    const handleVisibilityChange = () => {
      if (document.hidden) controller.forceRelease();
    };
    // React tells nobody that the pointer left when the row under it goes away at that moment.
    const handlePointerOver = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event !== lastPointerOverListRef.current)
        controller.endPointer();
    };
    window.addEventListener("blur", controller.forceRelease);
    document.addEventListener("pointerover", handlePointerOver);
    document.addEventListener("mouseleave", controller.forceRelease);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("blur", controller.forceRelease);
      document.removeEventListener("pointerover", handlePointerOver);
      document.removeEventListener("mouseleave", controller.forceRelease);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      controller.dispose();
      orderHoldRef.current = null;
    };
  }, []);
  const threadLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map(
          (environment) =>
            [
              environment.environmentId,
              privateLabel("Computer", environment.environmentId, environment.label),
            ] as const,
        ),
      ),
    [environments, privateLabel],
  );
  const environmentMachineById = useEnvironmentMachines();
  const projectGroups = useSidebarProjectGroups();
  const projectGroupsRef = useCommittedRef(projectGroups);
  // Threads on non-primary environments (T3 Connect, hosted) resolve their
  // provider entry from their own environment's config: default instance ids
  // are driver slugs, so a flat map would collide across environments.
  const providerEntriesByEnvironment = useAtomValue(rowProviderEntriesAtom);
  // Rows read the project record for its icon and cwd. Group labels can include
  // a repository owner or a different title, so they travel separately.
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [`${project.environmentId}:${project.id}`, project])),
    [projects],
  );
  // Threads without a project name nothing, in hover cards and screen reader labels too.
  const projectDisplayNameByKey = useMemo(() => {
    const names = new Map<string, { displayName: string; searchTerms: string[] }>();
    for (const group of projectGroups) {
      // The chat header names the individual project. Settings names the group.
      const groupName = privateLabel("Project", group.projectKey, group.displayName);
      for (const project of group.memberProjects) {
        const config = serverConfigs.get(project.environmentId);
        if (isScratchProject(project, config?.scratchWorkspaceRoot)) continue;
        const displayName = privateLabel("Project", project.id, group.displayName);
        names.set(`${project.environmentId}:${project.id}`, {
          displayName,
          searchTerms: privacy ? [displayName, groupName, group.displayName] : [displayName],
        });
      }
    }
    return names;
  }, [projectGroups, serverConfigs, privateLabel, privacy]);
  const projectDisplayNameByKeyRef = useCommittedRef(projectDisplayNameByKey);

  // Rows keep their own clocks. The list only needs the minute until the last
  // completion can move or a failure can age out. Boxes rank by age, and a
  // scheduled run or a snooze shows a time in the list itself.
  const lastListChange = useMemo(() => {
    if (sidebarLayout === "boxes" || discordMode) return Infinity;
    let last = 0;
    for (const thread of threads) {
      if (thread.nextScheduledRunAt != null) return Infinity;
      if (thread.snoozedUntil != null)
        last = Math.max(last, firstValidTimestampMs(thread.snoozedUntil));
      if (thread.runtime?.status === "failed") {
        last = Math.max(
          last,
          firstValidTimestampMs(thread.latestRun?.completedAt, thread.updatedAt) +
            UNOPENED_FAILURE_ATTENTION_MS,
        );
      } else if (thread.latestRun?.completedAt != null) {
        last = Math.max(
          last,
          firstValidTimestampMs(thread.latestRun.completedAt) + CHAT_FINISHED_SETTLE_MS,
        );
      }
    }
    return last;
  }, [threads, sidebarLayout, discordMode]);
  const nowMinute = useNowMinuteValue((now) => Math.min(now, lastListChange));
  const changeRequestSnapshotByKey = useAtomValue(threadChangeRequestSnapshotsAtom);
  const attentionNow = useSnoozeNow(threads, nowMinute);

  // Same-named projects on two machines are only told apart by where they
  // live, so rows on another machine carry its icon once the catalog spans
  // more than one environment; a single-machine catalog stays as it was.
  const showProjectEnvironments = useMemo(
    () => projectGroupsSpanEnvironments(projectGroups),
    [projectGroups],
  );
  // Only chats on another machine name it: on every row, "this Mac" would only crowd the
  // titles.
  const scratchMachineLabelFor = (
    thread: Pick<SidebarThreadSummary, "environmentId" | "projectId">,
  ) => {
    if (!showProjectEnvironments || thread.environmentId === primaryEnvironmentId) return null;
    const project = projectByKey.get(`${thread.environmentId}:${thread.projectId}`);
    if (
      !project ||
      !isScratchProject(project, serverConfigs.get(thread.environmentId)?.scratchWorkspaceRoot)
    ) {
      return null;
    }
    return environmentLabelById.get(thread.environmentId) ?? null;
  };
  // Count-only subscription: the parent needs "are there draft rows" for the
  // empty state, while SidebarDraftBlock owns the per-keystroke content
  // subscription. Selecting a number keeps typing in a draft composer from
  // re-rendering the whole sidebar. Approximates the block's row filter
  // (every non-promoted session with content); it can overcount by one for
  // an open never-left draft, which only softens the empty state.
  const routeDraftIdForRows = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const visibleDraftSessionCount = useComposerDraftStore((store) => {
    let count = 0;
    for (const [draftKey, session] of Object.entries(store.draftThreadsByThreadKey)) {
      if (session.promotedTo != null) {
        continue;
      }
      if (!composerDraftHasUserContent(store.draftsByThreadKey[draftKey])) {
        continue;
      }
      count += 1;
    }
    return count;
  });
  const openProjectSettings = useStableCallback(
    (projectGroup: SidebarProjectSnapshot, projectRef?: ScopedProjectRef) => {
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({
        to: "/projects/$projectKey",
        params: {
          projectKey: getSidebarProjectSettingsKey(
            projectGroup,
            projectGroupingSettings,
            projects,
            projectRef,
          ),
        },
      });
    },
  );
  const beginSidebarAction = useCallback(
    (threadRef: ScopedThreadRef, action: SidebarPendingAction) => {
      if (
        optimisticDrop !== null ||
        !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)
      )
        return null;
      return pendingActionsStore.begin(scopedThreadKey(threadRef), action);
    },
    [pendingActionsStore, optimisticDrop],
  );
  // Chat tabs: the strip above the list shows one tab's chats at a time, like browser tab
  // groups. Which tab is open is this device's choice.
  const {
    enabled: chatListTabsEnabled,
    selected: chatTabSelection,
    select: setChatTabSelection,
  } = useSidebarChatTabSelection();
  const runChatTabsCommand = useAtomCommand(serverEnvironment.chatTabsCommand, {
    reportFailure: false,
  });
  const chatTabStripRef = useRef<HTMLDivElement | null>(null);
  const [discordServerSettings, setDiscordServerSettings] = useState<{
    tab: ChatTabView | null;
    committedName?: string;
    threads?: readonly ScopedThreadRef[];
    suggestedName?: string;
  } | null>(null);
  const [chatTabDropTarget, setChatTabDropTarget] = useState<string | null>(null);
  const [renamingChatTab, setRenamingChatTab] = useState<string | null>(null);
  const [pendingNewChatTab, setPendingNewChatTab] = useState<{
    readonly refs: ReadonlyArray<ScopedThreadRef>;
    readonly suggestedName: string;
  } | null>(null);
  // A suggested name is a chat's title, so it leaves the screen the moment names are hidden.
  const [namesHidden, setNamesHidden] = useState(privacy);
  if (namesHidden !== privacy) {
    setNamesHidden(privacy);
    if (privacy) {
      setPendingNewChatTab(null);
      setRenamingChatTab(null);
      setDiscordServerSettings(null);
    }
  }
  const [keepList] = useState(createSidebarListKeepers<EnvironmentThreadShell>);
  const v2VisibleThreads = useMemo(
    () => keepList.visible(filterSidebarV2VisibleThreads(threads, null)),
    [keepList, threads],
  );
  const chatTabCatalog = useSidebarChatTabCatalog(serverConfigs);
  const threadCapabilitiesSignature = useMemo(
    () => deriveSidebarThreadCapabilitiesSignature(serverConfigs),
    [serverConfigs],
  );
  const threadCapabilitiesByEnv = useMemo(
    () => parseSidebarThreadCapabilities(threadCapabilitiesSignature),
    [threadCapabilitiesSignature],
  );
  const chatTabViews = useMemo(
    () =>
      buildChatTabs(v2VisibleThreads, {
        catalog: chatTabCatalog,
        threadKey: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        status: (thread) => {
          const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          if (chatNeedsYou(thread, threadLastVisitedAtById[key], attentionNow)) return "attention";
          const connection = presentationById.get(thread.environmentId)?.connection;
          const status = resolveSidebarDisplayStatus(
            resolveSidebarThreadStatus(thread),
            connection?.phase,
            connection?.checking,
          );
          // A turn that only waits shows no working mark, as a chat waiting after its turn.
          return status === "working" && turnWait(thread.source) === null ? "working" : null;
        },
      }),
    [v2VisibleThreads, presentationById, chatTabCatalog, threadLastVisitedAtById, attentionNow],
  );
  const [terminalQuery, setTerminalQuery] = useState("");
  // Remote sessions (Claude Code Remote Control) live under /terminal. On those routes the
  // list takes the chats' place, until a chat filter above it brings the chats back.
  const terminalPathname = useLocation({
    select: (location) =>
      /^\/terminal(?:\/|$)/.test(location.pathname) ? location.pathname : null,
  });
  const terminalRouteActive = terminalPathname !== null;
  const [remoteSessionsClosedAt, setRemoteSessionsClosedAt] = useState<string | null>(null);
  // Closed for this visit: coming back to the same page shows its list again.
  if (!terminalRouteActive && remoteSessionsClosedAt !== null) setRemoteSessionsClosedAt(null);
  const terminalRoute = useParams({
    strict: false,
    select: (params) => ({ sessionId: params.sessionId, environmentId: params.environmentId }),
    structuralSharing: true,
  });
  useEffect(() => {
    if (!terminalRouteActive) return;
    // Discord mode keeps Terminal as a server in its rail.
    if (discordMode && chatListTabsEnabled) setChatTabSelection(CLAUDE_RC_TAB);
    if (terminalRoute.environmentId) setMachineSelection(terminalRoute.environmentId);
  }, [
    terminalRouteActive,
    terminalRoute.environmentId,
    discordMode,
    chatListTabsEnabled,
    setChatTabSelection,
    setMachineSelection,
  ]);
  // The picked tab under its new name, which its computers don't have yet: until they do, the
  // tab with the old name is still the picked one, not All.
  const [renamedChatTab, setRenamedChatTab] = useState({ from: "", to: "" });
  const pickedChatTab =
    chatTabSelection === renamedChatTab.to &&
    !chatTabViews.some((tab) => tab.key === renamedChatTab.to)
      ? renamedChatTab.from
      : chatTabSelection;
  const selectedChatTab =
    discordMode && chatTabSelection === CLAUDE_RC_TAB
      ? CLAUDE_RC_TAB
      : resolveSelectedChatTab(pickedChatTab, chatTabViews);
  const showingTerminalSessions = discordMode
    ? selectedChatTab === CLAUDE_RC_TAB
    : terminalPathname !== null && terminalPathname !== remoteSessionsClosedAt;
  const chatTabStripShown =
    chatListTabsEnabled && (chatTabViews.length > 0 || pendingNewChatTab !== null);
  const chatTabViewsRef = useCommittedRef(chatTabViews);
  /** The tabs under the names a menu may show. */
  const chatTabsForMenu = () =>
    chatTabViewsRef.current.map((tab) => ({
      ...tab,
      name: privateLabel("Tab", tab.key, tab.name),
    }));
  const selectedChatTabRef = useCommittedRef(selectedChatTab);
  // Match the spelling on screen. A rename can change only the case and keep the same tab key.
  const unconfirmedTabRef = useRef<{ toastId: string; name: string } | null>(null);
  useEffect(() => {
    const unconfirmed = unconfirmedTabRef.current;
    if (!unconfirmed || !chatTabViews.some((tab) => tab.name === unconfirmed.name)) return;
    unconfirmedTabRef.current = null;
    toastManager.close(unconfirmed.toastId);
  }, [chatTabViews]);
  const sendChatTabsCommand = useStableCallback(
    async (
      environmentIds: Iterable<EnvironmentId>,
      input: ChatTabsCommand | ((environmentId: EnvironmentId) => ChatTabsCommand),
      typedName?: string,
    ) => {
      const name = typedName && cleanChatTabName(typedName);
      const alreadyShown = name && chatTabViewsRef.current.some((tab) => tab.name === name);
      const results = await Promise.all(
        [...new Set(environmentIds)]
          .filter(
            (environmentId) =>
              serverConfigs.get(environmentId)?.environment.capabilities.chatTabs === true,
          )
          .map((environmentId) =>
            runChatTabsCommand({
              environmentId,
              input: typeof input === "function" ? input(environmentId) : input,
            }),
          ),
      );
      const unanswered = results.find(isUnconfirmed);
      const failed = unanswered ?? results.find((result) => result._tag === "Failure");
      if (!failed && results.length > 0) return true;
      if (typedName) {
        // A name already in use, or one on another computer, cannot confirm the change.
        const checkName = unanswered && results.length === 1 && name && !alreadyShown;
        if (checkName && chatTabViewsRef.current.some((tab) => tab.name === name)) return true;
        const error =
          !unanswered && failed?._tag === "Failure" ? squashAtomCommandFailure(failed) : null;
        const toastId = keepTypedName(
          unanswered ? "Check the tabs before trying again" : "Could not update tabs",
          typedName,
          "Tab name hidden.",
          error instanceof Error ? error.message : undefined,
        );
        if (checkName) unconfirmedTabRef.current = { toastId, name };
      } else if (failed) {
        toastCommandFailure(failed, "Could not update tabs", {
          unconfirmed: "Check the tabs before trying again.",
        });
      }
      return false;
    },
  );
  /** Files chats in the tab with this name (made if new), or takes them out of tabs. */
  const moveChatsToTab = useStableCallback(
    async (refs: ReadonlyArray<ScopedThreadRef>, tab: string | null, creating = false) => {
      const byEnvironment = new Map<EnvironmentId, ThreadId[]>();
      for (const ref of refs) {
        byEnvironment.set(ref.environmentId, [
          ...(byEnvironment.get(ref.environmentId) ?? []),
          ref.threadId,
        ]);
      }
      return sendChatTabsCommand(
        byEnvironment.keys(),
        (id) => ({ action: "move", threadIds: byEnvironment.get(id)!, tab }),
        creating && tab ? tab : undefined,
      );
    },
  );
  /** "New tab…": asks for the tab name inline before creating it on the server. */
  const moveChatsToNewTab = useStableCallback(
    (refs: ReadonlyArray<ScopedThreadRef>, firstTitle: string) => {
      const suggestion = privacy ? "" : cleanChatTabName(firstTitle);
      if (discordMode) {
        setDiscordServerSettings({ tab: null, threads: refs, suggestedName: suggestion });
        return;
      }
      const base = suggestion || "New tab";
      const taken = new Set(chatTabViewsRef.current.map((tab) => tab.key));
      let name = base;
      for (let suffix = 2; taken.has(chatTabKey(name)); suffix += 1) {
        name = cleanChatTabName(`${base.slice(0, CHAT_TAB_NAME_MAX_LENGTH - 4)} ${suffix}`);
      }
      setRenamingChatTab(null);
      setPendingNewChatTab({ refs, suggestedName: name });
    },
  );
  const confirmPendingNewChatTab = useStableCallback((name: string) => {
    const pending = pendingNewChatTab;
    setPendingNewChatTab(null);
    if (pending) void moveChatsToTab(pending.refs, name, true);
  });
  const cancelPendingNewChatTab = useStableCallback(() => {
    setPendingNewChatTab(null);
  });
  const pickChatTabMenu = useStableCallback(
    (refs: ReadonlyArray<ScopedThreadRef>, id: ChatTabMenuId, firstTitle: string) => {
      const action = parseChatTabMenuId(id);
      if (action?.kind === "new") moveChatsToNewTab(refs, firstTitle);
      else if (action?.kind === "remove") moveChatsToTab(refs, null);
      else if (action?.kind === "move") {
        const tab = chatTabViewsRef.current.find((candidate) => candidate.key === action.key);
        if (tab) moveChatsToTab(refs, tab.name);
      }
    },
  );
  /** "Move to tab" for these chats, or nothing when no tab is there to move them to. */
  const chatTabMenuFor = (
    chats: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "id" | "source">>,
    count?: number,
  ): ContextMenuItem<ChatTabMenuId> | null => {
    if (
      !chats.some(
        (chat) => serverConfigs.get(chat.environmentId)?.environment.capabilities.chatTabs === true,
      )
    ) {
      return null;
    }
    const keys = new Set(
      chats.map(
        (chat) =>
          chatTabViewsRef.current.find((tab) =>
            tab.threadKeys.has(scopedThreadKey(scopeThreadRef(chat.environmentId, chat.id))),
          )?.key ?? null,
      ),
    );
    return moveToChatTabMenuItem({
      tabs: chatTabsForMenu(),
      discord: discordMode,
      // A new tab is named in the strip, which is not there while tabs are off.
      canCreate: discordMode || chatListTabsEnabled,
      currentKey: keys.size === 1 ? ([...keys][0] ?? null) : null,
      inSomeTab: chats.some((chat) => chat.source.chatTab != null),
      ...(count === undefined ? {} : { count }),
    });
  };
  const chatTabEnvironments = (tab: ChatTabView) => [
    ...new Set([
      ...[...(tab.environmentIds ?? [])].map((id) => EnvironmentId.make(id)),
      ...[...tab.threadKeys].flatMap((key) => {
        const ref = parseScopedThreadKey(key);
        return ref === null ? [] : [ref.environmentId];
      }),
    ]),
  ];
  const renameChatTab = useStableCallback(async (tab: ChatTabView, name: string) => {
    const to = chatTabKey(cleanChatTabName(name));
    const isPicked = selectedChatTabRef.current === tab.key;
    if (isPicked) {
      setRenamedChatTab({ from: tab.key, to });
      setChatTabSelection(to);
    }
    const renamed = await sendChatTabsCommand(
      chatTabEnvironments(tab),
      {
        action: "rename",
        tab: tab.name,
        to: name,
      },
      name,
    );
    // Refused everywhere, and still picked: the tab keeps its old name.
    if (
      isPicked &&
      !renamed &&
      selectedChatTabRef.current === tab.key &&
      !chatTabViewsRef.current.some((view) => view.key === to)
    )
      setChatTabSelection(tab.key);
  });
  const editChatTab = useStableCallback((tab: ChatTabView) => {
    // Privacy may have changed while the native menu was open.
    if (privacy) return;
    if (discordMode) setDiscordServerSettings({ tab });
    else setRenamingChatTab(tab.key);
  });
  const handleChatTabContextMenu = useStableCallback(
    async (tab: ChatTabView, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const views = chatTabViewsRef.current;
      if (
        !chatTabEnvironments(tab).some((id) =>
          readEnvironmentScope(id, AuthOrchestrationOperateScope),
        )
      )
        return;
      const items = chatTabStripMenuItems(chatTabsForMenu(), tab, {
        discord: discordMode,
        privacy,
      });
      const clicked = await settlePromise(() => api.contextMenu.show(items, position));
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (!isChatTabMenuId(clicked.value)) return;
      const action = parseChatTabMenuId(clicked.value);
      const index = views.findIndex((candidate) => candidate.key === tab.key);
      const environments = chatTabEnvironments(tab);
      switch (action?.kind) {
        case "rename":
          if (!privacy) editChatTab(tab);
          return;
        case "move-left": {
          const before = views[index - 1];
          if (before) {
            void sendChatTabsCommand(environments, {
              action: "reorder",
              tab: tab.name,
              before: before.name,
            });
          }
          return;
        }
        case "move-right":
          if (index < views.length - 1) {
            void sendChatTabsCommand(environments, {
              action: "reorder",
              tab: tab.name,
              before: views[index + 2]?.name ?? null,
            });
          }
          return;
        case "merge": {
          const target = views.find((candidate) => candidate.key === action.key);
          if (!target) return;
          void sendChatTabsCommand(environments, {
            action: "rename",
            tab: tab.name,
            to: target.name,
          });
          if (selectedChatTabRef.current === tab.key) setChatTabSelection(target.key);
          return;
        }
        case "delete":
          void sendChatTabsCommand(environments, { action: "delete", tab: tab.name });
          if (selectedChatTabRef.current === tab.key) setChatTabSelection(ALL_CHATS_TAB);
          return;
        default:
          return;
      }
    },
  );
  // Opening a chat from outside the strip's tab (search, a link, a notification) opens its
  // tab, so the chat you are in is always in the list. Choosing a tab never moves you, and
  // neither does a new chat's draft turning into the chat: both keep the same key.
  const routeIsDraftRef = useCommittedRef(routeTarget?.kind === "draft");
  // A chat of a subagent or a workflow and an archived one are in no tab and on no computer's
  // list, so opening one leaves both choices as they are.
  const hasNoRow = useStableCallback((threadKey: string) => {
    if (hiddenWorkflowChats?.has(threadKey)) return true;
    const threadRef = parseScopedThreadKey(threadKey);
    const thread = threadRef === null ? null : readThreadShell(threadRef);
    return thread !== null && (thread.archivedAt !== null || isSidebarSubagentThread(thread));
  });
  // The chat whose tab was looked up. One whose computer has not answered yet waits, or the pick
  // would be gone for good before anyone knows the chat's tab.
  const tabbedChatKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (routeThreadKey === tabbedChatKeyRef.current) return;
    const opened = routeIsDraftRef.current ? null : routeThreadKey;
    if (opened !== null && !(chatListTabsEnabled && isChatLoaded(allThreads, opened))) return;
    tabbedChatKeyRef.current = routeThreadKey;
    if (opened === null) return;
    const selected = selectedChatTabRef.current;
    const views = chatTabViewsRef.current;
    if (chatTabShowsThread(selected, views, opened) || hasNoRow(opened)) return;
    setChatTabSelection(views.find((tab) => tab.threadKeys.has(opened))?.key ?? ALL_CHATS_TAB);
  }, [
    allThreads,
    chatListTabsEnabled,
    chatTabViewsRef,
    hasNoRow,
    routeIsDraftRef,
    routeThreadKey,
    selectedChatTabRef,
    setChatTabSelection,
  ]);
  // The same for the computer filter, also when a draft becomes a chat on another computer.
  // Picking a computer never moves you, and coming back to the same chat is not opening it.
  const openedChatKey = routeTarget?.kind === "draft" ? null : routeThreadKey;
  const lastOpenedChatKeyRef = useRef(openedChatKey);
  const selectedMachineIdRef = useCommittedRef(selectedMachineId);
  const machineForThreadRef = useCommittedRef(machineForThread);
  useEffect(() => {
    if (openedChatKey === null || openedChatKey === lastOpenedChatKeyRef.current) return;
    if (!isChatLoaded(allThreads, openedChatKey)) return;
    lastOpenedChatKeyRef.current = openedChatKey;
    const threadRef = parseScopedThreadKey(openedChatKey);
    const selected = selectedMachineIdRef.current;
    if (threadRef === null || selected === "all" || hasNoRow(openedChatKey)) return;
    const { environmentId, threadId: id } = threadRef;
    if (machineForThreadRef.current({ environmentId, id }) !== selected) setMachineSelection("all");
  }, [
    allThreads,
    hasNoRow,
    machineForThreadRef,
    openedChatKey,
    selectedMachineIdRef,
    setMachineSelection,
  ]);
  // A chat started while a tab is open belongs to that tab, as a new browser tab opens in
  // the window you are in. Filing the draft's reserved id lets the chat arrive in its tab.
  const filedDraftKeysRef = useRef(new Set<string>());
  useEffect(() => {
    if (routeTarget?.kind !== "draft" || routeThreadRef === null) return;
    const tab = chatTabViews.find((candidate) => candidate.key === selectedChatTab);
    if (tab === undefined) return;
    const key = scopedThreadKey(routeThreadRef);
    if (filedDraftKeysRef.current.has(key)) return;
    filedDraftKeysRef.current.add(key);
    moveChatsToTab([routeThreadRef], tab.name);
  }, [chatTabViews, moveChatsToTab, routeTarget?.kind, routeThreadRef, selectedChatTab]);

  // Only the working shelf follows which chats came back to the inbox.
  const inboxThreads = workingShelfEnabled ? threads : null;
  const {
    pinnedThreads,
    draggableThreadKeys,
    activeReorderableThreadKeys,
    rawActiveThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
  } = useMemo(() => {
    const preciseNow = new Date(attentionNow).toISOString();
    // Subagent child threads live in the parent's Agents surface, not the
    // sidebar roster (v2 models them as real threads with lineage), in Discord
    // mode too: nested under their parent they read as Discord threads and clutter it.
    const visible = v2VisibleThreads.filter(
      (thread) =>
        chatTabShowsThread(
          selectedChatTab,
          chatTabViews,
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ) &&
        (selectedMachineId === "all" || machineForThread(thread) === selectedMachineId),
    );
    inboxReturns.observe(inboxThreads);
    const pinned: EnvironmentThreadShell[] = [];
    const active: EnvironmentThreadShell[] = [];
    const working: EnvironmentThreadShell[] = [];
    // Working beta: only inbox threads fold away. Pins stay where the user
    // put them, and snoozed or settled threads keep their shelves.
    const inbox = (thread: EnvironmentThreadShell) =>
      workingShelfEnabled && isSidebarThreadWorking(thread) ? working : active;
    const snoozed: EnvironmentThreadShell[] = [];
    const settled: EnvironmentThreadShell[] = [];
    const draggable = new Set<string>();
    const activeReorderable = new Set<string>();
    for (const thread of visible) {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const capabilities = threadCapabilitiesByEnv.get(thread.environmentId);
      // Threads on servers without the settlement capability (old server,
      // or descriptor not loaded yet) never classify as settled: the user
      // could neither un-settle nor pin them, so auto-settling them would
      // strand rows in a tail with no working affordances.
      const supportsSettlement = capabilities?.threadSettlement === true;
      const supportsSnooze = capabilities?.threadSnooze === true;
      if (capabilities?.threadActiveReorder === true) activeReorderable.add(threadKey);
      // Older servers retain their existing drag actions. Active placement
      // additionally requires its own ordering capability at the drop target.
      if (capabilities?.threadPinning === true && capabilities.threadPinReorder === true) {
        draggable.add(threadKey);
      }
      if (optimisticDrop?.key === threadKey) {
        const projected = applySidebarThreadDrop(
          thread,
          optimisticDrop.section,
          optimisticDrop.occurredAt,
          optimisticDrop.assignedKeys.get(threadKey),
        );
        (optimisticDrop.section === "pinned"
          ? pinned
          : optimisticDrop.section === "settled"
            ? settled
            : inbox(projected)
        ).push(
          optimisticDrop.clearsSnooze
            ? projected
            : { ...projected, snoozedAt: thread.snoozedAt, snoozedUntil: thread.snoozedUntil },
        );
      } else {
        const section = resolveSidebarThreadSection({
          snoozed: supportsSnooze && effectiveSnoozed(thread, { now: preciseNow }),
          settled: belongsInSidebarSettledShelf(thread, supportsSettlement),
          pinned: thread.pinnedAt != null,
        });
        (section === "snoozed"
          ? snoozed
          : section === "settled"
            ? settled
            : section === "pinned"
              ? pinned
              : inbox(thread)
        ).push(thread);
      }
    }
    // One shared rule on every platform (see sortPinnedThreadsByOrderKey):
    // user-arranged keys first, keyless threads in creation order below.
    // Server capability only gates DRAGGING — it must not influence the
    // sort, or mixed-version fleets would render different pinned orders on
    // web and mobile from the same data.
    const sortedPinned = sortPinnedThreadsForSidebar(pinned);
    return {
      pinnedThreads: keepList.pinned(
        optimisticDrop?.section !== "pinned" || optimisticDrop.order === null
          ? sortedPinned
          : orderItemsByPreferredIds({
              items: sortedPinned,
              preferredIds: optimisticDrop.order,
              getId: (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            }),
      ),
      draggableThreadKeys: draggable,
      activeReorderableThreadKeys: activeReorderable,
      rawActiveThreads: keepList.active(active),
      // Newest send first; finishing and waking again do not move a row.
      workingThreads: keepList.working(sortWorkingThreadsBySend(working)),
      // Soonest wake first: "what comes back next" is the shelf's question.
      snoozedThreads: keepList.snoozed(
        snoozed.toSorted(
          (left, right) =>
            firstValidTimestampMs(left.snoozedUntil ?? null) -
            firstValidTimestampMs(right.snoozedUntil ?? null),
        ),
      ),
      settledThreads: keepList.settled(sortSettledThreads(settled)),
      snoozeNow: preciseNow,
    };
  }, [
    chatTabViews,
    selectedMachineId,
    machineForThread,
    optimisticDrop,
    selectedChatTab,
    threadCapabilitiesByEnv,
    attentionNow,
    inboxThreads,
    keepList,
    v2VisibleThreads,
    workingShelfEnabled,
  ]);
  const openChatHeldForRoute = useMemo(() => {
    if (heldOpenChat.key === sidebarActiveThreadKey) return heldOpenChat.held;
    if (sidebarActiveThreadKey === null) return false;
    const open = rawActiveThreads.find(
      (thread) => sidebarSessionKey(thread) === sidebarActiveThreadKey,
    );
    return (
      open !== undefined &&
      (heldOpenChat.left.includes(sidebarActiveThreadKey) ||
        sidebarSessionNeedsYou(open, nowMinute, threadLastVisitedAtById[sidebarActiveThreadKey]))
    );
  }, [heldOpenChat, nowMinute, rawActiveThreads, sidebarActiveThreadKey, threadLastVisitedAtById]);
  // Moving between ordinary chats or entering the list doesn't change any chat's rank.
  const heldKey = openChatHeldForRoute ? sidebarActiveThreadKey : null;
  const sortedActive = useMemo(
    () =>
      sortSidebarSessions(rawActiveThreads, {
        holdsNeedsYou: (thread) => heldKey !== null && sidebarSessionKey(thread) === heldKey,
        nowMs: nowMinute,
        localLastVisitedAt: (thread) => threadLastVisitedAtById[sidebarSessionKey(thread)],
      }),
    [heldKey, nowMinute, rawActiveThreads, threadLastVisitedAtById],
  );
  const { activeThreads, nextHeldOrder } = useMemo(() => {
    const shownActive =
      optimisticDrop?.section === "active" && optimisticDrop.order !== null
        ? orderItemsByPreferredIds({
            items: sortedActive,
            preferredIds: optimisticDrop.order,
            getId: sidebarSessionKey,
          })
        : heldActiveOrder !== null
          ? holdSidebarOrder(sortedActive, heldActiveOrder, sidebarSessionKey)
          : sortedActive;
    return {
      activeThreads: shownActive,
      // A chat that joins under the pointer, or a tab picked there, is held from then on too.
      nextHeldOrder:
        heldActiveOrder && joinHeldOrder(heldActiveOrder, shownActive.map(sidebarSessionKey)),
    };
  }, [heldActiveOrder, optimisticDrop, sortedActive]);
  if (nextHeldOrder !== heldActiveOrder) setHeldActiveOrder(nextHeldOrder);
  if (heldOpenChat.key !== sidebarActiveThreadKey) {
    const { key, held, left } = heldOpenChat;
    setHeldOpenChat({
      key: sidebarActiveThreadKey,
      held: openChatHeldForRoute,
      left:
        heldActiveOrder !== null && held && key !== null && !left.includes(key)
          ? [...left, key]
          : left,
    });
  }
  useEffect(() => {
    shownActiveKeysRef.current = activeThreads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
  }, [activeThreads]);

  const threadSearchInputRef = useRef<HTMLInputElement>(null);
  const [searchVisibleCount, setSearchVisibleCount] = useState(SESSION_LIST_INITIAL_COUNT);
  const [settledResultKey, setSettledResultKey] = useState<string | null>(null);
  // The highlighted result, where it stood, and whether the list scrolls to it. Only the keyboard
  // and a new search scroll: a result under the pointer, or one that others push along, stays put.
  const [activeSearchResult, setActiveSearchResult] = useState<{
    readonly key: string | null;
    readonly index: number;
    readonly reveal: boolean;
  }>({ key: null, index: 0, reveal: false });
  const setActiveSearchResultKey = useCallback((key: string | null, index = 0) => {
    if (key === null) {
      setHeldSearchOrder(null);
      setOpenedResults([]);
      setSettledResultKey(null);
    }
    setActiveSearchResult({ key, index, reveal: true });
  }, []);
  // Another window can change the filter without moving this window's pointer.
  const heldSearchKeys =
    heldSearchOrder &&
    heldSearchOrder.machine === selectedMachineId &&
    heldSearchOrder.tab === selectedChatTab
      ? heldSearchOrder.keys
      : null;
  const pointAtSearchResult = useCallback(
    (key: string | null, index: number) =>
      setActiveSearchResult((current) =>
        current.key === key ? current : { key, index, reveal: false },
      ),
    [],
  );
  const archivedSearchThreads = useMemo(
    () =>
      keepList.archived(
        filterSidebarSearchArchives(threads, selectedChatTab, selectedMachineId, machineForThread),
      ),
    [keepList, threads, selectedChatTab, selectedMachineId, machineForThread],
  );
  const activeThreadsForSearch = isShowingThreadResults ? activeThreads : rawActiveThreads;
  // The section each result's chat has on the All list, so a filter or search draws its row.
  const resultSectionByKey = useMemo(() => {
    const sections = new Map<string, SidebarSection>();
    const add = (list: readonly EnvironmentThreadShell[], section: SidebarSection) => {
      for (const thread of list)
        sections.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), section);
    };
    add(pinnedThreads, "pinned");
    add(activeThreadsForSearch, "active");
    add(workingThreads, "working");
    add(snoozedThreads, "snoozed");
    add(settledThreads, "settled");
    return sections;
  }, [pinnedThreads, activeThreadsForSearch, workingThreads, snoozedThreads, settledThreads]);
  const searchableThreads = useMemo(() => {
    return [
      ...pinnedThreads,
      ...activeThreadsForSearch,
      ...workingThreads,
      ...snoozedThreads,
      ...settledThreads,
      ...archivedSearchThreads,
    ];
  }, [
    activeThreadsForSearch,
    archivedSearchThreads,
    pinnedThreads,
    settledThreads,
    snoozedThreads,
    workingThreads,
  ]);
  const search = useMemo(
    () => sidebarSearchComputers(machineEnvironments, selectedMachineId),
    [machineEnvironments, selectedMachineId],
  );
  // useThreadSearch owns the debounce and the two-character floor.
  const threadSearch = useThreadSearch(search.connectedIds, threadSearchQuery);
  const threadSearchMatchByKey = useMemo(
    () =>
      new Map(threadSearch.matches.map((match) => [threadSearchMatchKey(match), match] as const)),
    [threadSearch.matches],
  );
  const quickFilterResult = useMemo(
    () =>
      filterSidebarThreads(
        searchableThreads,
        quickFilter,
        threadLastVisitedAtById,
        discordMode,
        // An old failure stops needing you as time passes, so this counts again every minute.
        attentionNow,
      ),
    [searchableThreads, quickFilter, threadLastVisitedAtById, discordMode, attentionNow],
  );
  // The bell must not say that nothing needs you when only the chosen tab or computer has nothing.
  const listLeavesChatsOut = selectedChatTab !== ALL_CHATS_TAB || selectedMachineId !== "all";
  const needsYouElsewhere = useMemo(() => {
    if (!listLeavesChatsOut) return 0;
    const all = filterSidebarThreads(
      v2VisibleThreads,
      "all",
      threadLastVisitedAtById,
      discordMode,
      attentionNow,
    ).needsYouCount;
    return Math.max(0, all - quickFilterResult.needsYouCount);
  }, [
    listLeavesChatsOut,
    v2VisibleThreads,
    threadLastVisitedAtById,
    discordMode,
    attentionNow,
    quickFilterResult.needsYouCount,
  ]);
  const matchingThreads = useMemo(() => {
    if (!isSearchingThreads)
      return quickFilter === "all" ? EMPTY_THREADS : quickFilterResult.threads;
    // Subagent chats are opened from their lead's card; a search is for the chats you work in.
    const searchable = quickFilterResult.threads.filter(
      (thread) => !isSidebarSubagentThread(thread),
    );
    const known =
      quickFilter === "all"
        ? null
        : new Set(
            searchable.map((thread) =>
              threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
            ),
          );
    const matches = threadSearch.matches.filter(
      (match) =>
        (selectedMachineId === "all" ||
          machineForThread({ environmentId: match.environmentId, id: match.threadId }) ===
            selectedMachineId) &&
        chatTabShowsThread(
          selectedChatTab,
          chatTabViews,
          scopedThreadKey(scopeThreadRef(match.environmentId, match.threadId)),
        ) &&
        (known === null || known.has(threadSearchMatchKey(match))),
    );
    return rankSidebarSearchResults({
      query: threadSearchQuery,
      privacy,
      matches,
      known: searchable,
      heldKeys: heldSearchKeys,
      projectOf: (thread) => projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
      projectNamesOf: (thread) =>
        projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`)?.searchTerms,
    });
  }, [
    isSearchingThreads,
    quickFilter,
    privacy,
    projectByKey,
    projectDisplayNameByKey,
    quickFilterResult.threads,
    heldSearchKeys,
    threadSearchQuery,
    threadSearch.matches,
    selectedMachineId,
    machineForThread,
    selectedChatTab,
    chatTabViews,
  ]);
  const threadSearchResults = useMemo(() => {
    if (quickFilter === "all" || openedResults.length === 0) return matchingThreads;
    const shown = new Set<unknown>(matchingThreads);
    const kept = openedResults.flatMap(({ key, index }) => {
      if (key !== sidebarActiveThreadKey && heldActiveOrder === null) return [];
      const section = resultSectionByKey.get(key);
      if (!section || section === "settled" || section === "snoozed") return [];
      const thread = searchableThreads.find(
        (candidate) =>
          scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id)) === key,
      );
      return thread && !shown.has(thread) ? [{ thread, index }] : [];
    });
    if (kept.length === 0) return matchingThreads;
    const results = [...matchingThreads];
    for (const { thread, index } of kept.sort((left, right) => left.index - right.index))
      results.splice(index, 0, thread);
    return results;
  }, [
    heldActiveOrder,
    matchingThreads,
    openedResults,
    quickFilter,
    resultSectionByKey,
    searchableThreads,
    sidebarActiveThreadKey,
  ]);
  const threadSearchResultKeys = useMemo(
    () =>
      threadSearchResults.map((thread) =>
        scopedThreadKey(
          scopeThreadRef(thread.environmentId, "id" in thread ? thread.id : thread.threadId),
        ),
      ),
    [threadSearchResults],
  );
  const filteredKeysRef = useCommittedRef(isShowingThreadResults ? threadSearchResultKeys : null);
  const rememberOpenedResult = useStableCallback((key: string) => {
    if (!isShowingThreadResults) return;
    const index = threadSearchResultKeys.indexOf(key);
    if (index === -1) return;
    setActiveSearchResultKey(key, index);
    setOpenedResults((current) => [
      ...(heldActiveOrder === null ? [] : current.filter((opened) => opened.key !== key)),
      { key, index },
    ]);
  });
  // A text search still lists settled history. Keep those rows available below the notice.
  const finishedFilter =
    settledResultKey !== null &&
    resultSectionByKey.get(settledResultKey) === "settled" &&
    threadSearchResultKeys.every((key) => {
      const section = resultSectionByKey.get(key);
      return section === "settled" || section === "snoozed" || section === undefined;
    });
  const shownSearchResultIndex = threadSearchResultKeys.indexOf(activeSearchResult.key ?? "");
  // A highlighted result that leaves hands over to the one that took its place, not to the first.
  const activeSearchResultIndex =
    shownSearchResultIndex !== -1
      ? shownSearchResultIndex
      : Math.max(0, Math.min(activeSearchResult.index, threadSearchResultKeys.length - 1));
  if (
    activeSearchResult.key !== null &&
    shownSearchResultIndex === -1 &&
    threadSearchResultKeys.length > 0
  )
    pointAtSearchResult(threadSearchResultKeys[activeSearchResultIndex]!, activeSearchResultIndex);
  // A quick filter's results keep the list's sections when it shows a pinned chat.
  const filterShowsSectionHeads =
    quickFilter !== "all" &&
    !isSearchingThreads &&
    threadSearchResults.some((thread) => "id" in thread && thread.pinnedAt != null);
  const visibleThreadSearchResults = useMemo(
    () => threadSearchResults.slice(0, Math.max(searchVisibleCount, activeSearchResultIndex + 1)),
    [threadSearchResults, searchVisibleCount, activeSearchResultIndex],
  );
  useEffect(() => {
    if (!isShowingThreadResults || !sidebarVisible) return;
    const target = visibleThreadSearchResults[activeSearchResultIndex];
    if (!target || !("id" in target)) return;
    return prefetch.request(
      scopedThreadKey(scopeThreadRef(target.environmentId, target.id)),
      sidebarPrefetchRevision(target),
    );
  }, [
    activeSearchResultIndex,
    isShowingThreadResults,
    prefetch,
    sidebarVisible,
    visibleThreadSearchResults,
  ]);
  const highlightSearchResult = useStableCallback((index: number) => {
    const key = threadSearchResultKeys[index] ?? null;
    if (isSearchingThreads && key !== null && heldSearchKeys?.[index] !== key)
      setHeldSearchOrder({
        machine: selectedMachineId,
        tab: selectedChatTab,
        keys: threadSearchResultKeys.slice(0, visibleThreadSearchResults.length),
      });
    pointAtSearchResult(key, index);
  });
  const revealSearchResult = useCallback(
    (index: number) =>
      document
        .getElementById(`sidebar-thread-search-result-${index}`)
        ?.scrollIntoView({ block: "nearest" }),
    [],
  );
  // One the keyboard chose stays in view when others push it along.
  const followedSearchIndex = activeSearchResult.key === null ? 0 : activeSearchResultIndex;
  useEffect(() => {
    if (isShowingThreadResults && activeSearchResult.reveal)
      revealSearchResult(followedSearchIndex);
  }, [activeSearchResult, followedSearchIndex, isShowingThreadResults, revealSearchResult]);

  // The session list renders in pages: history shouldn't cost a row for
  // every thread ever started. Threads at work or asking, and the open one,
  // are always kept, so none of them can hide under "Show more" (an old
  // approval sorts below every newer unread reply).
  const [sessionVisibleCount, setSessionVisibleCount] = useState(SESSION_LIST_INITIAL_COUNT);
  const visibleActiveThreads = useMemo(() => {
    if (activeThreads.length <= sessionVisibleCount) return activeThreads;
    const kept = activeThreads.slice(sessionVisibleCount).filter((thread) => {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      return (
        isSidebarSessionBusy(thread) ||
        hasPausedSubagents(thread.source.pendingBackgroundTasks) ||
        key === sidebarActiveThreadKey ||
        hasUnseenSnoozeWake(thread, threadLastVisitedAtById[key], snoozeNow)
      );
    });
    return [...activeThreads.slice(0, sessionVisibleCount), ...kept];
  }, [
    activeThreads,
    sessionVisibleCount,
    sidebarActiveThreadKey,
    snoozeNow,
    threadLastVisitedAtById,
  ]);
  const hiddenSessionCount = activeThreads.length - visibleActiveThreads.length;
  const showMoreSessions = useCallback(
    () => setSessionVisibleCount((count) => count + SESSION_LIST_PAGE_COUNT),
    [],
  );

  // Settled threads fold into a collapsed shelf at the bottom, as on iPhone,
  // and page once expanded. The open thread must never hide under the
  // collapsed shelf or "Show more": its row keeps the highlight and the
  // un-settle affordance.
  const [settledVisibleCount, setSettledVisibleCount] = useState(SETTLED_TAIL_INITIAL_COUNT);
  const visibleSettledThreads = useMemo(() => {
    if (settledThreads.length <= settledVisibleCount) return settledThreads;
    const visible = settledThreads.slice(0, settledVisibleCount);
    if (sidebarActiveThreadKey !== null) {
      const routeThread = settledThreads
        .slice(settledVisibleCount)
        .find(
          (thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
            sidebarActiveThreadKey,
        );
      if (routeThread !== undefined) visible.push(routeThread);
    }
    return visible;
  }, [settledThreads, settledVisibleCount, sidebarActiveThreadKey]);
  const hiddenSettledCount = settledThreads.length - visibleSettledThreads.length;
  const showMoreSettled = useCallback(
    () => setSettledVisibleCount((count) => count + SETTLED_TAIL_PAGE_COUNT),
    [],
  );
  const threadListRef = useRef<HTMLUListElement | null>(null);
  const [settledShelfExpanded, toggleSettledShelf] = useSidebarShelf(
    SETTLED_SHELF_EXPANDED_KEY,
    visibleSettledThreads[0],
    threadListRef,
  );
  const renderedSettledThreads = useMemo(() => {
    if (settledShelfExpanded) return visibleSettledThreads;
    if (sidebarActiveThreadKey === null) return EMPTY_THREADS;
    const routeThread = visibleSettledThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === sidebarActiveThreadKey,
    );
    return routeThread === undefined ? EMPTY_THREADS : [routeThread];
  }, [settledShelfExpanded, sidebarActiveThreadKey, visibleSettledThreads]);

  // The snoozed shelf is collapsed by default: out of the way, never gone.
  // Collapsed threads don't render (and so don't participate in jump
  // shortcuts or multi-select), matching the settled tail's paging model.
  const [snoozedShelfExpanded, toggleSnoozedShelf] = useSidebarShelf(
    SNOOZED_SHELF_EXPANDED_KEY,
    snoozedThreads[0],
    threadListRef,
  );
  const visibleSnoozedThreads = useMemo(() => {
    if (snoozedShelfExpanded) return snoozedThreads;
    // The open thread must never vanish behind the collapsed shelf: a
    // snoozed thread reached by route (deep link, open before snoozing
    // elsewhere) keeps its row — with highlight and wake affordance — same
    // exception the settled tail's "Show more" makes.
    if (sidebarActiveThreadKey === null) return EMPTY_THREADS;
    const routeThread = snoozedThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === sidebarActiveThreadKey,
    );
    return routeThread === undefined ? EMPTY_THREADS : [routeThread];
  }, [sidebarActiveThreadKey, snoozedShelfExpanded, snoozedThreads]);

  // The Working shelf (beta) collapses the same way, with the same route
  // exception: sending a message folds the open thread into the shelf, and
  // its row must stay visible there.
  const [workingShelfExpanded, toggleWorkingShelf] = useSidebarShelf(
    WORKING_SHELF_EXPANDED_KEY,
    workingThreads[0],
    threadListRef,
  );
  const visibleWorkingThreads = useMemo(() => {
    if (workingShelfExpanded) return workingThreads;
    if (sidebarActiveThreadKey === null) return EMPTY_THREADS;
    const routeThread = workingThreads.find(
      (thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === sidebarActiveThreadKey,
    );
    return routeThread === undefined ? EMPTY_THREADS : [routeThread];
  }, [sidebarActiveThreadKey, workingShelfExpanded, workingThreads]);

  // Every listed chat's painting: list rows show it at their start, and with boxes on
  // each chat is a small painted square, grouped into what needs you, what is working
  // and the rest, each ranked by the needs-you model.
  // Pick faces against the full chat set (`v2VisibleThreads`) so switching tabs,
  // machines, shelves, or "Show more" paging never changes a chat's picture.
  const threadFaces = useMemo(() => sessionBoxFacesFor(v2VisibleThreads), [v2VisibleThreads]);
  const boxPresentations = useMemo(() => {
    const listed = [
      ...pinnedThreads,
      ...visibleActiveThreads,
      ...workingThreads,
      ...visibleSnoozedThreads,
      ...renderedSettledThreads,
    ];
    // Rows are memoized: an unchanged chat gets the same box object back, so boxes
    // don't re-render on every shell update while agents stream.
    const siblingShare = sessionBoxSiblingShare(listed.map((thread) => thread.title));
    const byKey = new Map<string, SessionBoxPresentation>();
    // Filter and search results draw the same picture, including chats the list leaves out
    // (archived, or past its last page); they don't change the listed chats' pictures.
    const results = visibleThreadSearchResults.filter(
      (thread): thread is EnvironmentThreadShell => "id" in thread,
    );
    for (const thread of [...listed, ...results]) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (byKey.has(key)) continue;
      const known = presentSessionBoxCached(thread, {
        now: attentionNow,
        siblingShare,
        face: threadFaces.get(thread.id),
        compact: true,
        unseen: chatIsUnread(thread, threadLastVisitedAtById[key], attentionNow, discordMode),
        formatClockTime,
      });
      // The box row applies the connection label itself. Keep its section and
      // position from the last update while the computer is away.
      byKey.set(
        key,
        sidebarLayout === "boxes"
          ? known
          : sessionBoxConnectionPresentation(
              known,
              presentationById.get(thread.environmentId)?.connection.phase,
            ),
      );
    }
    return byKey;
  }, [
    attentionNow,
    discordMode,
    formatClockTime,
    pinnedThreads,
    visibleActiveThreads,
    workingThreads,
    visibleSnoozedThreads,
    renderedSettledThreads,
    visibleThreadSearchResults,
    threadFaces,
    threadLastVisitedAtById,
    sidebarLayout,
    presentationById,
  ]);
  // While the list's order is held, a box also stays in the group it was shown in.
  const [heldBoxGroups, setHeldBoxGroups] = useState<ReadonlyMap<string, SessionBoxGroup> | null>(
    null,
  );
  const sessionBoxes = useMemo(() => {
    if (sidebarLayout !== "boxes") return null;
    const byKey = boxPresentations;
    const groups: Record<
      SessionBoxGroup,
      Array<{
        key: string;
        thread: EnvironmentThreadShell;
        box: SessionBoxPresentation;
        updatedAt: string;
      }>
    > = { needsYou: [], working: [], recent: [] };
    for (const thread of [...visibleActiveThreads, ...workingThreads]) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const box = byKey.get(key)!;
      const group =
        heldBoxGroups?.get(key) ??
        sessionBoxGroup(box, chatNeedsYou(thread, threadLastVisitedAtById[key], attentionNow));
      groups[group].push({ key, thread, box, updatedAt: thread.updatedAt });
    }
    const shown = new Map<string, SessionBoxGroup>();
    for (const group of ["needsYou", "working", "recent"] as const) {
      groups[group].sort(compareSessionBoxes);
      if (heldBoxGroups)
        groups[group] = holdSidebarOrder(
          groups[group],
          [...heldBoxGroups.keys()],
          ({ key }) => key,
        );
      for (const { key } of groups[group]) shown.set(key, group);
    }
    return { byKey, groups, shown };
  }, [
    sidebarLayout,
    boxPresentations,
    heldBoxGroups,
    visibleActiveThreads,
    workingThreads,
    threadLastVisitedAtById,
    attentionNow,
  ]);
  const shownBoxGroups = heldActiveOrder === null ? null : (sessionBoxes?.shown ?? null);
  if (
    shownBoxGroups === null
      ? heldBoxGroups !== null
      : [...shownBoxGroups.keys()].some((key) => !heldBoxGroups?.has(key))
  )
    setHeldBoxGroups(shownBoxGroups);

  const { groups: discordGroups, sections: discordSections } = useMemo(() => {
    const sections = new Map<string, SidebarSection>();
    const entries: EnvironmentThreadShell[] = [];
    const append = (threads: readonly EnvironmentThreadShell[], section: SidebarSection) => {
      for (const thread of threads) {
        entries.push(thread);
        sections.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), section);
      }
    };
    append(pinnedThreads, "pinned");
    append(visibleActiveThreads, "active");
    append(workingThreads, "working");
    append(snoozedThreads, "snoozed");
    append(visibleSettledThreads, "settled");
    return {
      sections,
      groups: groupDiscordChannels(
        entries,
        machineEnvironments.map((machine) => machine.environmentId),
        machineForThread,
      ),
    };
  }, [
    pinnedThreads,
    visibleActiveThreads,
    workingThreads,
    snoozedThreads,
    visibleSettledThreads,
    machineEnvironments,
    machineForThread,
  ]);
  // A collapsed group keeps the row of the open chat, as the list's shelves do.
  const discordRows = useMemo(
    () =>
      new Map(
        [...discordGroups].map(([machine, entries]) => [
          machine,
          collapsedDiscordCategories.includes(`${selectedChatTab}:${machine}`)
            ? entries.filter(
                (thread) =>
                  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
                  sidebarActiveThreadKey,
              )
            : entries,
        ]),
      ),
    [discordGroups, collapsedDiscordCategories, sidebarActiveThreadKey, selectedChatTab],
  );
  const discordOrderedThreads = useMemo(() => [...discordRows.values()].flat(), [discordRows]);
  const machineThreads = useMemo(
    () =>
      threads.filter(
        (thread) =>
          thread.archivedAt === null &&
          chatTabShowsThread(
            selectedChatTab,
            chatTabViews,
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
      ),
    [threads, selectedChatTab, chatTabViews],
  );
  // Chats, as "Needs you" beside this menu counts them; a subagent's request is its lead's.
  const machineCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const thread of filterSidebarV2VisibleThreads(machineThreads, null)) {
      const visitedAt =
        threadLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))];
      if (!chatNeedsYou(thread, visitedAt, attentionNow)) continue;
      const machine = machineForThread(thread);
      counts.set(machine, (counts.get(machine) ?? 0) + 1);
    }
    return counts;
  }, [machineThreads, machineForThread, attentionNow, threadLastVisitedAtById]);
  const threadMachineIds = useMemo(
    () =>
      keepList.machineIds([
        ...new Set(filterSidebarV2VisibleThreads(machineThreads, null).map(machineForThread)),
      ]),
    [keepList, machineThreads, machineForThread],
  );
  const machines = useMemo(
    () =>
      keepList.machines(
        machineEnvironments.map((environment) => ({
          id: environment.environmentId,
          label: privateLabel("Computer", environment.environmentId, environment.label),
          kind: environmentMachineById.get(environment.environmentId) ?? ("server" as const),
          connected: environment.connection.phase === "connected",
          connecting:
            environment.connection.phase === "connecting" ||
            environment.connection.phase === "reconnecting",
          needsYou: machineCounts.get(environment.environmentId) ?? 0,
          unread: machineThreads.some(
            (thread) =>
              machineForThread(thread) === environment.environmentId &&
              threadIsUnread(thread, threadLastVisitedAtById, attentionNow),
          ),
        })),
      ),
    [
      keepList,
      machineEnvironments,
      privateLabel,
      environmentMachineById,
      machineCounts,
      machineThreads,
      machineForThread,
      threadLastVisitedAtById,
      attentionNow,
    ],
  );
  const discordServerViews = useMemo(
    () =>
      discordMode
        ? discordServers(chatTabViews, threads, threadLastVisitedAtById, attentionNow)
        : [],
    [discordMode, chatTabViews, threads, threadLastVisitedAtById, attentionNow],
  );
  const selectedDiscordServer = chatTabViews.find((tab) => tab.key === selectedChatTab);
  const selectedMachine = machines.find((machine) => machine.id === selectedMachineId);
  const terminalEnvironmentId = terminalListEnvironmentId(
    selectedMachineId,
    primaryEnvironmentId,
    machineEnvironments.map((environment) => environment.environmentId),
    primaryPending,
  );
  const terminalMachine = machines.find((machine) => machine.id === terminalEnvironmentId);
  const terminalConfig =
    terminalEnvironmentId === null ? undefined : serverConfigs.get(terminalEnvironmentId);
  // The picked computer stays in the menu when it has no chat here (another tab, its last chat
  // archived), or the list would be empty with no way back.
  const machineFilterIds = new Set<string>([
    ...(showingTerminalSessions ? machines.map((machine) => machine.id) : threadMachineIds),
    ...(selectedMachineId === "all" ? [] : [selectedMachineId]),
  ]);
  const showMachineFilter = machineFilterVisible(
    [...machineFilterIds].map((environmentId) => ({ environmentId })),
  );

  const orderedThreads = useMemo(
    () =>
      discordMode
        ? discordOrderedThreads
        : sessionBoxes !== null
          ? [
              ...pinnedThreads,
              ...sessionBoxes.groups.needsYou.map((entry) => entry.thread),
              ...sessionBoxes.groups.working.map((entry) => entry.thread),
              ...sessionBoxes.groups.recent.map((entry) => entry.thread),
              ...visibleSnoozedThreads,
              ...renderedSettledThreads,
            ]
          : [
              ...pinnedThreads,
              ...visibleActiveThreads,
              ...visibleWorkingThreads,
              ...visibleSnoozedThreads,
              ...renderedSettledThreads,
            ],
    [
      discordMode,
      discordOrderedThreads,
      sessionBoxes,
      pinnedThreads,
      visibleActiveThreads,
      visibleWorkingThreads,
      visibleSnoozedThreads,
      renderedSettledThreads,
    ],
  );
  const attentionOrderedThreads = useMemo(() => {
    if (discordMode) return [...discordGroups.values()].flat();
    const listed = new Set(orderedThreads);
    return [
      ...orderedThreads,
      ...activeThreads.filter((thread) => !listed.has(thread)),
      ...workingThreads.filter((thread) => !listed.has(thread)),
      ...snoozedThreads.filter((thread) => !listed.has(thread)),
      ...settledThreads.filter((thread) => !listed.has(thread)),
    ];
  }, [
    discordMode,
    discordGroups,
    orderedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads,
    settledThreads,
  ]);
  const orderedThreadKeys = useMemo(
    () =>
      keepList.orderedKeys(
        orderedThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [keepList, orderedThreads],
  );
  // Rows call back into the click handler without carrying the ordered list as
  // a prop — a fresh array identity per shell update would defeat every row's
  // memoization. The ref keeps shift-range-select working against the list as
  // rendered at click time.
  const orderedThreadKeysRef = useCommittedRef(orderedThreadKeys);
  const threadByKey = useMemo(
    () =>
      new Map(
        orderedThreads.map(
          (thread) =>
            [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
        ),
      ),
    [orderedThreads],
  );
  // Handlers read these through refs: depending on per-update Map/Set
  // identities would give every row a fresh callback prop on each shell
  // event and defeat row memoization during streaming.
  const threadByKeyRef = useCommittedRef(threadByKey);
  // A filter or a search also draws chats the list keeps folded away: a closed shelf, past its
  // last page, the archive. A row's own actions look its chat up here.
  const findRowThread = useStableCallback(
    (threadKey: string) =>
      threadByKey.get(threadKey) ??
      searchableThreads.find(
        (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === threadKey,
      ),
  );
  // handleNewThread is inherently unstable (depends on the projects list);
  // a ref keeps it out of attemptSettle's dependency array.
  const handleNewThreadRef = useCommittedRef(newThreadContext.handleNewThread);
  const settledThreadKeys = useMemo(
    () =>
      new Set(
        settledThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [settledThreads],
  );
  const settledThreadKeysRef = useCommittedRef(settledThreadKeys);
  const snoozedThreadKeys = useMemo(
    () =>
      new Set(
        snoozedThreads.map((thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        ),
      ),
    [snoozedThreads],
  );
  const snoozedThreadKeysRef = useCommittedRef(snoozedThreadKeys);

  const jumpLabelByKey = useMemo(() => {
    const mapping = new Map<string, string>();
    for (const [index, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(threadKey, label);
    }
    return mapping;
  }, [keybindings, orderedThreadKeys]);
  const { showThreadJumpHints: showJumpHints, updateThreadJumpHintsVisibility } =
    useThreadJumpHintVisibility();
  // Rows keep their places while their numbers show, so the one you read is the one you open.
  useEffect(() => orderHoldRef.current?.setScrollGate(showJumpHints), [showJumpHints]);

  // Settled threads are live shells, so opening one is plain navigation:
  // history stays readable without un-settling, and sending a message or
  // starting a session un-settles server-side.
  const navigateToThread = useCallback(
    (threadRef: ScopedThreadRef, afterSettle = false) => {
      rememberOpenedResult(scopedThreadKey(threadRef));
      if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) {
        clearSelection();
      }
      setSelectionAnchor(scopedThreadKey(threadRef));
      if (isMobile) {
        setOpenMobile(false);
      }
      return router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
        ...(afterSettle ? { state: { afterSettle } } : {}),
      });
    },
    [clearSelection, isMobile, rememberOpenedResult, router, setOpenMobile, setSelectionAnchor],
  );

  const queuePendingFileDrop = useSidebarPendingFileDropStore((s) => s.queuePendingFileDrop);
  const clearPendingFileDrop = useSidebarPendingFileDropStore((s) => s.clearPendingFileDrop);
  const handleThreadFileDrop = useCallback(
    async (threadRef: ScopedThreadRef, files: File[]) => {
      const dropId = queuePendingFileDrop({ threadRef, files });
      const landedBefore =
        router.buildLocation({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(threadRef),
        }).pathname === router.state.location.pathname;
      if (landedBefore) return;

      try {
        await navigateToThread(threadRef);
        const landed =
          router.buildLocation({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
          }).pathname === router.state.location.pathname;
        if (!landed) clearPendingFileDrop(dropId);
      } catch {
        clearPendingFileDrop(dropId);
      }
    },
    [clearPendingFileDrop, navigateToThread, queuePendingFileDrop, router],
  );

  const navigateToDraft = useCallback(
    (draftId: DraftId) => {
      // Unconditional: also drops a stale selection anchor left by
      // plain-click navigation, so a later shift-click starts fresh
      // instead of ranging from a row that is no longer the context.
      // (clearSelection no-ops when there is nothing to clear.)
      clearSelection();
      if (isMobile) {
        setOpenMobile(false);
      }
      void router.navigate({ to: "/draft/$draftId", params: { draftId } });
    },
    [clearSelection, isMobile, router, setOpenMobile],
  );

  const rememberThreadSearch = useCallback(() => {
    if (!privacy) useSearchQueryHistoryStore.getState().remember(threadSearchQuery);
  }, [privacy, threadSearchQuery]);

  const resetThreadSearch = useCallback(
    (filter: SidebarQuickFilter) => {
      rememberThreadSearch();
      setThreadSearchQuery("");
      setQuickFilter(filter);
      setActiveSearchResultKey(null);
      setSearchVisibleCount(SESSION_LIST_INITIAL_COUNT);
    },
    [rememberThreadSearch, setActiveSearchResultKey],
  );
  const clearThreadSearch = useCallback(() => resetThreadSearch("all"), [resetThreadSearch]);
  // The bell counts every request in this tab and computer, even with a search open.
  const showingBellResults = quickFilter === "needs-you" && !isSearchingThreads;
  const toggleNeedsYouFilter = useCallback(
    () => resetThreadSearch(showingBellResults ? "all" : "needs-you"),
    [resetThreadSearch, showingBellResults],
  );
  const selectThreadSearchResult = useCallback(
    (thread: EnvironmentThreadShell | EnvironmentThreadSearchMatch) => {
      rememberThreadSearch();
      const id = "id" in thread ? thread.id : thread.threadId;
      const match = threadSearchMatchByKey.get(
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: id }),
      );
      appAtomRegistry.set(pendingThreadSearchJumpAtom, match?.messageId ? match : null);
      // The search stays, so the other results are a click away; × or Esc clears it.
      navigateToThread(scopeThreadRef(thread.environmentId, id));
    },
    [navigateToThread, rememberThreadSearch, threadSearchMatchByKey],
  );
  // The palette can open the same chat again. Wait for the resolved entry: the URL changes
  // while the previous chat still supplies the route params.
  const entryKey = useRouterState({
    select: ({ resolvedLocation }) =>
      resolvedLocation?.state.__TSR_key ?? resolvedLocation?.pathname,
  });
  const checkedFilterEntry = useRef(entryKey);
  // A chat opened anywhere else, such as a fork or a new chat, has its row brought into view
  // once. Moves of the row afterwards leave the list where it is.
  const revealOpened = useRef<string | null>(null);
  const clickedInListRef = useRef<string | null>(null);
  const draggingRowRef = useRef(false);
  const checkedOpenChat = useRef(sidebarActiveThreadKey);
  const onChatOpened = useStableCallback((key: string | null) => {
    if (key === null) {
      setOpenedResults([]);
    } else if (threadSearchResultKeys.includes(key)) {
      if (openedResults.at(-1)?.key !== key) rememberOpenedResult(key);
    } else if (!hasNoRow(key)) {
      revealOpened.current = key;
      clearThreadSearch();
    }
  });
  useLayoutEffect(() => {
    if (checkedFilterEntry.current === entryKey) return;
    if (isShowingThreadResults) {
      const key = openedChatKey === null ? null : sidebarActiveThreadKey;
      // A remote result can arrive before its computer's chat list.
      if (key && !threadSearchResultKeys.includes(key) && !isChatLoaded(allThreads, key)) return;
      onChatOpened(key);
    }
    checkedFilterEntry.current = entryKey;
  }, [
    allThreads,
    entryKey,
    isShowingThreadResults,
    onChatOpened,
    openedChatKey,
    sidebarActiveThreadKey,
    threadSearchResultKeys,
  ]);
  const pointerOnList = heldActiveOrder !== null;
  useLayoutEffect(() => {
    if (checkedOpenChat.current !== sidebarActiveThreadKey) {
      checkedOpenChat.current = sidebarActiveThreadKey;
      // A click on the chat that was open already changes nothing and is forgotten here.
      const clickedInList = clickedInListRef.current === sidebarActiveThreadKey;
      clickedInListRef.current = null;
      if (clickedInList) {
        revealOpened.current = null;
      } else if (!isShowingThreadResults) {
        revealOpened.current = sidebarActiveThreadKey;
      }
    }
    if (!revealOpened.current || !sidebarVisible || isShowingThreadResults) return;
    if (draggingRowRef.current) {
      revealOpened.current = null;
      return;
    }
    if (sidebarActiveThreadKey && revealOpened.current === sidebarActiveThreadKey) {
      // A switch of tab or computer can take another render to mount the row, and a new chat
      // has none until it is sent.
      if (!threadByKey.has(sidebarActiveThreadKey)) return;
      const row = threadListRef.current?.querySelector("[data-sidebar-thread-row][aria-current]");
      if (!row) return;
      if (!isRowInView(row)) {
        // Rows hold still under the pointer or while a menu is open.
        if (pointerOnList || document.querySelector('[role="menu"]') !== null) return;
        row.scrollIntoView({ block: "nearest" });
      }
    }
    revealOpened.current = null;
  }, [isShowingThreadResults, pointerOnList, sidebarActiveThreadKey, sidebarVisible, threadByKey]);

  const handleThreadSearchKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      // IME composition (Japanese/Chinese input) uses the same keys; committing
      // a candidate must not move the highlight or navigate away mid-compose.
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
      if (event.key === "Escape" && isShowingThreadResults) {
        event.preventDefault();
        event.stopPropagation();
        clearThreadSearch();
        return;
      }
      if (!isShowingThreadResults) {
        if (event.key === "ArrowDown") {
          const firstRow = threadListRef.current?.querySelector<HTMLElement>(
            "[data-sidebar-thread-row]",
          );
          if (firstRow) {
            event.preventDefault();
            focusSidebarRow("Home", firstRow);
          }
        }
        return;
      }
      if (threadSearchResults.length === 0) {
        if (event.key === "Enter") rememberThreadSearch();
        return;
      }
      const navigation = resolveSidebarSearchNavigation({
        key: event.key,
        index: activeSearchResultIndex,
        visibleCount: visibleThreadSearchResults.length,
        totalCount: threadSearchResults.length,
        pageSize: SESSION_LIST_PAGE_COUNT,
      });
      if (navigation !== null) {
        event.preventDefault();
        setSearchVisibleCount(navigation.visibleCount);
        setActiveSearchResultKey(
          threadSearchResultKeys[navigation.index] ?? null,
          navigation.index,
        );
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const result = threadSearchResults[activeSearchResultIndex];
        if (result) selectThreadSearchResult(result);
      }
    },
    [
      activeSearchResultIndex,
      clearThreadSearch,
      isShowingThreadResults,
      rememberThreadSearch,
      selectThreadSearchResult,
      setActiveSearchResultKey,
      threadSearchResults,
      threadSearchResultKeys,
      visibleThreadSearchResults.length,
    ],
  );
  const handleSearchResultRowKeyDown = useStableCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      handleThreadSearchKeyDown(event);
    },
  );
  const restoreSearchResultFocus = useStableCallback((index: number) => {
    highlightSearchResult(index);
    threadSearchInputRef.current?.focus({ preventScroll: true });
  });

  const [renamingThreadKey, setRenamingThreadKey] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState("");
  const renameStartTitleRef = useRef("");
  const readOpensPullRequestsInRightPanel = useStableCallback(() => routeThreadRef !== null);
  const startThreadRename = useCallback(
    (threadRef: ScopedThreadRef, title: string) => {
      if (privacy) return;
      if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
      setRenamingThreadKey(scopedThreadKey(threadRef));
      setRenamingTitle(title);
      renameStartTitleRef.current = title;
    },
    [privacy],
  );
  const cancelThreadRename = useCallback(() => setRenamingThreadKey(null), []);
  const commitThreadRename = useCallback(
    (threadRef: ScopedThreadRef, title: string, originalTitle: string) => {
      void (async () => {
        if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
        setRenamingThreadKey(null);
        const resolution = resolveRenameCommit({
          title,
          originalTitle,
          startTitle: renameStartTitleRef.current,
        });
        if (resolution.action === "reject-empty") {
          toastManager.add({ type: "warning", title: "Chat title cannot be empty" });
          return;
        }
        if (resolution.action === "noop") return;
        await renameOrOfferAgain(updateThreadMetadata, {
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            title: resolution.title,
            expectedTitle: renameStartTitleRef.current,
          },
        });
      })();
    },
    [updateThreadMetadata],
  );

  // Stable, so a navigation (which changes openBeside) re-renders no row.
  const handleThreadClick = useStableCallback(
    (event: ReactMouseEvent, threadRef: ScopedThreadRef) => {
      if (isSidebarNestedLinkClick(event.target)) return;
      const isMac = isMacPlatform(navigator.platform);
      const isModClick = isMac ? event.metaKey : event.ctrlKey;
      const threadKey = scopedThreadKey(threadRef);
      // Option-click opens beside (as in VS Code); Cmd/Ctrl-click keeps toggling selection.
      if (event.altKey && !isModClick && !event.shiftKey) {
        event.preventDefault();
        void openBeside(threadRef);
        return;
      }
      if (isModClick) {
        event.preventDefault();
        toggleThreadSelection(threadKey);
        return;
      }
      if (event.shiftKey) {
        event.preventDefault();
        rangeSelectTo(threadKey, orderedThreadKeysRef.current);
        return;
      }
      // A Mac counts quick clicks on across rows: one that began on another chat opens this one.
      // None is known when the click before it was on a row's button and this row moved up.
      if (
        isTrailingDoubleClick(event.detail) &&
        (clickSeries.row === null || clickSeries.row === threadKey)
      ) {
        return;
      }
      if (threadKey !== routeThreadKey) keepInputWhileOpening(event.currentTarget, threadRef);
      clickedInListRef.current = threadKey;
      revealOpened.current = null;
      navigateToThread(threadRef);
    },
  );

  // A settle per thread at a time: double clicks and repeated menu picks
  // must not dispatch a second settle that fails and toasts a false error.
  const settlingThreadKeysRef = useRef(new Set<string>());
  // Parking the thread you're looking at (settle or snooze) moves you
  // forward: the next remaining card (never a settled or snoozed row, never
  // one leaving in the same batch), or a fresh draft in this project when it
  // was the last active one. Callers snapshot the plan BEFORE the command
  // mutates the partition; background parks never navigate (null plan).
  const planForwardNavigation = useCallback(
    (threadKey: string, coParkingKeys?: ReadonlySet<string>) => {
      if (routeThreadKeyRef.current !== threadKey) return null;
      const shell = threadByKeyRef.current.get(threadKey);
      const filteredKeys = filteredKeysRef.current;
      const orderedKeys = filteredKeys ?? orderedThreadKeysRef.current;
      const besideKey = splitSecondaryThreadKeyRef.current;
      // Looked up when the park lands: on a slow line the next chat may be put away by then too.
      return (phase: "preview" | "settled" | "snoozed" = "snoozed") => {
        const pending = pendingActionsStore.snapshot();
        const matches = filteredKeys && new Set(filteredKeysRef.current);
        const isPutAway = (key: string) => {
          const ref = parseScopedThreadKey(key);
          const action = pending.get(key)?.action;
          return (
            (matches !== null && !matches.has(key)) ||
            settledThreadKeysRef.current.has(key) ||
            snoozedThreadKeysRef.current.has(key) ||
            coParkingKeys?.has(key) === true ||
            action === "settle" ||
            action === "snooze" ||
            (ref !== null && readThreadShell(ref)?.archivedAt !== null)
          );
        };
        const nextKey = nextThreadKeyAfterPark({
          orderedKeys,
          parkedKey: threadKey,
          besideKey,
          isPutAway,
        });
        const nextRef = nextKey === null ? null : parseScopedThreadKey(nextKey);
        if (nextRef) void navigateToThread(nextRef, phase !== "snoozed");
        // A filter ends here. Never fall through to an unrelated chat or draft.
        else if (filteredKeys) return true;
        // Creating a draft can wait for confirmation.
        else if (phase === "preview") return false;
        else if (shell)
          void handleNewThreadRef.current(scopeProjectRef(shell.environmentId, shell.projectId));
        else void router.navigate({ to: "/" });
        return true;
      };
    },
    [
      handleNewThreadRef,
      filteredKeysRef,
      navigateToThread,
      orderedThreadKeysRef,
      pendingActionsStore,
      routeThreadKeyRef,
      router,
      settledThreadKeysRef,
      snoozedThreadKeysRef,
      splitSecondaryThreadKeyRef,
      threadByKeyRef,
    ],
  );

  // Advance with the optimistic shelf move. An approval or a busy chat may
  // hold that move until confirmation. Only the open chat owns a plan, and
  // neither a late reply nor going Back should advance a second time.
  const pendingAdvance = useRef<{
    key: string;
    advance: (phase: "preview") => boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const plan = pendingAdvance.current;
    if (!plan) return;
    if (
      plan.key !== routeThreadKey ||
      (settledThreadKeys.has(plan.key) && plan.advance("preview"))
    ) {
      pendingAdvance.current = null;
    }
  }, [routeThreadKey, settledThreadKeys]);

  const trackSettle = useCallback(
    (ref: ScopedThreadRef, batch?: ReadonlySet<string>) => {
      const key = scopedThreadKey(ref);
      if (filteredKeysRef.current?.includes(key)) setSettledResultKey(key);
      if (ownsResultWalk(router.state.location.state, ref)) return;
      const advance = planForwardNavigation(key, batch);
      if (!advance) return;
      const plan = { key, advance };
      pendingAdvance.current = plan;
      return (success: boolean) => {
        if (pendingAdvance.current !== plan) return;
        pendingAdvance.current = null;
        if (
          success &&
          shouldNavigateAfterThreadPark({
            threadKey: key,
            currentThreadKey: routeThreadKeyRef.current,
            action: "settle",
            now: new Date().toISOString(),
            thread: readThreadShell(ref),
          })
        )
          advance("settled");
      };
    },
    [filteredKeysRef, planForwardNavigation, routeThreadKeyRef, router],
  );

  const attemptSettle = useCallback(
    (threadRef: ScopedThreadRef, opts: { coSettlingKeys?: ReadonlySet<string> } = {}) => {
      void (async () => {
        const threadKey = scopedThreadKey(threadRef);
        if (
          settlingThreadKeysRef.current.has(threadKey) ||
          pendingActionsStore.snapshot().has(threadKey)
        )
          return;
        settlingThreadKeysRef.current.add(threadKey);
        const ticket = beginSidebarAction(threadRef, "settle");
        await runWithThreadKeyGuard(settlingThreadKeysRef.current, threadKey, async () => {
          const finish = ticket && trackSettle(threadRef, opts.coSettlingKeys);
          const result = await pendingActionsStore.run(ticket, () => settleThread(threadRef));
          finish?.(result?._tag === "Success");
          if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not settle chat",
              description: error instanceof Error ? error.message : "An error occurred.",
              ...(finish && routeThreadKeyRef.current !== threadKey && readThreadShell(threadRef)
                ? {
                    actionProps: {
                      children: "Open chat",
                      onClick: () => void navigateToThread(threadRef),
                    },
                  }
                : {}),
            }),
          );
        });
      })();
    },
    [
      beginSidebarAction,
      pendingActionsStore,
      trackSettle,
      navigateToThread,
      routeThreadKeyRef,
      settleThread,
    ],
  );
  // The thread.settle shortcut parks the open thread through this same path.
  useEffect(() => registerSettleAndAdvance(attemptSettle), [attemptSettle]);
  // Post-settle navigation must skip threads settling in this same batch —
  // they are all leaving the card block together. Rows that are already
  // explicitly settled are skipped: nothing to do on a valid mixed selection.
  // Pinned rows ARE included: the decider clears the pin as part of settling,
  // so they park like the rest.
  const settleThreads = useCallback(
    (threadKeys: readonly string[]) => {
      const coSettlingKeys = new Set(threadKeys);
      for (const threadKey of threadKeys) {
        const thread = findRowThread(threadKey);
        if (!thread || thread.settledOverride === "settled") continue;
        attemptSettle(scopeThreadRef(thread.environmentId, thread.id), { coSettlingKeys });
      }
    },
    [attemptSettle, findRowThread],
  );
  const attemptUnsettle = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const ticket = beginSidebarAction(threadRef, "unsettle");
        const result = await pendingActionsStore.run(ticket, () => unsettleThread(threadRef));
        if (result === null) return;
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not un-settle chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [beginSidebarAction, pendingActionsStore, unsettleThread],
  );
  const attemptUnsnooze = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const ticket = beginSidebarAction(threadRef, "unsnooze");
        const result = await pendingActionsStore.run(ticket, () => unsnoozeThread(threadRef));
        if (result === null) return;
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not wake chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [beginSidebarAction, pendingActionsStore, unsnoozeThread],
  );
  const dragLabelOffsetRef = useRef(0);
  const restrictBelowPins = useCallback<Modifier>(
    (args) => restrictBelowSidebarLabel(args, dragLabelOffsetRef.current),
    [],
  );
  const listMotionRef = useRef<ReturnType<typeof createSidebarListMotion> | null>(null);
  const attachListMotionRef = useCallback((node: HTMLUListElement | null) => {
    threadListRef.current = node;
    listMotionRef.current?.dispose();
    listMotionRef.current = node === null ? null : createSidebarListMotion(node);
    listMotionRef.current?.update(false);
  }, []);

  // Hold the chosen section and order until every key write arrives. This
  // also covers first-time ordering, which assigns keys to keyless neighbors.
  // A failed write, concurrent reorder, or membership change releases the hold.
  const [dragState, setDragState] = useState<{
    readonly activeKey: string;
    readonly activeSection: SidebarSection;
    readonly occurredAt: string;
    readonly activationY: number | null;
    readonly targetSection: SidebarSection | null;
    readonly contextDrag: boolean;
  } | null>(null);
  const isDraggingThread = dragState !== null;
  // Only a drag reads every chat; the list changes several times a second without one.
  const draggedOverThreads = isDraggingThread ? threads : EMPTY_THREADS;
  const isContextDrag = dragState?.contextDrag === true;
  const dragTargetSection = isContextDrag ? null : (dragState?.targetSection ?? null);
  const dragSensorRef = useRef<SidebarPointerSensor | null>(null);
  const contextDragKeyRef = useRef<string | null>(null);
  const finishThreadDrag = useCallback((started: boolean) => {
    dragSensorRef.current = null;
    contextDragKeyRef.current = null;
    setChatTabDropTarget(null);
    endThreadContextDrag();
    if (started) {
      draggingRowRef.current = false;
      listMotionRef.current?.release();
      setDragState(null);
    }
  }, []);
  const attachDragSensor = useCallback((sensor: SidebarPointerSensor) => {
    dragSensorRef.current = sensor;
  }, []);
  const cancelThreadDrag = useCallback(() => {
    dragSensorRef.current?.cancel();
  }, []);
  // Dragged threads: the multi-selection when the picked-up row is part of it.
  const contextDragThreads = useCallback((): ReadonlyArray<ScopedThreadRef> => {
    const key = contextDragKeyRef.current;
    if (key === null) return [];
    const selected = useThreadSelectionStore.getState().selectedThreadKeys;
    // As in the right-click menu: a selection can outlive its rows, and only what is drawn goes.
    const keys = selected.has(key)
      ? [...selected].filter((candidate) => threadByKeyRef.current.has(candidate))
      : [key];
    return keys.flatMap((candidate) => {
      const ref = parseScopedThreadKey(candidate);
      return ref ? [ref] : [];
    });
  }, [threadByKeyRef]);
  const pointerOutsideThreadList = useCallback((point: { x: number; y: number }) => {
    const bounds = threadListRef.current?.getBoundingClientRect();
    return bounds !== undefined && (point.x < bounds.left || point.x > bounds.right);
  }, []);
  const moveThreadContextDrag = useCallback(
    (point: { x: number; y: number }) => {
      // Over a tab, the chat files into it on release.
      const overTab = chatTabDropAt(chatTabStripRef.current, point);
      setChatTabDropTarget(overTab);
      const contextDrag = overTab !== null || pointerOutsideThreadList(point);
      setDragState((current) =>
        current === null || current.contextDrag === contextDrag
          ? current
          : { ...current, contextDrag },
      );
      if (!contextDrag) {
        endThreadContextDrag();
        return false;
      }
      const threads = contextDragThreads();
      const dragged = threadByKeyRef.current.get(contextDragKeyRef.current ?? "");
      const title = dragged ? privateLabel("Chat", dragged.id, dragged.title.trim()) : "";
      moveThreadContextDragGhost(point, { title: title || "Chat", count: threads.length });
      return true;
    },
    [contextDragThreads, pointerOutsideThreadList, privateLabel, threadByKeyRef],
  );
  const dropThreadContextDrag = useCallback(
    (point: { x: number; y: number }) => {
      const overTab = chatTabDropAt(chatTabStripRef.current, point);
      if (overTab !== null) {
        const tab =
          overTab === ALL_CHATS_TAB
            ? null
            : chatTabViewsRef.current.find((candidate) => candidate.key === overTab);
        if (tab !== undefined) moveChatsToTab(contextDragThreads(), tab?.name ?? null);
        return true;
      }
      if (!pointerOutsideThreadList(point)) return false;
      dropThreadContext(point, contextDragThreads());
      // Releasing outside the list never reorders, whether or not a composer took the drop.
      return true;
    },
    [chatTabViewsRef, contextDragThreads, moveChatsToTab, pointerOutsideThreadList],
  );
  // One options object for the sidebar's life: dnd-kit rebuilds every row's
  // listeners, and so re-renders every row, whenever it changes.
  const onAttachDragSensor = useStableCallback(attachDragSensor);
  const onFinishThreadDrag = useStableCallback(finishThreadDrag);
  const onMoveThreadContextDrag = useStableCallback(moveThreadContextDrag);
  const onDropThreadContextDrag = useStableCallback(dropThreadContextDrag);
  const dragSensorOptions = useMemo(
    () => ({
      distance: SIDEBAR_DRAG_DISTANCE,
      onAttach: onAttachDragSensor,
      onFinish: onFinishThreadDrag,
      onMove: onMoveThreadContextDrag,
      onDrop: onDropThreadContextDrag,
    }),
    [onAttachDragSensor, onFinishThreadDrag, onMoveThreadContextDrag, onDropThreadContextDrag],
  );
  const dndSensors = useSensors(useSensor(SidebarPointerSensor, dragSensorOptions));
  const sectionByThreadKey = useMemo(() => {
    const map = new Map<string, SidebarSection>();
    const add = (list: readonly EnvironmentThreadShell[], section: SidebarSection) => {
      for (const thread of list) {
        map.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), section);
      }
    };
    add(pinnedThreads, "pinned");
    add(activeThreads, "active");
    add(workingThreads, "working");
    add(snoozedThreads, "snoozed");
    add(settledThreads, "settled");
    return map;
  }, [activeThreads, pinnedThreads, settledThreads, snoozedThreads, workingThreads]);
  const sectionByThreadKeyRef = useCommittedRef(sectionByThreadKey);
  // Drag a row action to apply it to the armed rows in the same section.
  // Staying in one section keeps an overshoot from changing neighboring
  // sections, whose boundaries may be hidden outside a row drag. The sweep
  // runs on the row drag's sensor and ref, so unmounting the list cancels it.
  const [actionSweep, setActionSweep] = useState<{
    action: SidebarSweepAction;
    keys: ReadonlySet<string>;
  } | null>(null);
  const startActionSweep = useStableCallback(
    (threadRef: ScopedThreadRef, action: SidebarSweepAction, event: PointerEvent) => {
      const originKey = scopedThreadKey(threadRef);
      const originSection = sectionByThreadKeyRef.current.get(originKey);
      const canApply = (key: string) => {
        const thread = findRowThread(key);
        const capabilities =
          thread && serverConfigs.get(thread.environmentId)?.environment.capabilities;
        return (
          thread !== undefined &&
          sectionByThreadKeyRef.current.get(key) === originSection &&
          (action === "unsnooze"
            ? capabilities?.threadSnooze === true
            : capabilities?.threadSettlement === true)
        );
      };
      let targetKey: string | null = null;
      let sweptKeys: string[] = [];
      const sweepTo = (key: string | null) => {
        if (key === null || key === targetKey) return;
        targetKey = key;
        sweptKeys =
          key === originKey
            ? [key].filter(canApply)
            : resolveSidebarSweepKeys(orderedThreadKeysRef.current, originKey, key, canApply);
        setActionSweep({ action, keys: new Set(sweptKeys) });
      };
      dragSensorRef.current = new SidebarPointerSensor({
        active: originKey,
        event,
        options: {
          distance: SIDEBAR_DRAG_DISTANCE,
          onAttach: () => {},
          onFinish: () => {
            dragSensorRef.current = null;
            setActionSweep(null);
          },
        },
        onPending: () => {},
        onStart: () => sweepTo(originKey),
        onMove: ({ y }) =>
          sweepTo(threadListRef.current && sidebarThreadKeyAtY(threadListRef.current, y)),
        // Also runs after a press that never moved. Nothing is swept then,
        // and the button's own click applies its action. Rows that changed
        // section mid-gesture, say pinned from another device, are skipped.
        onEnd: () => {
          const keys = sweptKeys.filter(canApply);
          if (action === "settle") {
            settleThreads(keys);
            return;
          }
          for (const key of keys) {
            const ref = parseScopedThreadKey(key);
            if (ref === null) continue;
            if (action === "unsettle") attemptUnsettle(ref);
            else attemptUnsnooze(ref);
          }
        },
        onCancel: () => {},
        onAbort: () => {},
      });
    },
  );
  const pinnedKeys = useMemo(
    () =>
      pinnedThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [pinnedThreads],
  );
  const activeKeys = useMemo(
    () =>
      activeThreads.map((thread) =>
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      ),
    [activeThreads],
  );
  const dropOptions = useMemo(
    () => ({
      activeLeadingKeys: new Set(
        draggedOverThreads
          .filter((thread) =>
            sidebarSessionNeedsYou(
              thread,
              nowMinute,
              threadLastVisitedAtById[
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
              ],
            ),
          )
          .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
      ),
    }),
    [draggedOverThreads, nowMinute, threadLastVisitedAtById],
  );
  useEffect(() => {
    if (optimisticDrop === null || !optimisticDrop.commandsComplete) return;
    const clearOptimisticDrop = () => {
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        setOptimisticDrop((current) => (current === optimisticDrop ? null : current));
      });
      return () => {
        cancelled = true;
      };
    };
    const canonicalByKey = new Map(
      threads.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        thread,
      ]),
    );
    const thread = canonicalByKey.get(optimisticDrop.key);
    if (thread === undefined || thread.archivedAt !== null) {
      return clearOptimisticDrop();
    }
    const canonicalSection = resolveSidebarThreadSection({
      snoozed: effectiveSnoozed(thread, { now: new Date().toISOString() }),
      settled: thread.settledOverride === "settled",
      pinned: thread.pinnedAt != null,
    });
    if (
      canonicalSection !== optimisticDrop.sourceSection &&
      canonicalSection !== optimisticDrop.section
    ) {
      return clearOptimisticDrop();
    }
    if (optimisticDrop.order === null) {
      // Settle also emits unpin/unsnooze events. Wait for the entire move
      // before releasing the projected fields and sort timestamps.
      if (
        canonicalSection === optimisticDrop.section &&
        thread.pinnedAt == null &&
        (!optimisticDrop.clearsSnooze || thread.snoozedUntil == null)
      ) {
        return clearOptimisticDrop();
      }
      return;
    }
    if (canonicalSection !== optimisticDrop.section) return;
    if (optimisticDrop.clearsSnooze && thread.snoozedUntil != null) return;
    const destinationKeys = optimisticDrop.section === "pinned" ? pinnedKeys : activeKeys;
    const canonicalDestination = destinationKeys.flatMap((key) => {
      const canonical = canonicalByKey.get(key);
      return canonical === undefined ? [] : [canonical];
    });
    const keyByThread = new Map(
      canonicalDestination.map((thread) => [
        scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        (optimisticDrop.section === "pinned" ? thread.pinOrderKey : thread.activeOrderKey) ?? null,
      ]),
    );
    const heldOrder = optimisticDrop.order;
    const heldKeys = new Set(heldOrder);
    const membershipChanged =
      destinationKeys.length !== heldOrder.length ||
      destinationKeys.some((key) => !heldKeys.has(key));
    const foreignKeyLanded = destinationKeys.some((threadKey) => {
      const currentKey = keyByThread.get(threadKey) ?? null;
      if (currentKey === (optimisticDrop.keysAtDrop.get(threadKey) ?? null)) return false;
      return currentKey !== optimisticDrop.assignedKeys.get(threadKey);
    });
    const allAssignmentsLanded = [...optimisticDrop.assignedKeys].every(
      ([threadKey, orderKey]) => keyByThread.get(threadKey) === orderKey,
    );
    if (membershipChanged || foreignKeyLanded || allAssignmentsLanded) {
      return clearOptimisticDrop();
    }
  }, [activeKeys, optimisticDrop, pinnedKeys, threads]);
  const attemptPin = useCallback(
    (threadRef: ScopedThreadRef) => {
      if (pendingActionsStore.snapshot().has(scopedThreadKey(threadRef))) return;
      void (async () => {
        // Fresh pins take the top of the arranged run: pinThread computes a
        // key before the smallest key across ALL pinned shells — including
        // snoozed pins hidden from this list, whose keys are still part of
        // the run — so the new pin can't land beneath a hidden head.
        const ticket = beginSidebarAction(threadRef, "pin");
        const result = await pendingActionsStore.run(ticket, () => pinThread(threadRef));
        if (result === null) return;
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not pin chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [beginSidebarAction, pendingActionsStore, pinThread],
  );
  const attemptUnpin = useCallback(
    (threadRef: ScopedThreadRef) => {
      void (async () => {
        const ticket = beginSidebarAction(threadRef, "unpin");
        const result = await pendingActionsStore.run(ticket, () =>
          confirmAndUnpinThread(threadRef),
        );
        if (result === null) return;
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not unpin chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      })();
    },
    [beginSidebarAction, confirmAndUnpinThread, pendingActionsStore],
  );

  const handleThreadDragStart = useCallback(
    (event: DragStartEvent) => {
      const activeKey = String(event.active.id);
      contextDragKeyRef.current = activeKey;
      const activeSection = sectionByThreadKey.get(activeKey);
      if (activeSection === undefined) return;
      // Stop normal section motion before dnd-kit measures the picked-up row.
      listMotionRef.current?.suspend();
      const list = threadListRef.current;
      const header = list?.querySelector<HTMLElement>('[data-testid="sidebar-pinned-header"]');
      if (list && header) {
        const listRect = list.getBoundingClientRect();
        const scale = list.offsetWidth > 0 ? listRect.width / list.offsetWidth : 1;
        // A section head is at least as tall as the drag label it stands in for.
        const headerRect = header.getBoundingClientRect();
        dragLabelOffsetRef.current =
          headerRect.top -
          listRect.top +
          Math.max(SIDEBAR_DRAG_LABEL_HEIGHT * scale, headerRect.height);
      } else {
        dragLabelOffsetRef.current = 0;
      }
      draggingRowRef.current = true;
      revealOpened.current = null;
      setDragState({
        activeKey,
        activeSection,
        targetSection: activeSection,
        contextDrag: false,
        occurredAt: new Date().toISOString(),
        activationY:
          event.activatorEvent instanceof PointerEvent ? event.activatorEvent.clientY : null,
      });
    },
    [sectionByThreadKey],
  );
  // Include every visible row in the measured order. Older servers disable
  // pickup on their rows without changing where those rows render.
  const sidebarListItems = useMemo((): readonly SidebarListItem[] => {
    const rowsOf = (
      list: readonly EnvironmentThreadShell[],
      section: SidebarSection,
    ): SidebarListItem[] =>
      list.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        return { kind: "thread", key, section };
      });
    if (
      pinnedThreads.length +
        activeThreads.length +
        workingThreads.length +
        snoozedThreads.length +
        settledThreads.length ===
      0
    ) {
      return [];
    }
    const items: SidebarListItem[] = [{ kind: "marker", marker: "pinned-header" }];
    const pinnedRows = rowsOf(pinnedThreads, "pinned");
    items.push(...pinnedRows);
    items.push({ kind: "marker", marker: "pinned-divider" });
    const activeRows = rowsOf(visibleActiveThreads, "active");
    items.push({ kind: "marker", marker: "active-placeholder" });
    items.push(...activeRows);
    if (workingThreads.length > 0) {
      items.push({ kind: "marker", marker: "working-header" });
      items.push(...rowsOf(visibleWorkingThreads, "working"));
    }
    if (snoozedThreads.length > 0) {
      items.push({ kind: "marker", marker: "snoozed-header" });
      items.push(...rowsOf(visibleSnoozedThreads, "snoozed"));
    }
    if (settledThreads.length > 0) {
      items.push({ kind: "marker", marker: "settled-header" });
      items.push({ kind: "marker", marker: "settled-placeholder" });
      items.push(...rowsOf(renderedSettledThreads, "settled"));
    }
    return keepList.items(items);
  }, [
    keepList,
    activeThreads.length,
    pinnedThreads,
    renderedSettledThreads,
    settledThreads.length,
    snoozedThreads.length,
    visibleActiveThreads,
    visibleSnoozedThreads,
    visibleWorkingThreads,
    workingThreads.length,
  ]);
  useEffect(() => {
    if (
      dragState !== null &&
      !sidebarListItems.some((item) => item.kind === "thread" && item.key === dragState.activeKey)
    ) {
      cancelThreadDrag();
    }
  }, [cancelThreadDrag, dragState, sidebarListItems]);
  const listMotionPaused = dragState !== null;
  // Rows only move when the rendered order or a row's section changes. Keying
  // the motion pass on that keeps other updates from forcing a layout read and
  // animating rows whose position drifted for other reasons.
  const sidebarListOrderKey = useMemo(
    () =>
      sidebarListItems
        .map((item) => (item.kind === "thread" ? `${item.key}:${item.section}` : item.marker))
        .join("\0"),
    [sidebarListItems],
  );
  const sidebarListHasRows = sidebarListItems.length + visibleDraftSessionCount > 0;
  const hasChats = sidebarListItems.length > 0;
  const lastSidebarListMotionKeyRef = useRef<string | null>(null);
  const sidebarListMotionKey = `${sidebarListOrderKey}\0${routeDraftIdForRows ?? ""}\0${visibleDraftSessionCount}`;
  useLayoutEffect(() => {
    // Drag release clears the baseline, so its commit cannot replay the
    // sortable preview; rows glide from their released positions instead.
    // Later thread actions can animate while writes settle.
    // Draft navigation can reveal a frozen row without changing the draft count.
    // The list mounts before its saved chats arrive, sometimes with drafts already in it.
    // An entry animation clips the first rows out of hit testing until it finishes.
    const firstChats = hasChats && lastSidebarListMotionKeyRef.current === null;
    if (hasChats) lastSidebarListMotionKeyRef.current = sidebarListMotionKey;
    listMotionRef.current?.update(!listMotionPaused && sidebarListHasRows && !firstChats);
  }, [hasChats, listMotionPaused, sidebarListHasRows, sidebarListMotionKey]);
  const handleThreadDragOver = useCallback(
    (event: DragOverEvent) => {
      const target = event.over
        ? resolveSidebarDropTarget(
            sidebarListItems,
            String(event.active.id),
            String(event.over.id),
            dropOptions,
          )
        : null;
      setDragState((current) =>
        current === null || current.activeKey !== String(event.active.id)
          ? current
          : { ...current, targetSection: target?.section ?? null },
      );
    },
    [dropOptions, sidebarListItems],
  );
  // Rows register for pointer activation as usual. Keep the sortable context
  // stable until a drag needs the order, so paging doesn't update every row.
  const nextSortableIds = useMemo(
    () => (isDraggingThread ? sidebarListItems.map(sidebarListItemId) : EMPTY_SORTABLE_IDS),
    [isDraggingThread, sidebarListItems],
  );
  // The same array while the ids are the same: dnd-kit takes a new one for a
  // reorder, re-rendering every row with its transition cut for a frame.
  const [keptSortableIds, setKeptSortableIds] = useState(nextSortableIds);
  const sortableIdsChanged =
    keptSortableIds.length !== nextSortableIds.length ||
    keptSortableIds.some((id, index) => id !== nextSortableIds[index]);
  if (sortableIdsChanged) setKeptSortableIds(nextSortableIds);
  const sortableIds = sortableIdsChanged ? nextSortableIds : keptSortableIds;
  const draggedSettledOrder = useMemo(() => {
    const thread = dragState === null ? undefined : threadByKey.get(dragState.activeKey);
    if (dragState === null || thread === undefined) return [];
    const key = (candidate: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id));
    return sortSettledThreads([
      ...settledThreads.filter((candidate) => key(candidate) !== dragState.activeKey),
      applySidebarThreadDrop(thread, "settled", dragState.occurredAt),
    ]).map(key);
  }, [dragState, settledThreads, threadByKey]);
  // The session list is time-ordered, so the preview shows the slot a drop
  // will land in, not the slot under the pointer.
  const draggedActiveOrder = useMemo(() => {
    const thread = dragState === null ? undefined : threadByKey.get(dragState.activeKey);
    if (dragState === null || thread === undefined) return undefined;
    const key = (candidate: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id));
    return sortSidebarSessions(
      [
        ...visibleActiveThreads.filter((candidate) => key(candidate) !== dragState.activeKey),
        applySidebarThreadDrop(thread, "active", dragState.occurredAt),
      ],
      {
        nowMs: nowMinute,
        localLastVisitedAt: (candidate) => threadLastVisitedAtById[key(candidate)],
      },
    ).map(key);
  }, [dragState, nowMinute, threadByKey, threadLastVisitedAtById, visibleActiveThreads]);
  const sidebarSortingStrategy = useMemo(
    () =>
      createSidebarSortingStrategy({
        items: sidebarListItems,
        ...dropOptions,
        enabled: !isContextDrag,
        boundaryLabelHeight: SIDEBAR_DRAG_LABEL_HEIGHT,
        settledOrder: draggedSettledOrder,
        ...(draggedActiveOrder === undefined ? {} : { activeOrder: draggedActiveOrder }),
        settledExpanded: settledShelfExpanded,
        settledVisibleCount,
        routeThreadKey,
        snoozedThreadCount: snoozedThreads.length,
      }),
    [
      draggedActiveOrder,
      dropOptions,
      draggedSettledOrder,
      isContextDrag,
      routeThreadKey,
      settledShelfExpanded,
      settledVisibleCount,
      sidebarListItems,
      snoozedThreads.length,
    ],
  );
  // Hidden and filtered threads keep their keys. Reserve those slots without
  // including the rows in the visible drop order or writing to them.
  const orderKeys = useMemo(() => sidebarOrderKeys(draggedOverThreads), [draggedOverThreads]);
  const threadsRef = useCommittedRef(threads);
  const draggedThreadKey = dragState?.activeKey;
  const draggedFromSection = dragState?.activeSection;
  const dragActivationY = dragState?.activationY;
  const dndCollisionDetection = useMemo(() => {
    if (draggedThreadKey === undefined || draggedFromSection === undefined)
      return createSidebarCollisionDetection(() => true);
    const source = threadByKey.get(draggedThreadKey);
    if (source === undefined) return createSidebarCollisionDetection(() => false);
    return createSidebarCollisionDetection(
      (id) => {
        const target = resolveSidebarDropTarget(
          sidebarListItems,
          draggedThreadKey,
          id,
          dropOptions,
        );
        if (target === null) return false;
        return (
          planSidebarThreadDrop({
            activeKey: draggedThreadKey,
            activeSection: draggedFromSection,
            activePinned: source.pinnedAt != null,
            activeSettled: source.settledOverride === "settled",
            supportsSettlement:
              serverConfigs.get(source.environmentId)?.environment.capabilities.threadSettlement ===
              true,
            target,
            pinnedOrder: pinnedKeys,
            pinnedKeysById: orderKeys.pinned(),
            reorderableKeys: draggableThreadKeys,
            activeOrder: activeKeys,
            activeKeysById: orderKeys.active(),
            activeReorderableKeys: activeReorderableThreadKeys,
            activeTimeOrdered: true,
          }).kind !== "none"
        );
      },
      {
        items: sidebarListItems,
        activationY: dragActivationY ?? null,
      },
    );
  }, [
    orderKeys,
    dropOptions,
    serverConfigs,
    activeKeys,
    activeReorderableThreadKeys,
    draggedThreadKey,
    draggedFromSection,
    dragActivationY,
    draggableThreadKeys,
    pinnedKeys,
    sidebarListItems,
    threadByKey,
  ]);
  const handleThreadDragEnd = useCallback(
    (event: DragEndEvent) => {
      const activeKey = String(event.active.id);
      const activeSection = sectionByThreadKey.get(activeKey);
      const target =
        event.over === null
          ? null
          : resolveSidebarDropTarget(
              sidebarListItems,
              activeKey,
              String(event.over.id),
              dropOptions,
            );
      const activeThread = threadByKey.get(activeKey);
      if (activeSection === undefined || target === null || activeThread === undefined) return;
      const orderKeys = sidebarOrderKeys(threadsRef.current);
      const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const plan = planSidebarThreadDrop({
        activeKey,
        activeSection,
        activePinned: activeThread.pinnedAt != null,
        activeSettled: activeThread.settledOverride === "settled",
        supportsSettlement:
          serverConfigs.get(activeThread.environmentId)?.environment.capabilities
            .threadSettlement === true,
        target,
        pinnedOrder: pinnedKeys,
        pinnedKeysById: orderKeys.pinned(),
        reorderableKeys: draggableThreadKeys,
        activeOrder: activeKeys,
        activeKeysById: orderKeys.active(),
        activeReorderableKeys: activeReorderableThreadKeys,
        activeTimeOrdered: true,
      });
      if (plan.kind === "none") return;
      if (plan.kind === "settle" && settlingThreadKeysRef.current.has(activeKey)) return;
      const assignments =
        plan.kind === "pin"
          ? [
              ...(plan.orderKey === undefined ? [] : [{ id: activeKey, orderKey: plan.orderKey }]),
              ...plan.extraAssignments,
            ]
          : plan.kind === "reorder-pinned" || plan.kind === "move-active"
            ? plan.assignments
            : [];
      // A drop rewrites the dragged row and every row it renumbers, so all of
      // them must be writable before any of them changes.
      if (
        !checkThreadOperations(
          [activeKey, ...assignments.map(({ id }) => id)].flatMap((key) => {
            const thread = threadByKey.get(key);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const drop = {
        key: activeKey,
        id: Symbol(),
        commandsComplete: true,
        sourceSection: activeSection,
        section: target.section,
        occurredAt: new Date().toISOString(),
        clearsSnooze:
          plan.kind === "pin" ||
          plan.kind === "settle" ||
          (plan.kind === "move-active" && plan.unsnooze),
        order: plan.kind === "settle" ? null : plan.order,
        keysAtDrop: target.section === "pinned" ? orderKeys.pinned() : orderKeys.active(),
        assignedKeys: new Map(assignments.map(({ id, orderKey }) => [id, orderKey])),
      };
      setOptimisticDrop(drop);
      void (async () => {
        const run = async (
          operation: Promise<AtomCommandResult<unknown, unknown>>,
          title: string,
        ) => {
          const result = await operation;
          if (result._tag === "Success") return true;
          // A late failure must not cancel a newer drag's preview.
          setOptimisticDrop((current) => (current === drop ? null : current));
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title,
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return false;
        };
        switch (plan.kind) {
          case "settle": {
            settlingThreadKeysRef.current.add(activeKey);
            const finish = trackSettle(threadRef);
            const settled = await run(settleThread(threadRef), "Could not settle chat").finally(
              () => settlingThreadKeysRef.current.delete(activeKey),
            );
            setOptimisticDrop((current) =>
              current?.id === drop.id ? { ...current, commandsComplete: true } : current,
            );
            finish?.(settled);
            return;
          }
          case "move-active":
            // The drag expresses unpin intent; button/menu confirmation is unchanged.
            if (plan.unpin && !(await run(unpinThread(threadRef), "Could not unpin chat"))) return;
            if (
              plan.unsettle &&
              !(await run(unsettleThread(threadRef), "Could not un-settle chat"))
            )
              return;
            if (plan.unsnooze && !(await run(unsnoozeThread(threadRef), "Could not wake chat")))
              return;
            break;
          case "pin":
            if (
              !(await run(
                pinThread(
                  threadRef,
                  plan.orderKey === undefined ? {} : { orderKey: plan.orderKey },
                ),
                "Could not pin chat",
              ))
            )
              return;
            break;
          case "reorder-pinned":
            break;
        }
        // Stop on failure; each successful key write remains a valid placement.
        const keyWrites = plan.kind === "pin" ? plan.extraAssignments : plan.assignments;
        for (const assignment of keyWrites) {
          const thread = threadByKey.get(assignment.id);
          if (thread === undefined) continue;
          if (
            !(await run(
              (plan.kind === "move-active" ? reorderActiveThread : reorderPinnedThread)(
                scopeThreadRef(thread.environmentId, thread.id),
                assignment.orderKey,
              ),
              plan.kind === "move-active"
                ? "Could not reorder active chats"
                : "Could not reorder pinned chats",
            ))
          )
            return;
        }
      })();
    },
    [
      threadsRef,
      dropOptions,
      serverConfigs,
      activeKeys,
      activeReorderableThreadKeys,
      draggableThreadKeys,
      pinThread,
      pinnedKeys,
      trackSettle,
      reorderPinnedThread,
      reorderActiveThread,
      sectionByThreadKey,
      settleThread,
      sidebarListItems,
      threadByKey,
      unpinThread,
      unsettleThread,
      unsnoozeThread,
    ],
  );
  // One snooze per thread at a time — same double-dispatch guard as settle.
  const snoozingThreadKeysRef = useRef(new Set<string>());
  const performSnooze = useCallback(
    async (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      const threadKey = scopedThreadKey(threadRef);
      if (
        snoozingThreadKeysRef.current.has(threadKey) ||
        pendingActionsStore.snapshot().has(threadKey)
      ) {
        return { status: "skipped" } as const;
      }
      snoozingThreadKeysRef.current.add(threadKey);
      const navigateAfterSnooze = planForwardNavigation(threadKey, opts.coSnoozingKeys);
      const ticket = beginSidebarAction(threadRef, "snooze");
      return runWithThreadKeyGuard(snoozingThreadKeysRef.current, threadKey, async () => {
        // Snoozing the open thread moves you forward, same as settle —
        // both park the thread you're done with for now.
        const result = await pendingActionsStore.run(ticket, () =>
          snoozeThread(threadRef, preset.snoozedUntil),
        );
        if (result === null) return { status: "skipped" } as const;
        if (result._tag === "Failure") {
          // Never navigate away from a thread that did not snooze.
          return isAtomCommandInterrupted(result)
            ? ({ status: "interrupted" } as const)
            : ({ status: "failure", error: squashAtomCommandFailure(result) } as const);
        }
        // Only move forward if the user is still on the snoozed thread —
        // a navigation made during the await wins over ours.
        if (
          shouldNavigateAfterThreadPark({
            threadKey,
            currentThreadKey: routeThreadKeyRef.current,
            action: "snooze",
            now: new Date().toISOString(),
            thread: readThreadShell(threadRef),
          })
        ) {
          navigateAfterSnooze?.();
        }
        return { status: "success" } as const;
      });
    },
    [
      beginSidebarAction,
      pendingActionsStore,
      planForwardNavigation,
      routeThreadKeyRef,
      snoozeThread,
    ],
  );
  const attemptSnooze = useCallback(
    (
      threadRef: ScopedThreadRef,
      preset: Pick<SnoozePreset, "snoozedUntil">,
      opts: { coSnoozingKeys?: ReadonlySet<string> } = {},
    ) => {
      void (async () => {
        const outcome = await performSnooze(threadRef, preset, opts);
        if (outcome.status === "failure") {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not snooze chat",
              description:
                outcome.error instanceof Error ? outcome.error.message : "An error occurred.",
            }),
          );
          return;
        }
      })();
    },
    [performSnooze],
  );

  const removeFromSelection = useThreadSelectionStore((s) => s.removeFromSelection);
  const handleMultiSelectContextMenu = useStableCallback(
    async (position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      // One exact actionable set: keys whose rows are actually rendered
      // right now. Selections can outlive their rows (settled-tail paging,
      // thread deletion elsewhere) and the menu labels must count only what
      // the actions will touch.
      const selectedThreadKeys = [...useThreadSelectionStore.getState().selectedThreadKeys];
      const threadKeys = selectedThreadKeys.filter((threadKey) =>
        threadByKeyRef.current.has(threadKey),
      );
      if (threadKeys.length === 0) return;
      const count = threadKeys.length;
      // Snooze (N) is offered when every selected thread's server supports it.
      const selectedThreads = threadKeys.flatMap((threadKey) => {
        const thread = threadByKeyRef.current.get(threadKey);
        return thread ? [thread] : [];
      });
      const { unread, canMarkUnread } = chatReadTargets(selectedThreads, discordMode);
      const settlingThreads = selectedThreads.filter(
        (thread) => thread.settledOverride !== "settled",
      );
      const canSnoozeSelection = selectedThreads.every(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true,
      );
      const muteChoices = chatNotificationMenu(selectedThreads, updateThreadMetadata);
      const titleRegenerationThreads = selectedThreads.filter(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadTitleRegeneration === true,
      );
      const regeneratableTitleThreads = titleRegenerationThreads.filter(
        (thread) => thread.titleRegeneration == null,
      );
      const titleRegenerationMenuItem = buildBulkTitleRegenerationContextMenuItem({
        supportedCount: titleRegenerationThreads.length,
        actionableCount: regeneratableTitleThreads.length,
      });
      // Unpin (k) counts only the pinned rows in pin-capable environments —
      // on a mixed selection the unpinned rows are untouched, and the item
      // is omitted entirely when nothing selected is pinned.
      const pinnedSelectedThreads = selectedThreads.filter(
        (thread) =>
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadPinning ===
            true && thread.pinnedAt != null,
      );
      const unpinMenuItem = buildBulkUnpinContextMenuItem({
        pinnedCount: pinnedSelectedThreads.length,
      });
      // The menu and the question name these chats, so the action takes every one that still
      // exists, wherever the list has put it meanwhile.
      const readSelected = (threadKey: string) => {
        const threadRef = parseScopedThreadKey(threadKey);
        return threadRef === null ? null : readThreadShell(threadRef);
      };
      const snoozePresets = resolveSnoozePresets(new Date(), timestampFormat);
      const tabMenuItem = chatTabMenuFor(selectedThreads, count);
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          [
            ...(unpinMenuItem
              ? [{ ...unpinMenuItem, disabled: !canOperateThreads(pinnedSelectedThreads) }]
              : []),
            {
              id: "settle",
              label: `Settle (${count})`,
              disabled: settlingThreads.length === 0 || !canOperateThreads(settlingThreads),
            },
            ...(canSnoozeSelection
              ? [
                  {
                    id: "snooze",
                    label: `Snooze (${count})`,
                    disabled: !canOperateThreads(selectedThreads),
                    children: [
                      ...snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}`,
                        label: `${preset.label} (${preset.whenLabel})`,
                        disabled: !canOperateThreads(selectedThreads),
                      })),
                      {
                        id: "snooze:custom",
                        label: "Custom…",
                        separatorBefore: true,
                        disabled: !canOperateThreads(selectedThreads),
                      },
                    ],
                  },
                ]
              : []),
            {
              id: "message",
              label: `Message (${count})`,
              disabled: !canOperateThreads(selectedThreads),
            },
            ...muteChoices.map(({ item }) => item),
            ...(titleRegenerationMenuItem
              ? [
                  {
                    ...titleRegenerationMenuItem,
                    disabled:
                      titleRegenerationMenuItem.disabled ||
                      !canOperateThreads(regeneratableTitleThreads),
                  },
                ]
              : []),
            ...(tabMenuItem === null
              ? []
              : [{ ...tabMenuItem, disabled: !canOperateThreads(selectedThreads) }]),
            ...bulkReadMenuItems(unread.length, canMarkUnread.length),
            copyChatIdsMenuItem(count),
            {
              id: "delete",
              label: `Delete (${count})`,
              destructive: true,
              disabled: !canOperateThreads(selectedThreads),
            },
          ],
          position,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return;
      if (clicked.value === "mark-read") {
        clearSelection();
        await markChatsRead(unread);
        return;
      }
      if (clicked.value === "message") {
        // The selection stays: after the message it can still be settled or snoozed.
        openMessageToChats(
          selectedThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
        );
        return;
      }
      if (clicked.value === "copy-chat-ids") {
        await copySelectedChatIds(selectedThreads, environments);
        return;
      }
      if (isChatTabMenuId(clicked.value)) {
        if (checkThreadOperations(selectedThreads)) {
          pickChatTabMenu(
            selectedThreads.map((thread) => scopeThreadRef(thread.environmentId, thread.id)),
            clicked.value,
            selectedThreads[0]?.title ?? "",
          );
        }
        return;
      }
      const muteChoice = muteChoices.find(({ item }) => item.id === clicked.value);
      if (muteChoice) {
        removeFromSelection(await muteChoice.run());
        return;
      }
      const actionTargets =
        clicked.value === "unpin"
          ? pinnedSelectedThreads
          : clicked.value === "regenerate-title"
            ? regeneratableTitleThreads
            : clicked.value === "settle"
              ? settlingThreads.flatMap((thread) => {
                  const current = readThreadShell(scopeThreadRef(thread.environmentId, thread.id));
                  return current && current.settledOverride !== "settled" ? [current] : [];
                })
              : selectedThreads;
      if (clicked.value === "settle" && actionTargets.length === 0) return;
      if (clicked.value !== "mark-unread" && !checkThreadOperations(actionTargets)) return;
      if (clicked.value?.startsWith("snooze:")) {
        const preset =
          clicked.value === "snooze:custom"
            ? await requestCustomSnooze()
            : snoozePresets.find((candidate) => `snooze:${candidate.id}` === clicked.value);
        if (preset) {
          // Post-snooze navigation must skip threads snoozing in this same
          // batch — they are all leaving the card block together.
          const coSnoozingKeys = new Set(threadKeys);
          clearSelection();
          const outcomes = await Promise.all(
            selectedThreads.map(async (thread) => {
              const threadRef = scopeThreadRef(thread.environmentId, thread.id);
              const outcome = await performSnooze(threadRef, preset, { coSnoozingKeys });
              return { outcome, threadRef };
            }),
          );
          const snoozedThreadRefs = outcomes.flatMap(({ outcome, threadRef }) =>
            outcome.status === "success" ? [threadRef] : [],
          );
          const failures = outcomes.flatMap(({ outcome }) =>
            outcome.status === "failure" ? [outcome.error] : [],
          );

          if (failures.length > 0) {
            const firstError = failures[0];
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title:
                  snoozedThreadRefs.length > 0
                    ? `Could not snooze ${failures.length} chat${failures.length === 1 ? "" : "s"}`
                    : "Could not snooze chats",
                description:
                  firstError instanceof Error ? firstError.message : "An error occurred.",
              }),
            );
          }
        }
        return;
      }
      if (clicked.value === "unpin") {
        // Each unpin reports its own failure, like the single-row action.
        for (const thread of pinnedSelectedThreads) {
          attemptUnpin(scopeThreadRef(thread.environmentId, thread.id));
        }
        clearSelection();
        return;
      }
      if (clicked.value === "regenerate-title") {
        for (const thread of regeneratableTitleThreads) {
          const result = await updateThreadMetadata({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, regenerateTitle: true },
          });
          if (result._tag === "Success") continue;
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not regenerate chat titles",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
          }
          return;
        }
        clearSelection();
        return;
      }
      if (clicked.value === "settle") {
        settleThreads(
          actionTargets.map((thread) =>
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
          ),
        );
        clearSelection();
        return;
      }
      if (clicked.value === "mark-unread") {
        for (const threadRef of canMarkUnread) markThreadUnread(threadRef);
        clearSelection();
        return;
      }
      if (clicked.value !== "delete") return;
      if (confirmThreadDelete) {
        const confirmed = await settlePromise(() =>
          api.dialogs.confirm(
            chatsDeletionQuestion(
              count,
              threadKeys.flatMap((threadKey) => threadByKeyRef.current.get(threadKey) ?? []),
            ),
            { variant: "destructive" },
          ),
        );
        if (confirmed._tag === "Failure" || !confirmed.value) return;
      }
      if (
        !checkThreadOperations(
          threadKeys.flatMap((threadKey) => {
            const thread = readSelected(threadKey);
            return thread ? [thread] : [];
          }),
        )
      )
        return;
      const { deletedThreadKeys, firstFailure } = await deleteSelectedThreadEntries({
        entries: threadKeys.map((threadKey) => ({ threadKey })),
        delete: async ({ threadKey }, deletedThreadKeys) => {
          const thread = readSelected(threadKey);
          if (!thread) return null;
          return deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
            deletedThreadKeys,
            leavingThreadKeys: new Set(threadKeys),
          });
        },
      });
      if (firstFailure !== null) {
        const firstError = squashAtomCommandFailure(firstFailure);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not delete chats",
            description: firstError instanceof Error ? firstError.message : "An error occurred.",
          }),
        );
      }
      removeFromSelection(
        getThreadKeysToDeselectAfterDelete(selectedThreadKeys, deletedThreadKeys, (threadKey) => {
          const threadRef = parseScopedThreadKey(threadKey);
          return threadRef !== null && readThreadShell(threadRef) !== null;
        }),
      );
    },
  );

  const handleDraftContextMenu = useStableCallback(
    (draftId: DraftId, position: { x: number; y: number }) => {
      void (async () => {
        const api = readLocalApi();
        const session = useComposerDraftStore.getState().getDraftSession(draftId);
        if (!api || !session || session.promotedTo) return;
        const projectGroup = projectGroupsRef.current.find((group) =>
          group.memberProjectRefs.some(
            (ref) =>
              ref.environmentId === session.environmentId && ref.projectId === session.projectId,
          ),
        );
        const workspacePath =
          session.worktreePath ??
          projectByKey.get(`${session.environmentId}:${session.projectId}`)?.workspaceRoot;
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            buildDraftActionMenuItems({
              hasPath: Boolean(workspacePath),
              hasBranch: Boolean(session.branch),
              hasProject: projectGroup != null,
            }),
            position,
          ),
        );
        if (clicked._tag === "Failure") return;
        switch (clicked.value) {
          case "project-settings":
            if (projectGroup)
              openProjectSettings(projectGroup, {
                environmentId: session.environmentId,
                projectId: session.projectId,
              });
            return;
          case "copy-path":
            if (workspacePath) void copyNavigationName("Path", workspacePath);
            return;
          case "copy-branch":
            if (session.branch) void copyNavigationName("Branch", session.branch);
            return;
          case "discard": {
            // The menu can stay open while the draft sends; discarding a
            // promoting draft would strand the send.
            const current = useComposerDraftStore.getState().getDraftSession(draftId);
            if (current && !current.promotedTo) discardComposerDraft(draftId);
            return;
          }
        }
      })();
    },
  );

  const handleThreadContextMenu = useStableCallback(
    (threadRef: ScopedThreadRef, position: { x: number; y: number }) => {
      void (async () => {
        const api = readLocalApi();
        if (!api) return;
        const threadKey = scopedThreadKey(threadRef);
        const selectionState = useThreadSelectionStore.getState();
        if (selectionState.hasSelection() && selectionState.selectedThreadKeys.has(threadKey)) {
          await handleMultiSelectContextMenu(position);
          return;
        }
        const thread = findRowThread(threadKey);
        if (!thread) return;
        // As in its row: an archived chat is neither settled, snoozed nor pinned.
        const isArchived = thread.archivedAt !== null;
        const threadWorkspacePath =
          thread.worktreePath ??
          projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.workspaceRoot ??
          null;
        // Environments without the settlement capability get no lifecycle
        // items at all.
        const supportsSettlement =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
          true;
        const supportsSnooze =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true;
        const supportsPinning =
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadPinning === true;
        const supportsAutoSettleOptOut =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadAutoSettleOptOut === true;
        const supportsTitleRegeneration =
          serverConfigs.get(thread.environmentId)?.environment.capabilities
            .threadTitleRegeneration === true;
        const isRegeneratingTitle = thread.titleRegeneration != null;
        const isOnSettledShelf = supportsSettlement && isChatOnSettledShelf(thread);
        const isSettled =
          isOnSettledShelf || (supportsSettlement && thread.settledOverride === "settled");
        const isSnoozed = snoozedThreadKeysRef.current.has(threadKey);
        const isPinned = thread.pinnedAt != null;
        // Presets resolve at menu-open time (same as the popover).
        const snoozePresets = resolveSnoozePresets(new Date(), timestampFormat);
        const threadProjectGroup =
          projectGroupsRef.current.find((project) =>
            project.memberProjectRefs.some(
              (projectRef) =>
                projectRef.environmentId === thread.environmentId &&
                projectRef.projectId === thread.projectId,
            ),
          ) ?? null;
        const { unread } = chatReadTargets([thread], discordMode);
        const actionItems = buildThreadActionMenuItems({
          isUnread: unread.length > 0,
          canExport: serverConfigs.get(threadRef.environmentId)?.saveFiles === true,
          canOperate: readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope),
          operateRefusal: readOperateRefusal(threadRef.environmentId),
          branch: thread.branch ? privateLabel("Branch", thread.branch, thread.branch) : null,
          projectFilter: null,
          hasProject: projectDisplayNameByKeyRef.current.has(
            `${thread.environmentId}:${thread.projectId}`,
          ),
          isPinned,
          isSettled,
          isOnSettledShelf,
          autoSettleEnabled: thread.autoSettleDisabledAt == null,
          isSnoozed,
          isMuted: thread.notificationsMuted === true,
          canMessageSubagents: hasSubagentsToMessage(threadRef),
          isRegeneratingTitle,
          isRunning: !threadRuntimeCanArchive(thread.runtime),
          longRunningWork: thread.longRunningWork,
          pendingBackgroundTasks: thread.pendingBackgroundTasks,
          supports: {
            settlement: supportsSettlement && !isArchived,
            autoSettleOptOut: supportsAutoSettleOptOut && !isArchived,
            snooze: supportsSnooze && !isArchived,
            muting:
              thread.lineage.relationshipToParent !== "subagent" &&
              readEnvironmentSupportsNotificationMute(thread.environmentId),
            pinning: supportsPinning && !isArchived,
            titleRegeneration: supportsTitleRegeneration,
          },
          snoozePresets,
        }).filter((item) => !isArchived || item.id !== "archive");
        // "Move to tab" closes the group of actions that change where the chat sits.
        const tabItem = chatTabMenuFor([thread]);
        const renameAt = actionItems.findIndex((item) => item.id === "rename");
        const menuItems: ReadonlyArray<ContextMenuItem<ThreadActionMenuId | ChatTabMenuId>> =
          tabItem === null
            ? actionItems
            : renameAt === -1
              ? [...actionItems, tabItem]
              : [...actionItems.slice(0, renameAt), tabItem, ...actionItems.slice(renameAt)];
        const archiveAt = menuItems.findIndex((item) => item.id === "archive");
        // Link sits above Archive, with the header menu's words and conditions.
        const capabilities = serverConfigs.get(thread.environmentId)?.environment.capabilities;
        const supportsLink = capabilities?.threadLinks === true;
        const linkItems = threadLinkActionMenuItems({
          thread,
          supported: supportsLink,
          remoteSupported: supportsRemoteThreadLinks(capabilities ?? {}),
          permitted:
            supportsLink &&
            appAtomRegistry.get(
              serverEnvironment.threadLinksCommand.permissionAtom(thread.environmentId),
            ),
          localPeerLabel: (peerThreadId) => {
            const peer = readThreadShell(scopeThreadRef(thread.environmentId, peerThreadId));
            return peer === null ? null : privateLabel("Chat", peer.id, peer.title);
          },
        }) as unknown as ReadonlyArray<ContextMenuItem<LinkMenuItemId>>;
        const appearanceAndLinkItems = [
          ...(appAtomRegistry.get(
            threadEnvironment.setAppearance.permissionAtom(thread.environmentId),
          )
            ? [{ id: "change-look" as const, label: "Change look…", icon: "palette" }]
            : []),
          ...linkItems,
        ];
        const clicked = await settlePromise(() =>
          api.contextMenu.show<
            | ThreadActionMenuId
            | ChatTabMenuId
            | LinkMenuItemId
            | ChatWindowMenuId
            | "open-beside"
            | "change-look"
          >(
            [
              ...(routeThreadRef &&
              isSplittableChat(routeThreadRef) &&
              isSplittableChat(threadRef) &&
              scopedThreadKey(routeThreadRef) !== threadKey
                ? [{ id: "open-beside" as const, label: "Open beside", icon: "columns-2" }]
                : []),
              ...chatWindowMenuItems(),
              ...(archiveAt === -1
                ? [...menuItems, ...appearanceAndLinkItems]
                : [
                    ...menuItems.slice(0, archiveAt),
                    ...appearanceAndLinkItems,
                    ...menuItems.slice(archiveAt),
                  ]),
            ],
            position,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        if (clicked.value === CHAT_WINDOW_MENU_ID) return runChatWindowMenuItem(threadRef);
        if (clicked.value === "change-look") {
          setLookDialogFor(threadRef);
          return;
        }
        if (clicked.value === "open-beside") {
          await openBeside(threadRef);
          return;
        }
        const linkAction = parseThreadLinkActionId(clicked.value);
        if (linkAction?.action === "open") {
          const entry =
            linkAction.linkId === ""
              ? threadLinkEntries(thread).find((candidate) => candidate.kind === "local")
              : threadLinkEntryById(thread, linkAction.linkId);
          if (entry?.kind !== "local") return;
          const peerRef = { environmentId: thread.environmentId, threadId: entry.peerThreadId };
          // Side by side with this chat when both can split, otherwise just go to it.
          if (isSplittableChat(threadRef) && isSplittableChat(peerRef))
            await openBeside(peerRef, threadRef);
          else await navigateToThread(peerRef);
          return;
        }
        if (linkAction !== null) {
          // The grant can change while the native menu is open.
          if (
            !appAtomRegistry.get(
              serverEnvironment.threadLinksCommand.permissionAtom(thread.environmentId),
            )
          )
            return;
          if (linkAction.action === "link-chat") setLinkDialogFor(threadRef);
          else if (linkAction.action === "settings")
            setLinkSettingsFor({ threadRef, linkId: linkAction.linkId as CommandId });
          else {
            const entry =
              linkAction.linkId === ""
                ? threadLinkEntries(thread)[0]
                : threadLinkEntryById(thread, linkAction.linkId);
            if (entry !== undefined) unlinkChat(threadRef, entry.link.id);
          }
          return;
        }
        if (isChatTabMenuId(clicked.value)) {
          if (checkThreadOperations([thread])) {
            pickChatTabMenu([threadRef], clicked.value, thread.title);
          }
          return;
        }
        if (
          threadActionRequiresOperate(clicked.value as ThreadActionMenuId) &&
          !checkThreadOperations([thread])
        )
          return;
        if (clicked.value?.startsWith("snooze:")) {
          const preset =
            clicked.value === "snooze:custom"
              ? await requestCustomSnooze()
              : snoozePresets.find((candidate) => `snooze:${candidate.id}` === clicked.value);
          if (preset) attemptSnooze(threadRef, preset);
          return;
        }
        switch (clicked.value) {
          case "message-subagents":
            openBroadcast(threadRef);
            return;
          case "project-settings":
            if (threadProjectGroup)
              openProjectSettings(threadProjectGroup, {
                environmentId: threadRef.environmentId,
                projectId: thread.projectId,
              });
            return;
          case "new-thread-on-branch": {
            // Explicit branch carry-over: reuse the thread's worktree when it
            // has one, otherwise its branch on the local checkout.
            const result = await settlePromise(() =>
              handleNewThreadRef.current(scopeProjectRef(thread.environmentId, thread.projectId), {
                branch: thread.branch,
                worktreePath: thread.worktreePath,
                envMode: thread.worktreePath ? "worktree" : "local",
                startFromOrigin: false,
              }),
            );
            if (result._tag === "Failure") {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not create chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "settle":
            attemptSettle(threadRef);
            return;
          case "unsettle":
            attemptUnsettle(threadRef);
            return;
          case "unsnooze":
            attemptUnsnooze(threadRef);
            return;
          case "pin":
            attemptPin(threadRef);
            return;
          case "unpin":
            attemptUnpin(threadRef);
            return;
          case "auto-settle:enabled":
          case "auto-settle:disabled": {
            const result = await setThreadAutoSettle(
              threadRef,
              clicked.value === "auto-settle:enabled",
            );
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not update auto-settle",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "mute-notifications":
          case "unmute-notifications": {
            const mute = clicked.value === "mute-notifications";
            const result = await updateThreadMetadata({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, notificationsMuted: mute },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: mute ? "Could not mute notifications" : "Could not unmute notifications",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "rename":
            startThreadRename(threadRef, thread.title);
            return;
          case "regenerate-title": {
            if (isRegeneratingTitle) return;
            const result = await updateThreadMetadata({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, regenerateTitle: true },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not regenerate chat title",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
            return;
          }
          case "mark-read":
            await markChatsRead(unread);
            return;
          case "mark-unread":
            markThreadUnread(threadRef);
            return;
          case "copy-path":
            if (!threadWorkspacePath) {
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Path unavailable",
                  description: "This chat does not have a workspace path to copy.",
                }),
              );
              return;
            }
            void copyNavigationName("Path", threadWorkspacePath);
            return;
          case "copy-branch":
            if (thread.branch) {
              void copyNavigationName("Branch", thread.branch);
            }
            return;
          case "copy-thread-id":
            copyThreadIdToClipboard(thread.id, { threadId: thread.id });
            return;
          case "export-markdown":
          case "export-json":
            return exportChat(threadRef, clicked.value);
          case "archive": {
            if (confirmThreadArchive) {
              const confirmed = await settlePromise(() =>
                api.dialogs.confirm(
                  archiveActionLabel(
                    `Archive chat "${privateLabel("Chat", thread.id, thread.title)}"`,
                    thread,
                  ) + "?",
                ),
              );
              if (confirmed._tag === "Failure" || !confirmed.value) return;
            }
            let didArchive = false;
            const result = await archiveThread(threadRef, {
              stopsMonitors: monitorsToStop(thread),
              onArchived: () => {
                didArchive = true;
              },
            });
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: didArchive
                    ? "The chat was archived, but the next one could not be opened"
                    : "Could not archive chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
              return;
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
            const result = await deleteThread(threadRef);
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Could not delete chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
              return;
            }
            return;
          }
          default:
            return;
        }
      })();
    },
  );

  // Thread jump (cmd+1..9) and prev/next traversal reuse the same commands as
  // v1 — the keybinding layer is shared, only the ordered list differs.
  const routeTerminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef).terminalOpen
      : false,
  );
  const settingsJump = useSettingsJump();
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isCommandPaletteOpen()) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        matchCommand: (candidate) =>
          candidate === "thread.nextUnread" ||
          candidate === "thread.previousUnread" ||
          threadTraversalDirectionFromCommand(candidate) !== null ||
          threadJumpIndexFromCommand(candidate) !== null,
        readContext: () => ({
          terminalFocus: isTerminalFocused(),
          composerFocus: document.activeElement?.getAttribute("data-testid") === "composer-editor",
          terminalOpen: routeTerminalOpen,
          modelPickerOpen: isModelPickerOpen(),
          isWeb: !isElectron,
          isDesktop: isElectron,
        }),
      });
      // Looking for the picker searches the whole page, so not on every typed letter.
      if ((command === null && !event.altKey) || isModelPickerOpen()) return;
      const results =
        isShowingThreadResults && threadSearchResultKeys.length > 0 ? threadSearchResultKeys : null;
      const navigateToThreadKey = (targetThreadKey: string | null) => {
        if (!targetThreadKey) return false;
        if (results) {
          const match = threadSearchResults[results.indexOf(targetThreadKey)];
          if (match) {
            event.preventDefault();
            event.stopPropagation();
            selectThreadSearchResult(match);
            return true;
          }
        }
        const targetThread =
          threadByKey.get(targetThreadKey) ??
          attentionOrderedThreads.find(
            (thread) =>
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === targetThreadKey,
          );
        if (!targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const attentionDirection =
        command === "thread.nextUnread"
          ? "next"
          : command === "thread.previousUnread"
            ? "previous"
            : null;
      if (attentionDirection !== null) {
        const now = Date.now();
        const candidates = new Set(
          attentionOrderedThreads
            .filter((thread) => {
              const visit =
                threadLastVisitedAtById[
                  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
                ];
              return (
                chatNeedsYou(thread, visit, now) || chatIsUnread(thread, visit, now, discordMode)
              );
            })
            .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
        );
        const target =
          (results &&
            nextAttentionThreadKey(
              results,
              candidates,
              sidebarActiveThreadKey,
              attentionDirection,
            )) ??
          nextAttentionThreadKey(
            attentionOrderedThreads.map((thread) =>
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
            ),
            candidates,
            routeThreadKey,
            attentionDirection,
          );
        if (target && discordMode) {
          const category = [...discordGroups.keys()].find((category) =>
            (discordGroups.get(category) ?? []).some(
              (thread) =>
                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === target,
            ),
          );
          if (category)
            setCollapsedDiscordCategories((categories) =>
              categories.filter((entry) => entry !== `${selectedChatTab}:${category}`),
            );
        }
        navigateToThreadKey(target);
        return;
      }
      const adjacent = (direction: "previous" | "next") => {
        if (results) {
          const match = resolveAdjacentThreadId({
            threadIds: results,
            currentThreadId:
              sidebarActiveThreadKey && results.includes(sidebarActiveThreadKey)
                ? sidebarActiveThreadKey
                : null,
            direction,
          });
          if (match) return match;
        }
        return resolveAdjacentThreadId({
          threadIds: orderedThreadKeys,
          currentThreadId: routeThreadKey,
          direction,
        });
      };
      if (
        discordMode &&
        event.altKey &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !isTerminalFocused() &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        // Alt+Up still edits a queued message while the composer has focus.
        if (command === "thread.editQueuedMessage") return;
        navigateToThreadKey(adjacent(event.key === "ArrowUp" ? "previous" : "next"));
        return;
      }
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToThreadKey(adjacent(traversalDirection));
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToThreadKey((results ?? orderedThreadKeys)[jumpIndex] ?? null);
    };
    settingsJump?.(onWindowKeyDown);
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    settingsJump,
    keybindings,
    navigateToThread,
    isShowingThreadResults,
    selectThreadSearchResult,
    sidebarActiveThreadKey,
    threadSearchResultKeys,
    threadSearchResults,
    orderedThreadKeys,
    attentionOrderedThreads,
    discordGroups,
    selectedChatTab,
    setCollapsedDiscordCategories,
    threadLastVisitedAtById,
    discordMode,
    routeTerminalOpen,
    routeThreadKey,
    threadByKey,
  ]);

  const preferredNewChatProject = projects.find(
    (project) => project.environmentId === preferredNewChatEnvironmentId && !project.isScratch,
  );

  // New chat starts without a project, like Claude Code and Codex. Shift+click
  // starts in the current thread's project instead, and environments without
  // a scratch folder fall back to the project picker.
  const handleNewThreadClick = useCallback(
    (event?: ReactMouseEvent) => {
      if (isMobile) setOpenMobile(false);
      const inCurrentProject = event?.shiftKey ?? false;
      const scratchTargetEnvironmentId = inCurrentProject
        ? null
        : newChatScratchEnvironmentId(
            selectedMachine?.id ??
              newThreadContext.activeThread?.environmentId ??
              newThreadContext.activeDraftThread?.environmentId ??
              primaryEnvironmentId,
          );
      if (scratchTargetEnvironmentId !== null) {
        void startScratchThread(scratchTargetEnvironmentId);
        return;
      }
      if (!inCurrentProject && preferredNewChatProject) {
        void newThreadContext.handleNewThread(
          scopeProjectRef(preferredNewChatProject.environmentId, preferredNewChatProject.id),
        );
        return;
      }
      if (shouldCreateNewThreadInCurrentProject(inCurrentProject, projectGroups.length)) {
        void startNewThreadFromContext({
          activeDraftThread: newThreadContext.activeDraftThread,
          activeThread: newThreadContext.activeThread ?? undefined,
          defaultProjectRef: newThreadContext.defaultProjectRef,
          handleNewThread: newThreadContext.handleNewThread,
        });
        return;
      }
      openCommandPalette({ open: "new-thread-in" });
    },
    [
      isMobile,
      newThreadContext,
      primaryEnvironmentId,
      projectGroups.length,
      newChatScratchEnvironmentId,
      preferredNewChatProject,
      selectedMachine,
      setOpenMobile,
      startScratchThread,
    ],
  );
  const newThreadShortcutLabel = shortcutLabelForCommand(keybindings, "chat.new");
  // Until every environment's chat list has arrived, an empty list means
  // "not loaded yet", not "no chats".
  const shellsBootstrapped = useAllEnvironmentShellsBootstrapped();
  // One row for every list: the All list, and the filter and search results (as options).
  // An archived result is a compact row with no settle or snooze.
  // Whatever changes while agents work comes in as `facts`, or every row would redraw with it.
  const renderThreadRowInner: RenderThreadRow = (
    thread,
    section,
    facts,
    sortable,
    box,
    searchOption,
  ) => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    // Settled and snoozed are the ONLY things that collapse a
    // row: every other thread is a full card. Density comes
    // from users (or the auto rules) actually parking work,
    // not from the sidebar second-guessing what still matters.
    // Working rows stay cards so their live status shows.
    const isCard = section === "active" || section === "pinned" || section === "working";
    const rowVariant = discordMode ? "discord" : box ? "box" : isCard ? "card" : "slim";
    const workFacts =
      section === "pinned" || section === "active"
        ? longRunningFactsForShell({
            hasPendingApprovals: thread.hasPendingApprovals,
            hasPendingUserInput: thread.hasPendingUserInput,
            pendingSubagentRequest: thread.pendingSubagentRequest ?? null,
            runtimeStatus: thread.runtime?.status ?? null,
            workingStartedAt: resolveWorkingStartedAt(thread),
            pendingBackgroundTasks: thread.pendingBackgroundTasks,
            longRunningWork: thread.longRunningWork,
            nextScheduledRunAt: thread.nextScheduledRunAt,
            nowMs: nowMinute,
          })
        : null;
    return (
      <SidebarThreadRow
        prefetch={prefetch}
        threadPrefetch={threadPrefetch}
        box={box}
        paint={
          box || !showsRowPictures ? undefined : sidebarThreadPainting(thread, facts.presentation)
        }
        aura={box ? undefined : rowAuraBase(thread, facts.presentation)}
        // Fade between card and compact rows while the outer
        // sortable wrapper keeps its identity during a drag.
        key={`${threadKey}:${rowVariant}`}
        thread={thread}
        // Pinned and main-list chats say what they have out
        // (monitors, subagents, a next run) under their title.
        waitingStatus={workFacts !== null ? pinnedWaitingLine(workFacts) : null}
        variant={rowVariant}
        // Snoozed rows wake, settled rows un-settle, and cards settle.
        variantAction={
          section === "snoozed"
            ? "unsnooze"
            : section === "settled" || section === "archived"
              ? "unsettle"
              : "settle"
        }
        settlementSupported={
          section !== "archived" &&
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSettlement ===
            true
        }
        snoozeSupported={
          section !== "archived" &&
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadSnooze === true
        }
        pinningSupported={
          serverConfigs.get(thread.environmentId)?.environment.capabilities.threadPinning === true
        }
        isPinned={thread.pinnedAt != null}
        isPending={pendingActions.has(threadKey)}
        sortable={sortable}
        dropVerb={
          dragState?.activeKey === threadKey
            ? resolveSidebarDropVerb(dragState.activeSection, dragTargetSection)
            : null
        }
        dragOverPinned={dragState?.activeKey === threadKey && dragTargetSection === "pinned"}
        sweepAction={actionSweep?.keys.has(threadKey) ? actionSweep.action : null}
        snoozeWakeLabelText={facts.snoozeWakeLabelText}
        wokeAt={facts.wokeAt}
        isActive={facts.isActive}
        isOpen={facts.isOpen}
        isSplitSecondary={facts.isSplitSecondary}
        readOpensPullRequestsInRightPanel={readOpensPullRequestsInRightPanel}
        jumpLabel={searchOption ? null : facts.jumpLabel}
        currentEnvironmentId={primaryEnvironmentId}
        environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
        environmentMachine={environmentMachineById.get(thread.environmentId) ?? "server"}
        scratchMachineLabel={scratchMachineLabelFor(thread)}
        project={projectByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null}
        projectDisplayName={
          projectDisplayNameByKey.get(`${thread.environmentId}:${thread.projectId}`)?.displayName ??
          null
        }
        providerEntryByInstanceId={
          providerEntriesByEnvironment.get(thread.environmentId) ?? EMPTY_PROVIDER_ENTRIES
        }
        timestampFormat={timestampFormat}
        onThreadClick={handleThreadClick}
        onThreadActivate={navigateToThread}
        onStartRename={startThreadRename}
        onRenameTitleChange={setRenamingTitle}
        onCommitRename={commitThreadRename}
        onCancelRename={cancelThreadRename}
        isRenaming={renamingThreadKey === threadKey}
        renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
        onContextMenu={handleThreadContextMenu}
        onSettle={attemptSettle}
        onActionSweepStart={startActionSweep}
        onUnsettle={attemptUnsettle}
        onSnooze={attemptSnooze}
        onUnsnooze={attemptUnsnooze}
        onUnpin={attemptUnpin}
        onAcknowledgeWoke={acknowledgeWoke}
        onFileDropThreads={handleThreadFileDrop}
        changeRequestSnapshot={changeRequestSnapshotByKey.get(threadKey) ?? null}
        onChangeRequestSnapshot={setThreadChangeRequestSnapshot}
        searchOption={searchOption}
      />
    );
  };
  const rowFacts = (
    thread: EnvironmentThreadShell,
    section: SidebarSection | "archived",
  ): SidebarRowFacts => {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    return {
      isActive: sidebarActiveThreadKey === threadKey,
      isOpen: routeThreadKey === threadKey,
      isSplitSecondary: splitSecondaryThreadKey === threadKey,
      presentation: boxPresentations.get(threadKey),
      jumpLabel: showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null,
      // All sections: a woken thread can classify straight
      // into the settled tail (PR merged while snoozed), and
      // the wake signal must survive the trip. Still-snoozed
      // rows resolve to null on their own.
      wokeAt: threadWokeAt(thread, { now: snoozeNow }),
      snoozeWakeLabelText:
        section === "snoozed" && thread.snoozedUntil != null
          ? snoozeWakeLabel(thread.snoozedUntil, {
              now: new Date().toISOString(),
            })
          : null,
    };
  };
  return (
    <div className={discordMode ? "dc-shell" : "contents"} data-electron={isElectron}>
      <ThreadJumpHintKeys
        terminalOpen={routeTerminalOpen}
        onShouldShowChange={updateThreadJumpHintsVisibility}
      />
      {discordMode && chatListTabsEnabled ? (
        <DiscordServerRail
          servers={discordServerViews}
          selected={selectedChatTab}
          onSelect={(key) => {
            setChatTabSelection(key);
            if (key !== CLAUDE_RC_TAB) setMachineSelection("all");
          }}
          home={{
            unread: threads.some((thread) => threadIsUnread(thread, threadLastVisitedAtById)),
            needsYou: [...machineAttentionCounts(threads, threadLastVisitedAtById).values()].reduce(
              (total, count) => total + count,
              0,
            ),
          }}
          onCreate={() => setDiscordServerSettings({ tab: null })}
          onContextMenu={(tab, position) => void handleChatTabContextMenu(tab, position)}
          dropTarget={chatTabDropTarget}
          ref={chatTabStripRef}
          canCreate={[...serverConfigs].some(
            ([id, config]) =>
              config.chatTabs !== undefined &&
              readEnvironmentScope(id, AuthOrchestrationOperateScope),
          )}
        />
      ) : null}
      {discordMode && discordServerSettings ? (
        <DiscordServerSettings
          key={discordServerSettings.tab?.key ?? "new-server"}
          tab={discordServerSettings.tab}
          initialName={discordServerSettings.suggestedName}
          onClose={() => setDiscordServerSettings(null)}
          onSave={async (name, icon) => {
            const tab = discordServerSettings.tab;
            const currentName = discordServerSettings.committedName ?? tab?.name ?? null;
            const currentKey = currentName === null ? null : chatTabKey(currentName);
            if (
              chatTabViews.some(
                (other) => other.key === chatTabKey(name) && other.key !== currentKey,
              )
            ) {
              return "A server with that name already exists.";
            }
            const environments = tab
              ? chatTabEnvironments(tab)
              : [...serverConfigs.keys()].filter(
                  (id) =>
                    serverConfigs.get(id)?.chatTabs !== undefined &&
                    readEnvironmentScope(id, AuthOrchestrationOperateScope) &&
                    presentationById.get(id)?.connection.phase === "connected",
                );
            if (environments.length === 0) {
              return "Connect to a computer first.";
            }
            if (currentName === null || currentName !== name) {
              const saved = await sendChatTabsCommand(
                environments,
                currentName !== null
                  ? { action: "rename", tab: currentName, to: name }
                  : { action: "create", tab: name },
              );
              if (!saved) return false;
              setDiscordServerSettings((current) =>
                current ? { ...current, committedName: name } : current,
              );
            }
            setChatTabSelection(chatTabKey(name));
            if (
              icon !== undefined &&
              !(await sendChatTabsCommand(
                environments.filter((id) => serverConfigs.get(id)?.chatTabs !== undefined),
                { action: "set-icon", tab: name, icon },
              ))
            )
              return false;
            return (
              tab !== null ||
              discordServerSettings.threads === undefined ||
              (await moveChatsToTab(discordServerSettings.threads, name))
            );
          }}
        />
      ) : null}
      <div className={discordMode ? "dc-channel-column" : "contents"}>
        <ThreadContextDragGhost />
        {linkDialogFor ? (
          <LinkChatDialogFor threadRef={linkDialogFor} onClose={() => setLinkDialogFor(null)} />
        ) : null}
        {lookDialogFor ? (
          <ChatLookDialogFor threadRef={lookDialogFor} onClose={() => setLookDialogFor(null)} />
        ) : null}
        {linkSettingsFor ? (
          <RemoteLinkSettingsDialog
            environmentId={linkSettingsFor.threadRef.environmentId}
            threadId={linkSettingsFor.threadRef.threadId}
            linkId={linkSettingsFor.linkId}
            open
            onOpenChange={(open) => {
              if (!open) setLinkSettingsFor(null);
            }}
          />
        ) : null}
        {discordMode ? (
          <DiscordMachineHeader
            server={selectedDiscordServer}
            terminal={showingTerminalSessions}
            onSettings={() => selectedDiscordServer && editChatTab(selectedDiscordServer)}
          />
        ) : (
          <SidebarChromeHeader isElectron={isElectron} />
        )}
        <SidebarContent
          className="min-h-full"
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") {
              orderHoldRef.current?.beginPointer();
            }
          }}
          onPointerOver={(event) => {
            lastPointerOverListRef.current = event.nativeEvent;
          }}
          onPointerLeave={() => {
            orderHoldRef.current?.endPointer();
          }}
          onPointerCancel={() => {
            orderHoldRef.current?.forceRelease();
          }}
          onWheel={() => {
            revealOpened.current = null;
            orderHoldRef.current?.markScroll();
          }}
          onTouchStart={() => {
            revealOpened.current = null;
            orderHoldRef.current?.markScroll();
          }}
          onTouchMove={() => {
            revealOpened.current = null;
            orderHoldRef.current?.markScroll();
          }}
          fixedHeader={
            // Lifted above the stage backdrop, whose fade bleeds below the
            // header and would otherwise paint across the search row's outline.
            <SidebarGroup className="z-[1]">
              <SidebarThreadHeader
                onNewThread={handleNewThreadClick}
                newThreadShortcutLabel={newThreadShortcutLabel}
                searchInputRef={threadSearchInputRef}
                showSearchHistory={!showingTerminalSessions && !privacy}
                searchLabel={showingTerminalSessions ? "Search remote sessions" : "Search chats"}
                searchQuery={showingTerminalSessions ? terminalQuery : threadSearchQuery}
                onSearchQueryChange={(value) => {
                  if (showingTerminalSessions) setTerminalQuery(value);
                  else {
                    setThreadSearchQuery(value);
                    setActiveSearchResultKey(null);
                    setSearchVisibleCount(SESSION_LIST_INITIAL_COUNT);
                  }
                }}
                onSearchKeyDown={(event) => {
                  if (!showingTerminalSessions) handleThreadSearchKeyDown(event);
                }}
                isSearching={
                  showingTerminalSessions ? terminalQuery.trim().length > 0 : isShowingThreadResults
                }
                searchResultCount={showingTerminalSessions ? 0 : threadSearchResults.length}
                activeSearchResultIndex={activeSearchResultIndex}
                onClearSearch={
                  showingTerminalSessions ? () => setTerminalQuery("") : clearThreadSearch
                }
              />
              {!(discordMode && showingTerminalSessions) || showMachineFilter ? (
                <div
                  role="group"
                  aria-label="Filter chats"
                  // On the chat rows' own inset. The machine menu ends the row, so the two
                  // filters read as one control. It stays while remote sessions show, so
                  // the nav under it never moves; a filter brings the chats back. At the default
                  // width it closes up, so a first count cannot push the menu to a second row.
                  className="@container flex min-w-0 flex-wrap items-center gap-y-0.5 pt-2"
                >
                  {(discordMode && showingTerminalSessions
                    ? []
                    : ([
                        { id: "all", label: "All", count: null, hint: "All chats" },
                        {
                          id: "unread",
                          label: "Unread",
                          count: quickFilterResult.unreadCount,
                          hint: "Chats with unread replies",
                        },
                        {
                          id: "needs-you",
                          label: "Needs you",
                          count: quickFilterResult.needsYouCount,
                          hint: "Approvals, questions, plans and errors you have not opened yet",
                        },
                      ] as const)
                  ).map((filter) => (
                    <button
                      key={filter.id}
                      type="button"
                      aria-pressed={!showingTerminalSessions && quickFilter === filter.id}
                      aria-description={filter.hint}
                      onClick={() => {
                        if (showingTerminalSessions) setRemoteSessionsClosedAt(terminalPathname);
                        setQuickFilter(filter.id);
                        setActiveSearchResultKey(null);
                        setSearchVisibleCount(SESSION_LIST_INITIAL_COUNT);
                        threadSearchInputRef.current?.focus();
                      }}
                      className={cn(
                        "inline-flex min-h-6 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md me-0.5 px-2 @max-[17rem]:me-0 @max-[17rem]:px-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
                        !showingTerminalSessions && quickFilter === filter.id
                          ? "bg-sidebar-row-active text-sidebar-foreground"
                          : "text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                      )}
                    >
                      {filter.label}
                      {/* A zero count is noise on every screen; the label alone says "none". */}
                      {filter.count !== null && filter.count > 0 ? (
                        <span className="tabular-nums opacity-80">{filter.count}</span>
                      ) : null}
                    </button>
                  ))}
                  {showMachineFilter ? (
                    <MachineFilterMenu
                      machines={machines.filter((machine) => machineFilterIds.has(machine.id))}
                      selected={selectedMachineId}
                      onSelect={setMachineSelection}
                      className="ml-auto @max-[17rem]:px-1"
                    />
                  ) : null}
                </div>
              ) : null}
              {sidebarLayout === "boxes" || discordMode ? <SidebarBoardLink /> : null}
              {discordMode ? (
                <>
                  <SidebarOverviewLink />
                  <SidebarNotesLink />
                  <SidebarWorkflowsLink />
                </>
              ) : (
                <SidebarQuickLinks />
              )}
              {!showingTerminalSessions && !discordMode ? <SidebarBotsGroup /> : null}
              {!discordMode ? (
                // Only named tabs make a strip worth a row: All alone is the plain list.
                <Collapsible open={chatTabStripShown}>
                  <CollapsiblePanel inert={!chatTabStripShown}>
                    <div className="mt-1.5 border-t border-sidebar-border/60 pt-1">
                      <SidebarChatTabs
                        ref={chatTabStripRef}
                        enabled={chatTabStripShown}
                        tabs={chatTabViews}
                        selected={selectedChatTab}
                        dropTarget={chatTabDropTarget}
                        renaming={renamingChatTab}
                        creatingTabName={pendingNewChatTab?.suggestedName ?? null}
                        onSelect={setChatTabSelection}
                        onContextMenu={(tab, position) =>
                          void handleChatTabContextMenu(tab, position)
                        }
                        onRename={renameChatTab}
                        onRenameEnd={() => setRenamingChatTab(null)}
                        onCreateTab={confirmPendingNewChatTab}
                        onCreateTabCancel={cancelPendingNewChatTab}
                      />
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}
            </SidebarGroup>
          }
        >
          <SidebarGroup className="flex-1" role="presentation">
            {showingTerminalSessions ? (
              <TerminalSessionList
                key={terminalEnvironmentId}
                environmentId={terminalEnvironmentId}
                label={terminalMachine?.label ?? "Computer"}
                query={terminalQuery}
                connected={terminalMachine?.connected ?? false}
                connecting={terminalMachine?.connecting ?? false}
                configLoaded={terminalConfig !== undefined}
                claudeRemoteControl={terminalConfig?.environment.capabilities.claudeRemoteControl}
                starting={primaryPending}
              />
            ) : isShowingThreadResults ? (
              threadSearchResults.length > 0 ? (
                <TooltipProvider
                  key="sidebar-thread-search-tooltips"
                  delay={700}
                  closeDelay={0}
                  timeout={0}
                >
                  {finishedFilter ? (
                    <p
                      role="status"
                      className="py-2 text-center text-xs text-sidebar-muted-foreground"
                    >
                      All done here
                    </p>
                  ) : null}
                  <ul
                    id="sidebar-thread-search-results"
                    onMouseLeave={() => setHeldSearchOrder(null)}
                    role="listbox"
                    aria-label={quickFilter === "all" ? "Chat search results" : "Filtered chats"}
                    className="flex flex-col gap-px"
                  >
                    {visibleThreadSearchResults.map((thread, index) => {
                      // A filter keeps the list's Pinned and Chats heads, and drops the
                      // head of a section it leaves empty.
                      const pinned = "id" in thread && thread.pinnedAt != null;
                      const previous = visibleThreadSearchResults[index - 1];
                      const previousPinned =
                        previous !== undefined && "id" in previous && previous.pinnedAt != null;
                      const head =
                        !filterShowsSectionHeads || (index > 0 && pinned === previousPinned)
                          ? null
                          : pinned
                            ? "Pinned"
                            : "Chats";
                      const result = (() => {
                        if (!("id" in thread)) {
                          const title = privacy
                            ? privateLabel("Chat", thread.threadId, "")
                            : thread.title
                              ? displayThreadTitle(thread.title)
                              : "Untitled chat";
                          return (
                            <li key={threadSearchMatchKey(thread)}>
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      role="option"
                                      tabIndex={-1}
                                      onPointerDown={(event) => event.preventDefault()}
                                      id={`sidebar-thread-search-result-${index}`}
                                      aria-selected={activeSearchResultIndex === index}
                                      aria-posinset={index + 1}
                                      aria-setsize={threadSearchResults.length}
                                      // The shape of a chat row: picture, title, one quiet line.
                                      className={cn(
                                        "flex min-h-13 w-full cursor-pointer items-center gap-2.5 rounded-lg py-2 ps-2 pe-2.5 text-left hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                                        activeSearchResultIndex === index && "bg-sidebar-row-hover",
                                      )}
                                      onFocus={() => highlightSearchResult(index)}
                                      // Not on enter: the arrow keys scroll rows under a resting pointer.
                                      onMouseMove={() => highlightSearchResult(index)}
                                      onKeyDown={handleThreadSearchKeyDown}
                                      onClick={() => selectThreadSearchResult(thread)}
                                    />
                                  }
                                >
                                  {showsRowPictures ? (
                                    <span
                                      aria-hidden
                                      className="flex size-8 shrink-0 items-center justify-center text-muted-foreground"
                                    >
                                      {thread.archived ? (
                                        <ArchiveIcon className="size-4.5" />
                                      ) : (
                                        <MessageSquareIcon className="size-4.5" />
                                      )}
                                    </span>
                                  ) : null}
                                  <span className="flex min-w-0 flex-1 flex-col">
                                    <span className="line-clamp-1 text-sm break-all">
                                      {privacy ? (
                                        title
                                      ) : (
                                        <HighlightedSearchText
                                          text={title}
                                          query={threadSearchQuery}
                                          correction={thread.titleCorrection}
                                        />
                                      )}
                                    </span>
                                    <span className="truncate text-xs text-muted-foreground">
                                      <ThreadSearchMatchDetails
                                        match={thread}
                                        computer={
                                          showsRowComputer && !privacy
                                            ? environmentLabelById.get(thread.environmentId)
                                            : undefined
                                        }
                                      />
                                    </span>
                                    {!privacy && (
                                      <ThreadSearchMatchExcerpt
                                        match={{ ...thread, query: threadSearch.query }}
                                      />
                                    )}
                                  </span>
                                </TooltipTrigger>
                                <TooltipPopup side="right" className="max-w-72">
                                  {title}
                                </TooltipPopup>
                              </Tooltip>
                            </li>
                          );
                        }
                        const threadKey = scopedThreadKey(
                          scopeThreadRef(thread.environmentId, thread.id),
                        );
                        const section = resultSectionByKey.get(threadKey) ?? "archived";
                        return (
                          <SearchResultRow
                            key={threadKey}
                            thread={thread}
                            section={section}
                            index={index}
                            count={threadSearchResults.length}
                            highlighted={activeSearchResultIndex === index}
                            query={threadSearchQuery}
                            match={
                              threadSearchMatchByKey.get(
                                threadSearchMatchKey({
                                  environmentId: thread.environmentId,
                                  threadId: thread.id,
                                }),
                              ) ?? null
                            }
                            onHighlight={highlightSearchResult}
                            onSelect={selectThreadSearchResult}
                            onKeyDown={handleSearchResultRowKeyDown}
                            onRestoreFocus={restoreSearchResultFocus}
                            render={renderThreadRowInner}
                            {...rowFacts(thread, section)}
                          />
                        );
                      })();
                      return head === null
                        ? result
                        : [
                            <li
                              key={`head-${head}`}
                              role="presentation"
                              data-sidebar-section-head=""
                              className={cn(
                                "flex items-end px-2.5 pb-1.25 text-2xs font-semibold tracking-wide text-muted-foreground",
                                head === "Chats" && index > 0 ? "h-8.5" : "h-7",
                              )}
                            >
                              {head}
                            </li>,
                            result,
                          ];
                    })}
                  </ul>
                  {visibleThreadSearchResults.length < threadSearchResults.length ? (
                    <button
                      type="button"
                      aria-controls="sidebar-thread-search-results"
                      onClick={() =>
                        setSearchVisibleCount((count) => count + SESSION_LIST_PAGE_COUNT)
                      }
                      className="mt-0.5 flex h-9 w-full shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-sidebar-muted-foreground outline-none transition-[background-color,color,scale] duration-120 ease-out motion-reduce:transition-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground active:scale-[0.99] active:bg-sidebar-row-active motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-75" />
                      <span className="truncate">
                        Show{" "}
                        {Math.min(
                          threadSearchResults.length - visibleThreadSearchResults.length,
                          SESSION_LIST_PAGE_COUNT,
                        )}{" "}
                        more
                      </span>
                    </button>
                  ) : null}
                </TooltipProvider>
              ) : (
                <div className="flex flex-col items-center gap-2 px-2 py-6">
                  <p role="status" className="text-center text-xs text-sidebar-muted-foreground">
                    {finishedFilter
                      ? "All done here"
                      : isSearchingThreads
                        ? (threadSearchNotice(
                            threadSearch,
                            search.computers.map(({ environmentId, label, connection }) => ({
                              label: privateLabel("Computer", environmentId, label),
                              phase: connection.phase,
                            })),
                          ) ??
                          (threadSearch.pagination ? "No matching chats yet" : "No matching chats"))
                        : quickFilter === "unread"
                          ? "You're all caught up"
                          : quickFilter === "needs-you"
                            ? "No chats need you right now"
                            : "No chats found"}
                  </p>
                  {/* An empty filter is a dead end for the mouse; offer the way back. */}
                  {quickFilter !== "all" && !isSearchingThreads ? (
                    <button
                      type="button"
                      onClick={() => {
                        setQuickFilter("all");
                        setActiveSearchResultKey(null);
                        setSearchVisibleCount(SESSION_LIST_INITIAL_COUNT);
                      }}
                      className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none"
                    >
                      Show all chats
                    </button>
                  ) : null}
                </div>
              )
            ) : null}
            {!showingTerminalSessions &&
            isSearchingThreads &&
            visibleThreadSearchResults.length === threadSearchResults.length ? (
              <ThreadSearchMoreButton pagination={threadSearch.pagination} />
            ) : null}
            {!showingTerminalSessions && !isShowingThreadResults ? (
              <TooltipProvider
                key="sidebar-thread-tooltips"
                // Chat cards open only on a row the pointer rests on, not on every row it
                // passes on the way to a click, and one card never hands off to the next.
                delay={700}
                closeDelay={0}
                timeout={0}
              >
                <DndContext
                  sensors={dndSensors}
                  autoScroll={isContextDrag ? false : SIDEBAR_AUTO_SCROLL}
                  collisionDetection={dndCollisionDetection}
                  modifiers={[
                    restrictToVerticalAxis,
                    restrictBelowPins,
                    restrictToFirstScrollableAncestor,
                  ]}
                  onDragStart={handleThreadDragStart}
                  onDragOver={handleThreadDragOver}
                  onDragEnd={handleThreadDragEnd}
                >
                  <SidebarDragLifecycle onUnmount={cancelThreadDrag} />
                  <SortableContext
                    items={sortableIds}
                    strategy={isDraggingThread ? sidebarSortingStrategy : rectSortingStrategy}
                  >
                    <ul
                      ref={attachListMotionRef}
                      // VoiceOver treats an exposed list as an interaction boundary,
                      // which hides its rows from ordinary linear navigation. A
                      // presentational list also makes its implicit listitems
                      // presentational while preserving every descendant control.
                      role="presentation"
                      className={cn(
                        !discordMode && sessionBoxes !== null
                          ? "relative grid grid-cols-[repeat(auto-fill,minmax(76px,1fr))] content-start gap-1.5"
                          : "relative flex flex-col gap-px",
                        sidebarListItems.length > 0 && "flex-1",
                        // An action sweep owns the pointer: rows it passes over
                        // neither show hover actions nor open tooltips, even
                        // controls that opt back in, like the Woke pill.
                        actionSweep !== null && "**:pointer-events-none",
                      )}
                    >
                      {(() => {
                        const renderThreadRow = (
                          thread: EnvironmentThreadShell,
                          section: SidebarSection,
                        ) => {
                          const threadKey = scopedThreadKey(
                            scopeThreadRef(thread.environmentId, thread.id),
                          );
                          return (
                            <SortableThreadRow
                              key={threadKey}
                              id={threadKey}
                              contextDrag={isContextDrag}
                              thread={thread}
                              section={section}
                              render={renderThreadRowInner}
                              {...rowFacts(thread, section)}
                              disabled={
                                renamingThreadKey === threadKey ||
                                section === "working" ||
                                !draggableThreadKeys.has(threadKey)
                              }
                              paused={optimisticDrop !== null || pendingActions.size > 0}
                            />
                          );
                        };
                        if (discordMode) {
                          const items: ReactNode[] = [
                            <SidebarDraftBlock
                              key="draft-sessions"
                              projectByKey={projectByKey}
                              projectDisplayNameByKey={projectDisplayNameByKey}
                              routeDraftId={routeDraftIdForRows}
                              onNavigateToDraft={navigateToDraft}
                              onDraftContextMenu={handleDraftContextMenu}
                            />,
                          ];
                          for (const [category, entries] of discordGroups) {
                            const collapseKey = `${selectedChatTab}:${category}`;
                            const collapsed = collapsedDiscordCategories.includes(collapseKey);
                            const groupStatus = collapsed
                              ? resolveCollapsedGroupStatus(
                                  entries,
                                  threadLastVisitedAtById,
                                  nowMinute,
                                )
                              : null;
                            items.push(
                              <li key={`dc-${category}`} className="dc-category">
                                <button
                                  type="button"
                                  aria-expanded={!collapsed}
                                  onClick={() =>
                                    setCollapsedDiscordCategories((categories) =>
                                      collapsed
                                        ? categories.filter((entry) => entry !== collapseKey)
                                        : [...categories, collapseKey],
                                    )
                                  }
                                >
                                  <ChevronRightIcon size={12} data-expanded={!collapsed} />
                                  <span>
                                    {machines.find((machine) => machine.id === category)?.label ??
                                      "Computer"}
                                  </span>
                                  {groupStatus ? (
                                    <span
                                      className={cn(
                                        "ml-auto shrink-0 text-2xs font-medium normal-case tracking-normal",
                                        groupStatus.className,
                                      )}
                                    >
                                      {groupStatus.label}
                                      <span className="sr-only">
                                        {`, ${entries.length} ${entries.length === 1 ? "chat" : "chats"}`}
                                      </span>
                                    </span>
                                  ) : (
                                    <small>{entries.length}</small>
                                  )}
                                </button>
                                <button
                                  type="button"
                                  aria-label={`New chat in ${machines.find((machine) => machine.id === category)?.label ?? "machine"}`}
                                  onClick={() => {
                                    const environmentId = scratchEnvironmentId(
                                      EnvironmentId.make(category),
                                    );
                                    if (environmentId !== null) {
                                      void startScratchThread(environmentId, {
                                        rememberComputer: true,
                                      });
                                    } else openCommandPalette({ open: "new-thread-in" });
                                  }}
                                >
                                  <PlusIcon size={15} />
                                </button>
                              </li>,
                            );
                            for (const thread of discordRows.get(category) ?? [])
                              items.push(
                                renderThreadRow(
                                  thread,
                                  discordSections.get(
                                    scopedThreadKey(
                                      scopeThreadRef(thread.environmentId, thread.id),
                                    ),
                                  ) ?? "active",
                                ),
                              );
                          }
                          if (hiddenSettledCount > 0)
                            items.push(
                              <li key="dc-more-settled" className="dc-more">
                                <button type="button" onClick={showMoreSettled}>
                                  Show more settled chats
                                </button>
                              </li>,
                            );
                          if (hiddenSessionCount > 0)
                            items.push(
                              <li key="dc-more" className="dc-more">
                                <button type="button" onClick={showMoreSessions}>
                                  Show {Math.min(hiddenSessionCount, SESSION_LIST_PAGE_COUNT)} more
                                  chats
                                </button>
                              </li>,
                            );
                          return items;
                        }
                        if (sessionBoxes !== null) {
                          const boxItems: ReactNode[] = [
                            <li key="draft-sessions" className="col-span-full list-none">
                              <ul className="flex flex-col gap-px">
                                <SidebarDraftBlock
                                  projectByKey={projectByKey}
                                  projectDisplayNameByKey={projectDisplayNameByKey}
                                  routeDraftId={routeDraftIdForRows}
                                  onNavigateToDraft={navigateToDraft}
                                  onDraftContextMenu={handleDraftContextMenu}
                                />
                              </ul>
                            </li>,
                          ];
                          const boxFor = (
                            thread: EnvironmentThreadShell,
                            section: SidebarSection,
                          ) =>
                            renderThreadRowInner(
                              thread,
                              section,
                              rowFacts(thread, section),
                              undefined,
                              sessionBoxes.byKey.get(
                                scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
                              ),
                            );
                          const heading = (key: string, label: string) => (
                            <li
                              key={key}
                              className="col-span-full list-none px-1 pt-2 text-2xs font-semibold text-sidebar-muted-foreground first:pt-0"
                            >
                              {label}
                            </li>
                          );
                          if (pinnedThreads.length > 0) {
                            boxItems.push(heading("box-pinned", "Pinned"));
                            for (const thread of pinnedThreads)
                              boxItems.push(boxFor(thread, "pinned"));
                          }
                          const working = sessionBoxes.groups.working;
                          const away = working.filter(({ thread }) =>
                            connectionWorkStatus(
                              presentationById.get(thread.environmentId)?.connection.phase,
                            ),
                          ).length;
                          const groupLabels = {
                            needsYou: "Needs you",
                            working: !away
                              ? "Working"
                              : away === working.length
                                ? "Away"
                                : "Working and away",
                            recent: "Recent",
                          } as const;
                          for (const group of ["needsYou", "working", "recent"] as const) {
                            const entries = sessionBoxes.groups[group];
                            if (entries.length === 0) continue;
                            boxItems.push(heading(`box-${group}`, groupLabels[group]));
                            for (const entry of entries) {
                              boxItems.push(
                                boxFor(entry.thread, group === "working" ? "working" : "active"),
                              );
                            }
                          }
                          if (hiddenSessionCount > 0) {
                            boxItems.push(
                              <li key="show-more-sessions" className="col-span-full list-none">
                                <button
                                  type="button"
                                  onClick={showMoreSessions}
                                  className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                >
                                  <PlusIcon aria-hidden className="size-4 shrink-0" />
                                  Show {Math.min(hiddenSessionCount, SESSION_LIST_PAGE_COUNT)} more
                                </button>
                              </li>,
                            );
                          }
                          const shelf = (
                            key: string,
                            label: string,
                            toggle: { expanded: boolean; onToggle: () => void },
                          ) => (
                            <li key={key} className="col-span-full mt-1 list-none">
                              <CollapsibleSectionHeader
                                onClick={toggle.onToggle}
                                expanded={toggle.expanded}
                                tone="muted"
                              >
                                {label}
                              </CollapsibleSectionHeader>
                            </li>
                          );
                          if (snoozedThreads.length > 0) {
                            boxItems.push(
                              shelf(
                                "box-snoozed",
                                snoozedShelfExpanded
                                  ? "Snoozed"
                                  : `Snoozed (${snoozedThreads.length})`,
                                { expanded: snoozedShelfExpanded, onToggle: toggleSnoozedShelf },
                              ),
                            );
                            for (const thread of visibleSnoozedThreads)
                              boxItems.push(boxFor(thread, "snoozed"));
                          }
                          if (settledThreads.length > 0) {
                            boxItems.push(
                              shelf(
                                "box-settled",
                                settledShelfExpanded
                                  ? "Settled"
                                  : `Settled (${settledThreads.length})`,
                                { expanded: settledShelfExpanded, onToggle: toggleSettledShelf },
                              ),
                            );
                            for (const thread of renderedSettledThreads)
                              boxItems.push(boxFor(thread, "settled"));
                          }
                          return boxItems;
                        }
                        const from = isContextDrag ? null : (dragState?.activeSection ?? null);
                        // Pinned chats and the rest get a small head each, only while
                        // something is pinned: then the section, not a mark, says pinned.
                        const showSectionHeads = pinnedThreads.length > 0;
                        const items: ReactNode[] = [
                          <SidebarDraftBlock
                            key="draft-sessions"
                            projectByKey={projectByKey}
                            projectDisplayNameByKey={projectDisplayNameByKey}
                            routeDraftId={routeDraftIdForRows}
                            onNavigateToDraft={navigateToDraft}
                            onDraftContextMenu={handleDraftContextMenu}
                          />,
                        ];
                        const lastActiveThread = visibleActiveThreads.at(-1);
                        const showMoreAfterKey =
                          hiddenSessionCount > 0 && lastActiveThread !== undefined
                            ? scopedThreadKey(
                                scopeThreadRef(lastActiveThread.environmentId, lastActiveThread.id),
                              )
                            : null;
                        // The list's free height sits above its bottom shelves, in one
                        // spacer that never takes room from a row.
                        let spareAdded = sessionBoxes !== null || discordMode;
                        const addSpare = () => {
                          if (spareAdded) return;
                          spareAdded = true;
                          items.push(
                            <li
                              key="list-spare"
                              {...{ [STATIC_ROW_ATTRIBUTE]: "" }}
                              className="relative min-h-0 flex-1 list-none"
                            />,
                          );
                        };
                        for (const item of sidebarListItems) {
                          if (item.kind === "thread") {
                            items.push(renderThreadRow(threadByKey.get(item.key)!, item.section));
                            if (item.key === showMoreAfterKey) {
                              items.push(
                                <li key="show-more-sessions" className="list-none">
                                  <button
                                    type="button"
                                    onClick={showMoreSessions}
                                    className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                                  >
                                    <PlusIcon aria-hidden className="size-4 shrink-0" />
                                    Show {Math.min(
                                      hiddenSessionCount,
                                      SESSION_LIST_PAGE_COUNT,
                                    )}{" "}
                                    more
                                  </button>
                                </li>,
                              );
                            }
                            continue;
                          }
                          switch (item.marker) {
                            case "pinned-header":
                              items.push(
                                <SidebarDragBoundary
                                  key="pinned-header"
                                  marker="pinned-header"
                                  label="Pinned"
                                  head={showSectionHeads ? "Pinned" : undefined}
                                  visible={from !== null}
                                  isDropTarget={dragTargetSection === "pinned"}
                                />,
                              );
                              break;
                            case "pinned-divider":
                              items.push(
                                <SidebarDragBoundary
                                  key="pinned-divider"
                                  marker="pinned-divider"
                                  label="Active"
                                  head={
                                    showSectionHeads && visibleActiveThreads.length > 0
                                      ? "Chats"
                                      : undefined
                                  }
                                  visible={from !== null}
                                  isDropTarget={dragTargetSection === "active"}
                                />,
                              );
                              break;
                            case "active-placeholder":
                              items.push(
                                <SidebarSectionPlaceholder
                                  key="active-placeholder"
                                  marker="active-placeholder"
                                  label="Active"
                                  showHint={
                                    from !== null &&
                                    (activeThreads.length === 0 ||
                                      (from === "active" &&
                                        activeThreads.length === 1 &&
                                        dragTargetSection !== null &&
                                        dragTargetSection !== "active"))
                                  }
                                  isDropTarget={dragTargetSection === "active"}
                                />,
                              );
                              break;
                            case "working-header":
                              addSpare();
                              items.push(
                                <SidebarSectionHeader
                                  key="working-shelf-header"
                                  marker="working-header"
                                  className="mt-auto"
                                  label="Working"
                                  count={workingThreads.length}
                                  toggle={{
                                    expanded: workingShelfExpanded,
                                    onToggle: toggleWorkingShelf,
                                  }}
                                />,
                              );
                              break;
                            case "snoozed-header":
                              addSpare();
                              items.push(
                                <SidebarSectionHeader
                                  key="snoozed-shelf-header"
                                  marker="snoozed-header"
                                  className={cn(workingThreads.length === 0 && "mt-auto")}
                                  label="Snoozed"
                                  count={snoozedThreads.length}
                                  toggle={{
                                    expanded: snoozedShelfExpanded,
                                    onToggle: toggleSnoozedShelf,
                                  }}
                                />,
                              );
                              break;
                            case "settled-header":
                              addSpare();
                              items.push(
                                <SidebarSectionHeader
                                  key="settled-shelf-header"
                                  marker="settled-header"
                                  className={cn(
                                    workingThreads.length + snoozedThreads.length === 0 &&
                                      "mt-auto",
                                  )}
                                  label="Settled"
                                  count={settledThreads.length}
                                  dragging={from !== null}
                                  isDropTarget={dragTargetSection === "settled"}
                                  toggle={{
                                    expanded: settledShelfExpanded,
                                    onToggle: toggleSettledShelf,
                                  }}
                                />,
                              );
                              break;
                            case "settled-placeholder":
                              items.push(
                                <SidebarSectionPlaceholder
                                  key="settled-placeholder"
                                  marker="settled-placeholder"
                                  label="Settled"
                                  showHint={
                                    from !== null &&
                                    (renderedSettledThreads.length === 0 ||
                                      (from === "settled" &&
                                        renderedSettledThreads.length === 1 &&
                                        dragTargetSection !== null &&
                                        dragTargetSection !== "settled"))
                                  }
                                  isDropTarget={dragTargetSection === "settled"}
                                />,
                              );
                              break;
                          }
                        }
                        addSpare();
                        return items;
                      })()}
                      {settledShelfExpanded && hiddenSettledCount > 0 ? (
                        <li className="list-none">
                          <button
                            type="button"
                            onClick={showMoreSettled}
                            className="flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                          >
                            <PlusIcon aria-hidden className="size-4 shrink-0" />
                            Show {Math.min(hiddenSettledCount, SETTLED_TAIL_PAGE_COUNT)} more
                          </button>
                        </li>
                      ) : null}
                    </ul>
                  </SortableContext>
                </DndContext>
              </TooltipProvider>
            ) : null}
            {!showingTerminalSessions &&
            !isShowingThreadResults &&
            shellsBootstrapped &&
            visibleDraftSessionCount === 0 &&
            pinnedThreads.length +
              activeThreads.length +
              workingThreads.length +
              snoozedThreads.length +
              settledThreads.length ===
              0 ? (
              <div className="px-2 py-6 text-center text-xs text-muted-foreground">
                {v2VisibleThreads.length === 0 || !listLeavesChatsOut
                  ? "No chats yet"
                  : `No chats${selectedChatTab === ALL_CHATS_TAB ? "" : discordMode ? " in this server" : " in this tab"}${selectedMachineId === "all" ? "" : " on this computer"}`}
              </div>
            ) : null}
          </SidebarGroup>
        </SidebarContent>
        {discordMode ? (
          <SidebarChromeFooter />
        ) : (
          <SidebarChromeFooter
            bar={
              <>
                {/* Boxes keep their own layout; the chat list ends on the day strip. */}
                {sessionBoxes === null ? <SidebarDayStrip /> : null}
                <SidebarStatusDock
                  needsYouCount={quickFilterResult.needsYouCount}
                  needsYouElsewhere={needsYouElsewhere}
                  needsYouActive={showingBellResults}
                  onToggleNeedsYou={toggleNeedsYouFilter}
                  trailing={<SidebarUtilityMenu inline />}
                />
              </>
            }
          />
        )}
        {discordMode ? <DiscordUserPanel machine={selectedMachine} /> : null}
      </div>
    </div>
  );
});
