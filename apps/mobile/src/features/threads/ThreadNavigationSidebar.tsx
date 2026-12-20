import { ChatSearchHistoryMenu, chatSearchHistoryHeaderItems } from "../home/ChatSearchHistoryMenu";
import { useChatSearchHistory } from "../home/useChatSearchHistory";
import { useWithoutBotThreads } from "../bots/state";
import { useBesideChat } from "./useBesideChat";
import { BesideChat } from "./BesideChat";
import { ThreadSearchResultRow } from "./ThreadSearchResultRow";
import { ThreadSearchMoreButton } from "./thread-search-match";
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { groupComparisonThreads } from "@t3tools/client-runtime/state/model-comparison";
import { sessionBoxFaceThreads } from "@t3tools/client-runtime/state/session-boxes";
import { appAtomRegistry } from "../../state/atom-registry";
import { DefaultHarnessMascot } from "../../components/DefaultHarnessMascot";
import { useAndroidControlSizing } from "../../components/useAndroidControlSizing";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { computeThreadMoveAvailability } from "./threadOrder";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  threadSearchMatchKey,
  threadSearchContextTerms,
} from "@t3tools/client-runtime/state/thread-search";
import { LegendList } from "@legendapp/list/react-native";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LayoutChangeEvent, TextInputInstance } from "react-native";
import { Platform, StyleSheet, TextInput, View } from "react-native";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SearchBarCommands } from "react-native-screens";

import { AppText as Text } from "../../components/AppText";
import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { HomeControlRow } from "../home/HomeControlRow";
import { HomeControlsFade } from "../home/HomeControlsFade";
import { homeChatTabShows, useHomeChatTabs } from "../chatTabs/ChatTabs";
import { useHomeMachine } from "../discord/useHomeMachine";
import { homeMachineSummaries, visibleHomeMachine } from "../discord/homeMachineModel";
import { TerminalSessionsPanel } from "../terminalSessions/TerminalSessionsPanel";
import { CLAUDE_RC_TAB } from "@t3tools/contracts";
import { SymbolView } from "../../components/AppSymbol";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useActiveClock } from "../../lib/useCoarseNow";
import { useNavigationThreadShells, useProjects } from "../../state/entities";
import { useThreadSearch } from "../../state/queries";
import { useThreadListV2ShelfPreferences } from "./use-thread-list-v2-shelf-preferences";
import { usePendingThreadOrder } from "../../state/thread-order";
import { threadListEnvironmentsAtom } from "../../state/presentation";
import { usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import { useWorkspaceState } from "../../state/workspace";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "../home/thread-swipe-actions";
import { usePendingTaskListActions } from "../home/usePendingTaskListActions";
import { useThreadListActions } from "../home/useThreadListActions";
import {
  getConnectionAwareBrandHeaderOptions,
  WorkspaceConnectionTitle,
} from "../home/WorkspaceConnectionTitle";
import { SidebarHeaderActions } from "./sidebar-header-actions";
import { MaterialThreadListToolbar } from "../home/MaterialThreadListToolbar";
import { useMaterialToolbarLayout } from "../../components/useMaterialToolbarLayout";
import { useMaterialFabScroll } from "../home/MaterialFabScrollContext";
import { createSidebarHeaderItems } from "./sidebar-native-header-items";
import { SidebarNavigationShell } from "./sidebar-navigation-shell";
import {
  STATUS_ACCESSORY_CLEARANCE,
  sidebarStatusAccessoryTop,
  WorkspaceStatusAccessory,
  useWorkspaceStatusAccessoryVisible,
} from "../workspace/WorkspaceStatusAccessory";
import {
  ThreadListV2PendingRow,
  ThreadListV2Row,
  ThreadListV2SectionLabel,
  ThreadListV2SnoozedShelfHeader,
} from "./thread-list-v2-items";
import { useThreadRowProviderInstanceResolver } from "./thread-provider-instance";
import {
  buildThreadListV2Items,
  mergeMobileThreadSearchResults,
  type ThreadListV2SearchListItem,
  getThreadListV2OrderedSection,
  buildThreadListV2ListItems,
  threadListV2ListItemsAreEqual,
  withThreadListV2SectionLabels,
  type ThreadListV2ListItem,
  type ThreadListV2SectionListItem,
} from "./threadListV2";

const SIDEBAR_STICKY_HEADER_HEIGHT = 106;

interface ThreadNavigationSidebarProps {
  readonly width: number;
  readonly visible: boolean;
  readonly selectedThreadKey: string | null;
  readonly onOpenSettings: () => void;
  readonly onOpenEnvironmentSettings: () => void;
  readonly onOpenOverview: () => void;
  readonly onOpenWorkflows: () => void;
  readonly onOpenUsage: (account?: import("../usage/limitsGlance").RingAccount) => void;
  readonly onOpenStatusSettings: () => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onSelectThread: (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) => void;
  readonly onRequestVisibility: () => void;
  readonly searchQuery: string;
}

/**
 * iPad/large-width sidebar column.
 *
 * On iOS the pane is hosted inside its own navigation-inert single-screen
 * native stack (SidebarNavigationShell) so the header is a real
 * UINavigationBar: large title, native bar-button items, and a
 * UISearchController search field — the same chrome a UISplitViewController
 * column gets. Other platforms keep the custom header chrome.
 */
export function ThreadNavigationSidebar(props: ThreadNavigationSidebarProps) {
  if (Platform.OS !== "ios") {
    return <ThreadNavigationSidebarPane {...props} nativeChrome={false} />;
  }
  return <NativeSidebarContainer {...props} />;
}

function NativeSidebarContainer(props: ThreadNavigationSidebarProps) {
  return (
    <View
      testID="thread-navigation-sidebar"
      className="flex-1 border-border bg-drawer"
      style={{ borderRightWidth: StyleSheet.hairlineWidth, width: props.width }}
    >
      <SidebarNavigationShell>
        <ThreadNavigationSidebarPane {...props} nativeChrome />
      </SidebarNavigationShell>
    </View>
  );
}

function ThreadNavigationSidebarPane(
  props: ThreadNavigationSidebarProps & { readonly nativeChrome: boolean },
) {
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const drawerColor = materialTheme["--color-drawer"];

  const insets = useSafeAreaInsets();
  const statusRowVisible = useWorkspaceStatusAccessoryVisible();
  const { fabClearance } = useAndroidControlSizing();
  const threads = useWithoutBotThreads(useNavigationThreadShells());
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  // The phone list's saved computer and chat-tab choices narrow this list too. A search spans
  // every tab of the chosen computer, as on the phone.
  const [storedMachine, selectMachine] = useHomeMachine();
  const machines = useMemo(() => homeMachineSummaries(threads), [threads]);
  const selectedMachine = visibleHomeMachine(storedMachine, machines);
  const machineThreads = useMemo(
    () =>
      selectedMachine === null
        ? threads
        : threads.filter((thread) => thread.environmentId === selectedMachine),
    [threads, selectedMachine],
  );
  const connectionPhases = useMemo(
    () =>
      new Map(
        workspaceEnvironments.map((environment) => [
          environment.environmentId,
          environment.connectionState,
        ]),
      ),
    [workspaceEnvironments],
  );
  const chatTabs = useHomeChatTabs(machineThreads, connectionPhases, selectedMachine);
  const searching = props.searchQuery.trim().length > 0;
  const listThreads = useMemo(
    () =>
      searching
        ? machineThreads
        : machineThreads.filter((thread) =>
            homeChatTabShows(chatTabs.selected, chatTabs.tabs, thread),
          ),
    [chatTabs.selected, chatTabs.tabs, machineThreads, searching],
  );
  const terminalOpen = !searching && chatTabs.selected === CLAUDE_RC_TAB;
  const { beside, openBeside } = useBesideChat(
    machineThreads,
    props.nativeChrome && !searching && !terminalOpen ? props.selectedThreadKey : null,
    props.onSelectThread,
  );
  const searchInputRef = useRef<TextInputInstance>(null);
  const searchBarRef = useRef<SearchBarCommands>(null);
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  const sidebarScrollGesture = useNativeGesture();
  const {
    archiveThread,
    settleThread,
    unsettleThread,
    setThreadAutoSettle,
    confirmDeleteThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    moveThread,
    renameThread,
    regenerateThreadTitle,
  } = useThreadListActions();
  const pendingTasks = usePendingNewTasks();
  const queuedThreadKeys = useQueuedThreadKeys();
  const { openPendingTask, confirmDeletePendingTask } = usePendingTaskListActions();
  const searchEnvironmentIds = useMemo(
    () =>
      workspaceEnvironments
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    [workspaceEnvironments],
  );
  const threadSearch = useThreadSearch(searchEnvironmentIds, props.searchQuery);
  const searchMatches = threadSearch.matches;
  const threadSearchMatchByKey = useMemo(
    () => new Map(searchMatches.map((match) => [threadSearchMatchKey(match), match] as const)),
    [searchMatches],
  );
  const projects = useProjects();
  const projectByKey = useMemo(
    () =>
      new Map(
        projects.map((project) => [`${project.environmentId}:${project.id}`, project] as const),
      ),
    [projects],
  );
  const searchContextOf = useCallback(
    (thread: EnvironmentThreadShell) =>
      threadSearchContextTerms(
        thread,
        projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
      ),
    [projectByKey],
  );
  // Same flat list as the compact Home list (HomeScreen.tsx): pinned, then
  // live work, then everything else by recent activity.
  const {
    loaded: shelfPreferencesLoaded,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
  } = useThreadListV2ShelfPreferences();
  // The queued-start and snooze helpers need a clock while the pane is visible and active.
  const nowMinuteMs = useActiveClock(props.visible, 60_000);
  const nowMinute = new Date(nowMinuteMs).toISOString().slice(0, 16);
  // Snooze wake times are second-precise; a counter bumped exactly at the
  // next wake boundary re-runs the partition with a fresh clock so a woken
  // thread reappears immediately instead of on the next minute tick.
  const [snoozeWakeTick, bumpSnoozeWakeTick] = useState(0);
  // Capabilities gate the row actions; settlement only decides whether a
  // stale settled pin leaves the pinned block (parity with web).
  const listEnvironments = useAtomValue(threadListEnvironmentsAtom);
  const {
    providersByEnvironmentId,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    pinningEnvironmentIds,
    pinReorderEnvironmentIds,
    titleRegenerationEnvironmentIds,
  } = listEnvironments;
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder(nowMinute, snoozeWakeTick);
  // Up/down menu availability for every pinned row, computed once per rebuild
  // (see computeThreadMoveAvailability): per-thread planner calls made list
  // construction quadratic, and this list rebuilds on every minute tick. The
  // rest of the list orders itself by activity, so only pins can move.
  const threadMoveAvailability = useMemo(
    () =>
      computeThreadMoveAvailability({
        allThreads: threads,
        section: "pinned",
        pendingOrder,
        reorderableEnvironmentIds: pinReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          threads,
          section: "pinned",
          pendingOrder,
          now: new Date().toISOString(),
          settlementEnvironmentIds,
          snoozeEnvironmentIds,
          queuedThreadKeys,
        }),
      }),
    [
      pinReorderEnvironmentIds,
      threads,
      pendingOrder,
      queuedThreadKeys,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      nowMinute,
      snoozeWakeTick,
    ],
  );
  const threadListV2Layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder,
        threads: listThreads.filter((thread) => thread.archivedAt === null),
        searchQuery: props.searchQuery,
        searchContextOf,
        matches: threadSearchMatchByKey,
        settlementEnvironmentIds,
        snoozeEnvironmentIds,
        queuedThreadKeys,
        now: new Date().toISOString(),
        settledShelfExpanded,
        snoozedShelfExpanded,
        selectedThreadKey: props.selectedThreadKey ?? null,
      }),
    [
      pendingOrder,
      queuedThreadKeys,
      nowMinute,
      snoozeWakeTick,
      settledShelfExpanded,
      snoozedShelfExpanded,
      props.selectedThreadKey,
      props.searchQuery,
      searchContextOf,
      threadSearchMatchByKey,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      listThreads,
    ],
  );
  // Re-partition the moment the earliest snooze expires (clamped to the
  // signed-32-bit setTimeout range; far-future wakes re-arm at the clamp).
  const nextSnoozeWakeAt = threadListV2Layout.nextSnoozeWakeAt;
  useEffect(() => {
    if (nextSnoozeWakeAt === null) return;
    const wakeAtMs = Date.parse(nextSnoozeWakeAt);
    if (Number.isNaN(wakeAtMs)) return;
    const delayMs = Math.min(Math.max(0, wakeAtMs - Date.now()) + 50, 2_147_483_647);
    const id = setTimeout(() => bumpSnoozeWakeTick((tick) => tick + 1), delayMs);
    return () => clearTimeout(id);
    // snoozeWakeTick must re-arm the timer even when nextSnoozeWakeAt is
    // unchanged: after a clamped fire (wake beyond the 32-bit setTimeout
    // range) the boundary string is identical and the chain would die.
  }, [nextSnoozeWakeAt, snoozeWakeTick]);
  const allFaceThreads = useMemo(
    () => groupComparisonThreads(sessionBoxFaceThreads(threads)),
    [threads],
  );
  const listItems = useMemo(() => {
    // Queued offline tasks are not thread shells, so the v2 item builder
    // never sees them; the shared splice puts them below live work (mirrors
    // the compact Home v2 list) where they stay visible and deletable while
    // their environment is offline. Same search filter as the list.
    const v2SearchQuery = props.searchQuery.trim().toLocaleLowerCase();
    return buildThreadListV2ListItems({
      layout: threadListV2Layout,
      pendingTasks: pendingTasks.filter(
        (pendingTask) =>
          (selectedMachine === null || pendingTask.environmentId === selectedMachine) &&
          (v2SearchQuery.length === 0 ||
            pendingTask.title.toLocaleLowerCase().includes(v2SearchQuery)),
      ),
      settledShelfExpanded,
      snoozedShelfExpanded,
      snoozeLabelNow: `${nowMinute}:00.000Z`,
      queuedThreadKeys,
      moveAvailability: threadMoveAvailability,
      shelfPreferencesLoading: !shelfPreferencesLoaded,
      faceThreads: allFaceThreads,
    });
  }, [
    allFaceThreads,
    nowMinute,
    pendingTasks,
    props.searchQuery,
    selectedMachine,
    queuedThreadKeys,
    threadMoveAvailability,
    shelfPreferencesLoaded,
    settledShelfExpanded,
    snoozedShelfExpanded,
    threadListV2Layout,
  ]);
  const searchListItems = useMemo<
    ReadonlyArray<ThreadListV2ListItem | ThreadListV2SearchListItem | ThreadListV2SectionListItem>
  >(
    () =>
      props.searchQuery.trim()
        ? mergeMobileThreadSearchResults({
            items: listItems,
            matches: searchMatches,
            query: props.searchQuery,
            contextOf: searchContextOf,
          })
        : withThreadListV2SectionLabels(listItems),
    [listItems, searchMatches, props.searchQuery, searchContextOf],
  );

  const [measuredHeaderHeight, setMeasuredHeaderHeight] = useState<number | null>(null);
  const { height, paddingTop, paddingBottom } = useMaterialToolbarLayout();
  // The sticky header (title row, search field, optional connection status)
  // is measured so the list inset always matches its real height — no
  // hardcoded per-variant constants.
  const stickyHeaderHeight =
    measuredHeaderHeight ??
    (Platform.OS === "android"
      ? paddingTop + height + paddingBottom
      : insets.top + SIDEBAR_STICKY_HEADER_HEIGHT);
  const topListInset = stickyHeaderHeight + 6;
  const handleStickyHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = event.nativeEvent.layout.height;
    setMeasuredHeaderHeight((current) => (current === nextHeight ? current : nextHeight));
  }, []);
  const handleSwipeableWillOpen = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current !== methods) {
      openSwipeableRef.current?.close();
      openSwipeableRef.current = methods;
    }
  }, []);
  const handleSwipeableClose = useCallback((methods: SwipeableMethods) => {
    if (openSwipeableRef.current === methods) {
      openSwipeableRef.current = null;
    }
  }, []);
  const { queries, remember, clear } = useChatSearchHistory();
  const selectSearchResult = useCallback(
    (thread: Parameters<typeof props.onSelectThread>[0]) => {
      remember(props.searchQuery);
      props.onSelectThread(thread);
    },
    [remember, props.onSelectThread, props.searchQuery],
  );
  // Only a finished search is kept: emptying the field by backspace would save its last letter.
  const changeSearch = props.onSearchQueryChange;
  const cancelSearch = () => {
    remember(props.searchQuery);
    props.onSearchQueryChange("");
  };
  const recallSearch = (query: string) => {
    remember(query);
    searchBarRef.current?.setText(query);
    props.onSearchQueryChange(query);
  };
  const clearSearchHistory = () => {
    searchBarRef.current?.clearText();
    props.onSearchQueryChange("");
    clear();
  };

  const handleSelectThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      const match = threadSearchMatchByKey.get(
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      );
      appAtomRegistry.set(pendingThreadSearchJumpAtom, match?.messageId ? match : null);
      selectSearchResult(thread);
      openSwipeableRef.current?.close();
    },
    [selectSearchResult, threadSearchMatchByKey],
  );
  const handleScrollBeginDrag = useCallback(() => {
    openSwipeableRef.current?.close();
  }, []);
  const onMaterialFabScroll = useMaterialFabScroll();
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: onMaterialFabScroll,
    onScrollBeginDrag: handleScrollBeginDrag,
  });
  // The capability and search maps feed row props, so they have to bust the
  // recycler's memoization. The minute clock deliberately stays out: its
  // per-row text lives on the items, so a tick only re-renders rows whose
  // displayed text actually moved.
  const listExtraData = useMemo(
    () => ({
      selectedThreadKey: props.selectedThreadKey ?? "",
      openBeside,
      listEnvironments,
      threadSearchMatchByKey,
    }),
    [props.selectedThreadKey, openBeside, listEnvironments, threadSearchMatchByKey],
  );
  useThreadJumpShortcuts(searchListItems, handleSelectThread);
  const focusSearch = useCallback(() => {
    if (Platform.OS === "android") return false;
    const focus = () => {
      if (props.nativeChrome) {
        searchBarRef.current?.focus();
        return;
      }
      searchInputRef.current?.focus();
    };
    if (!props.visible) {
      props.onRequestVisibility();
      setTimeout(focus, 240);
    } else {
      focus();
    }
    return true;
  }, [props.nativeChrome, props.onRequestVisibility, props.visible]);
  useHardwareKeyboardCommand("focusSearch", focusSearch);
  const renderListItem = useCallback(
    ({
      item,
    }: {
      readonly item:
        | ThreadListV2ListItem
        | ThreadListV2SearchListItem
        | ThreadListV2SectionListItem;
    }) => {
      switch (item.type) {
        case "v2-section":
          return <ThreadListV2SectionLabel label={item.label} pane="sidebar" />;
        case "v2-search-match":
          return (
            <ThreadSearchResultRow
              match={item.match}
              query={props.searchQuery}
              onSelectThread={selectSearchResult}
            />
          );
        case "v2-pending":
          return (
            <ThreadListV2PendingRow
              pendingTask={item.pendingTask}
              pane="sidebar"
              onSelectPendingTask={openPendingTask}
              onDeletePendingTask={confirmDeletePendingTask}
            />
          );
        case "v2-thread": {
          const thread = item.item.thread;
          return (
            <ThreadListV2Row
              onNewThreadOnBranch={props.onNewThreadOnBranch}
              thread={thread}
              face={item.face}
              hasQueuedMessages={item.hasQueuedMessages}
              snoozed={item.item.snoozed}
              settled={item.item.settled}
              settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
              onSettleThread={settleThread}
              onUnsettleThread={unsettleThread}
              onSetThreadAutoSettle={setThreadAutoSettle}
              pinned={item.item.pinned}
              longRunningStatus={item.item.longRunningStatus}
              snoozeWakeLabelText={item.snoozeWakeLabelText}
              timeLabel={item.timeLabel}
              providerInstance={resolveProviderInstance(thread)}
              providers={providersByEnvironmentId.get(thread.environmentId)}
              searchMatch={threadSearchMatchByKey.get(
                threadSearchMatchKey({
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                }),
              )}
              searchQuery={props.searchQuery}
              pane="sidebar"
              selected={
                scopedThreadKey(thread.environmentId, thread.id) === props.selectedThreadKey
              }
              fullSwipeWidth={props.width - 20}
              onSelectThread={handleSelectThread}
              onOpenBeside={openBeside}
              onDeleteThread={confirmDeleteThread}
              onArchiveThread={archiveThread}
              onRenameThread={renameThread}
              onRegenerateThreadTitle={regenerateThreadTitle}
              titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
              snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
              pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
              reorderSupported={pinReorderEnvironmentIds.has(thread.environmentId)}
              canMoveUp={item.canMoveUp}
              canMoveDown={item.canMoveDown}
              onSnoozeThread={snoozeThread}
              onUnsnoozeThread={unsnoozeThread}
              onPinThread={pinThread}
              onUnpinThread={unpinThread}
              onMoveThread={moveThread}
              onSwipeableClose={handleSwipeableClose}
              onSwipeableWillOpen={handleSwipeableWillOpen}
              simultaneousSwipeGesture={sidebarScrollGesture}
            />
          );
        }
        case "v2-settled-shelf":
          return (
            <ThreadListV2SnoozedShelfHeader
              label="Settled"
              count={item.count}
              disabled={item.disabled}
              expanded={item.expanded}
              searchExpanded={item.searchExpanded}
              onToggle={toggleSettledShelf}
              pane="sidebar"
            />
          );
        case "v2-snoozed-shelf":
          return (
            <ThreadListV2SnoozedShelfHeader
              count={item.count}
              disabled={item.disabled}
              expanded={item.expanded}
              searchExpanded={item.searchExpanded}
              onToggle={toggleSnoozedShelf}
              pane="sidebar"
            />
          );
      }
    },
    [
      selectSearchResult,
      archiveThread,
      confirmDeletePendingTask,
      confirmDeleteThread,
      handleSelectThread,
      handleSwipeableClose,
      handleSwipeableWillOpen,
      moveThread,
      openPendingTask,
      openBeside,
      pinReorderEnvironmentIds,
      pinThread,
      pinningEnvironmentIds,
      regenerateThreadTitle,
      renameThread,
      props.onNewThreadOnBranch,
      props.searchQuery,
      props.selectedThreadKey,
      props.width,
      resolveProviderInstance,
      providersByEnvironmentId,
      threadSearchMatchByKey,
      titleRegenerationEnvironmentIds,
      sidebarScrollGesture,
      snoozeEnvironmentIds,
      snoozeThread,
      toggleSettledShelf,
      settlementEnvironmentIds,
      settleThread,
      unsettleThread,
      setThreadAutoSettle,
      toggleSnoozedShelf,
      unpinThread,
      unsnoozeThread,
    ],
  );
  const nativeHeaderItems = useMemo(
    () => createSidebarHeaderItems({ onOpenSettings: props.onOpenSettings }),
    [props.onOpenSettings],
  );
  // Snoozed threads need no special case: the shelf header is a list row
  // even while collapsed.
  const listEmpty = (
    <View className="items-center">
      {!catalogState.isLoadingConnections && props.searchQuery.trim().length === 0 ? (
        <DefaultHarnessMascot size={64} visible={props.visible} />
      ) : null}
      <Text
        className={
          Platform.OS === "android"
            ? "px-4 py-4 text-center text-sm text-drawer-foreground-muted"
            : "px-2 py-4 text-sm text-drawer-foreground-muted"
        }
      >
        {catalogState.isLoadingConnections
          ? "Loading chats…"
          : Platform.OS === "android" && !catalogState.hasConnections
            ? "No environments connected"
            : props.searchQuery.trim().length > 0
              ? threadSearch.isPending
                ? "Searching chat messages…"
                : threadSearch.failed
                  ? "Couldn't search messages"
                  : "No matching chats"
              : "No chats yet"}
      </Text>
    </View>
  );

  const controlRow = (
    <View className="-mx-2 pt-1">
      <HomeControlRow
        compact
        machines={machines}
        selectedMachine={selectedMachine}
        onSelectMachine={selectMachine}
        chatTabs={chatTabs}
        {...(props.onOpenOverview ? { onOpenOverview: props.onOpenOverview } : {})}
        {...(props.onOpenWorkflows ? { onOpenWorkflows: props.onOpenWorkflows } : {})}
      />
    </View>
  );

  if (props.nativeChrome) {
    return (
      <>
        <NativeStackScreenOptions
          optionsVersion={[nativeHeaderItems, queries, props.width, !!beside]}
          options={{
            // Re-applies the shell's static brand slot with the
            // connection-status swap so reconnects surface in the header
            // instead of shifting the list.
            ...getConnectionAwareBrandHeaderOptions({
              headerWidth: props.width,
              trailingItemCount: nativeHeaderItems.length + Number(queries.length > 0),
              onOpenEnvironments: props.onOpenEnvironmentSettings,
              fallbackTitleStyle: { fontSize: 18, fontWeight: "800" },
            }),
            headerShown: !beside,
            headerSearchBarOptions: {
              ref: searchBarRef,
              autoCapitalize: "none",
              hideNavigationBar: false,
              // Keep the search bar pinned under the title — UIKit's default
              // hidesSearchBarWhenScrolling collapses it on scroll.
              hideWhenScrolling: false,
              obscureBackground: false,
              placeholder: "Search",
              placement: "stacked",
              onCancelButtonPress: cancelSearch,
              onChangeText: (event) => changeSearch(event.nativeEvent.text),
              onSearchButtonPress: () => {
                remember(props.searchQuery);
                searchBarRef.current?.blur();
              },
            },
            unstable_headerRightItems: () => [
              ...nativeHeaderItems,
              ...chatSearchHistoryHeaderItems({
                queries: queries,
                onRecall: recallSearch,
                onClear: clearSearchHistory,
              }),
            ],
          }}
        />
        <View className="flex-1">
          {terminalOpen ? (
            <View className="flex-1 px-2" style={{ paddingTop: 6 }}>
              {controlRow}
              <TerminalSessionsPanel
                environments={workspaceEnvironments}
                selectedMachineId={selectedMachine}
                searchQuery={props.searchQuery}
              />
            </View>
          ) : (
            <SwipeableScrollGateProvider enabled={swipeEnabled}>
              <GestureDetector gesture={sidebarScrollGesture}>
                <LegendList
                  data={searchListItems}
                  drawDistance={500}
                  estimatedItemSize={64}
                  extraData={listExtraData}
                  getItemType={(item) => item.type}
                  itemsAreEqual={threadListV2ListItemsAreEqual}
                  keyExtractor={(item) => item.key}
                  renderItem={renderListItem}
                  automaticallyAdjustsScrollIndicatorInsets={NATIVE_LIQUID_GLASS_SUPPORTED}
                  contentInsetAdjustmentBehavior={
                    NATIVE_LIQUID_GLASS_SUPPORTED ? "automatic" : "never"
                  }
                  contentContainerStyle={[
                    styles.threadListContent,
                    Platform.OS === "android" ? { paddingHorizontal: 0 } : null,
                    {
                      paddingBottom:
                        Math.max(insets.bottom, 16) +
                        16 +
                        (statusRowVisible ? STATUS_ACCESSORY_CLEARANCE : 0),
                      paddingTop: 6,
                    },
                  ]}
                  // The phone list's control row: computers, chat tabs, Terminal and Overview.
                  ListHeaderComponent={props.searchQuery.length === 0 ? controlRow : null}
                  keyboardDismissMode="on-drag"
                  keyboardShouldPersistTaps="handled"
                  {...scrollGateHandlers}
                  recycleItems
                  scrollEventThrottle={16}
                  showsVerticalScrollIndicator={false}
                  style={styles.threadList}
                  ListEmptyComponent={threadSearch.pagination ? null : listEmpty}
                  ListFooterComponent={
                    <ThreadSearchMoreButton pagination={threadSearch.pagination} />
                  }
                />
              </GestureDetector>
            </SwipeableScrollGateProvider>
          )}
          {/* No tab bar in the wide layout: the usage rings live at the sidebar's foot, over the
              fade the phone list keeps under its floating controls, so rows never show through. */}
          {props.visible && statusRowVisible ? (
            <HomeControlsFade clearance={sidebarStatusAccessoryTop(insets.bottom)} />
          ) : null}
          <WorkspaceStatusAccessory
            hidden={!props.visible}
            placement="sidebar"
            onOpenUsage={props.onOpenUsage}
            onOpenStatusSettings={props.onOpenStatusSettings}
          />
          {beside ? (
            <BesideChat
              key={scopedThreadKey(beside.thread.environmentId, beside.thread.id)}
              {...beside}
              visible={props.visible}
              top={insets.top}
              bottom={insets.bottom}
              left={insets.left}
              right={0}
            />
          ) : null}
        </View>
      </>
    );
  }

  return (
    <View
      testID="thread-navigation-sidebar"
      className={
        Platform.OS === "android" ? "flex-1 bg-header" : "flex-1 border-r border-border bg-drawer"
      }
      style={{ width: props.width }}
    >
      <View
        className="flex-1"
        style={
          Platform.OS === "android"
            ? {
                marginTop: stickyHeaderHeight,
                marginHorizontal: 4,
                paddingBottom: insets.bottom,
                backgroundColor: drawerColor,
                borderTopLeftRadius: 28,
                borderTopRightRadius: 28,
                overflow: "hidden",
              }
            : { paddingBottom: insets.bottom }
        }
      >
        {Platform.OS === "android" && searchListItems.length === 0 && !threadSearch.pagination ? (
          <View className="flex-1 items-center justify-center">{listEmpty}</View>
        ) : (
          <SwipeableScrollGateProvider enabled={swipeEnabled}>
            <GestureDetector gesture={sidebarScrollGesture}>
              <LegendList
                data={searchListItems}
                drawDistance={500}
                estimatedItemSize={64}
                extraData={listExtraData}
                getItemType={(item) => item.type}
                itemsAreEqual={threadListV2ListItemsAreEqual}
                keyExtractor={(item) => item.key}
                renderItem={renderListItem}
                contentContainerStyle={[
                  styles.threadListContent,
                  Platform.OS === "android" ? { paddingHorizontal: 0 } : null,
                  {
                    paddingBottom:
                      Platform.OS === "android"
                        ? Math.max(insets.bottom, 16) + fabClearance - insets.bottom
                        : 16 + insets.bottom,
                    paddingTop: Platform.OS === "android" ? 6 : topListInset,
                  },
                ]}
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
                {...scrollGateHandlers}
                recycleItems
                scrollEventThrottle={16}
                showsVerticalScrollIndicator={false}
                style={styles.threadList}
                ListEmptyComponent={threadSearch.pagination ? null : listEmpty}
                ListFooterComponent={
                  <ThreadSearchMoreButton pagination={threadSearch.pagination} />
                }
              />
            </GestureDetector>
          </SwipeableScrollGateProvider>
        )}
      </View>

      {Platform.OS === "android" ? (
        <MaterialThreadListToolbar
          sidebar
          onLayout={handleStickyHeaderLayout}
          searchQuery={props.searchQuery}
          onSearchQueryChange={props.onSearchQueryChange}
          onOpenSettings={props.onOpenSettings}
          onOpenEnvironments={props.onOpenEnvironmentSettings}
          onRequestVisibility={props.onRequestVisibility}
        />
      ) : (
        <View
          className="absolute inset-x-0 top-0 z-[4] bg-drawer"
          collapsable={false}
          onLayout={handleStickyHeaderLayout}
          pointerEvents="auto"
          style={{ paddingTop: insets.top }}
        >
          <View className="h-[50px] flex-row items-end gap-0.5 pr-2 pl-5">
            {/* Title slot doubles as the connection status surface: while an
              environment reconnects, the brand fades to a status label in
              place (no layout shift in the list below). */}
            <WorkspaceConnectionTitle
              grow
              onPress={props.onOpenEnvironmentSettings}
              size="pageTitle"
              brand={
                <View className="h-11 flex-1 justify-center">
                  <CompactBrandTitle allowFontScaling={false} />
                </View>
              }
            />
            <SidebarHeaderActions onOpenSettings={props.onOpenSettings} />
          </View>

          <View className="mx-4 mt-[9px] h-[38px] flex-row items-center gap-1.5 rounded-xl bg-sidebar-search pr-2.5 pl-[11px]">
            <SymbolView
              name="magnifyingglass"
              size={15}
              tintColorClassName="accent-drawer-foreground-muted"
              type="monochrome"
            />
            <TextInput
              ref={searchInputRef}
              accessibilityLabel="Search chats"
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              onChangeText={changeSearch}
              onSubmitEditing={(event) => remember(event.nativeEvent.text)}
              placeholder="Search"
              placeholderTextColorClassName="accent-placeholder"
              selectionColorClassName={undefined}
              cursorColorClassName={undefined}
              selectionHandleColorClassName={undefined}
              returnKeyType="search"
              className="h-[34px] flex-1 px-0 py-0 font-sans text-base text-drawer-foreground"
              value={props.searchQuery}
            />
            <ChatSearchHistoryMenu
              queries={queries}
              onRecall={recallSearch}
              onClear={clearSearchHistory}
            />
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  threadList: {
    flex: 1,
  },
  threadListContent: {
    paddingHorizontal: 8,
  },
});
