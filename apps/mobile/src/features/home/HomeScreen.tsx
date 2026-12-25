import { useChatSearchHistory } from "./useChatSearchHistory";
import { useEnvironmentDisplayLabels } from "../../state/environment-labels";
import { hasFloatingBottomControls } from "../../lib/reserved-regions";
import { HomeControlsFade } from "./HomeControlsFade";
import { HomeInsights } from "./HomeInsights";
import { HomeNowCard } from "../overview/HomeNowCard";
import { HomeSky } from "./HomeSky";
import { createInsightsViewport, InsightsViewportContext } from "./insightsViewport";
import { workflowListHiddenKeys } from "../workflows/workflowVisibility";
import { BotsStrip } from "../bots/BotsStrip";
import { isBotThreadKey } from "../bots/botVisibility";
import { useBotThreadKeys } from "../bots/state";
import { HomeShortcutChips, HomeShortcutsRow } from "./HomeShortcutsRow";
import { HomeControlRow } from "./HomeControlRow";
import { useBesideChat } from "../threads/useBesideChat";
import { BesideChat } from "../threads/BesideChat";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { CLAUDE_RC_TAB } from "@t3tools/contracts";
import { ThreadSearchResultRow } from "../threads/ThreadSearchResultRow";
import { ThreadSearchMoreButton } from "../threads/thread-search-match";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import {
  pendingThreadSearchJumpAtom,
  threadSearchNotice,
} from "@t3tools/client-runtime/state/thread-search";
import { appAtomRegistry } from "../../state/atom-registry";
import { groupComparisonThreads } from "@t3tools/client-runtime/state/model-comparison";
import { sessionBoxFaceThreads } from "@t3tools/client-runtime/state/session-boxes";
import { AppActivityIndicator } from "../../components/AppActivityIndicator";
import { harnessMascotIdentity } from "@t3tools/shared/harnessThemes";
import { markLoad } from "@t3tools/client-runtime/load-marks";
import { perfProbe } from "../../lib/perf-probe-hooks";
import { useAndroidControlSizing } from "../../components/useAndroidControlSizing";
import type { ThreadMoveDestination } from "../threads/threadOrder";
import { computeThreadMoveAvailability } from "../threads/threadOrder";
import {
  LegendList,
  type LegendListRef,
  type OnViewableItemsChanged,
} from "@legendapp/list/react-native";
import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  threadSearchMatchKey,
  threadSearchContextTerms,
} from "@t3tools/client-runtime/state/thread-search";
import { useProjects } from "../../state/entities";
import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import {
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import {
  ActionSheetIOS,
  Alert,
  AppState,
  Dimensions,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  View,
  type ScrollViewProps,
  type ViewInstance,
  type GestureResponderEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { ScrollViewMarker } from "react-native-screens";
import { GestureDetector, useNativeGesture } from "react-native-gesture-handler";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/AppSymbol";
import { useUiMode } from "../discord/useUiMode";
import { useHomeMachine } from "../discord/useHomeMachine";
import { HomeMachines } from "../discord/HomeMachineSelector";
import { homeMachineSummaries, visibleHomeMachine } from "../discord/homeMachineModel";
import { discordHomeList } from "../discord/discordHomeList";
import { cn } from "../../lib/cn";
import { EmptyState } from "../../components/EmptyState";
import { MaterialFloatingActionButton } from "../../components/MaterialFloatingActionButton";
import {
  searchedComputer,
  type WorkspaceEnvironment,
  type WorkspaceState,
} from "../../state/workspaceModel";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { nativeHeaderScrollEdgeEffects } from "../../native/scrollEdgeEffects";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { useNativeWorkspaceColumnsSupported } from "../../native/NativeWorkspaceColumns";
import { useThreadSearch } from "../../state/queries";
import { useThreadJumpShortcuts } from "../keyboard/threadKeyboardShortcuts";
import { usePendingThreadOrder } from "../../state/thread-order";
import { useVisibleMinuteClock } from "../threads/use-visible-second-clock";
import { environmentServerConfigsAtom } from "../../state/server";
import { shownPhasesAtom, threadListEnvironmentsAtom } from "../../state/presentation";
import { AppText as Text } from "../../components/AppText";
import { preloadPendingPhoneThread, preloadPhoneThread } from "../../state/threads";
import { SessionBoxTile } from "../sessionBoxes/SessionBoxTile";
import { harnessMascotAgentId } from "@t3tools/shared/harnessMascots";
import {
  buildSessionBoxListItems,
  homeListItemsAreEqual,
  resolveSessionBoxMenuActions,
  type HomeListItem,
  type SessionBoxEntry,
} from "../sessionBoxes/sessionBoxListItems";
import { useHomeListLayout } from "../sessionBoxes/useHomeListLayout";
import { HomeChatTabs, homeChatTabShows, useHomeChatTabs } from "../chatTabs/ChatTabs";
import { TerminalSessionsPanel } from "../terminalSessions/TerminalSessionsPanel";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { useQueuedThreadKeys } from "../../state/use-thread-outbox";
import {
  ThreadListV2PendingRow,
  ThreadListV2Row,
  ThreadListV2SectionLabel,
  ThreadListV2SnoozedShelfHeader,
} from "../threads/thread-list-v2-items";
import { useThreadRowProviderInstanceResolver } from "../threads/thread-provider-instance";
import {
  createOrderHoldController,
  type OrderHoldController,
} from "@t3tools/client-runtime/state/thread-sort";
import {
  buildThreadListV2Items,
  mergeMobileThreadSearchResults,
  getThreadListV2OrderedSection,
  buildThreadListV2ListItems,
  resolveThreadListV2Status,
  threadListV2WaitsOnYou,
  withThreadListV2SectionLabels,
  type ThreadListV2ListItem,
  type ThreadListV2SectionListItem,
} from "../threads/threadListV2";
import { useThreadListV2ShelfPreferences } from "../threads/use-thread-list-v2-shelf-preferences";
import { refreshHomeThreads } from "./home-refresh";
import { deriveHomeEmptyState } from "./home-empty-state";
import {
  captureHomeFirstScreenSnapshot,
  homeFirstScreenFilterKey,
  homeFirstScreenSignature,
  readHomeBootFirstScreenSync,
  restorePendingHomeRows,
  restorePendingHomeCapabilities,
} from "./home-boot-snapshot";
import {
  holdLaunchSplashForHomeRows,
  markLaunchSplashHomeBootSnapshotRowsRendered,
  settleLaunchSplashHomeRows,
} from "./home-launch-splash";
import { updateBootSnapshot } from "../../persistence/boot-snapshot";
import { createSwipeRowActivation } from "./swipe-row-activation";
import { SwipeableScrollGateProvider, useSwipeableScrollGate } from "./thread-swipe-actions";
import { useMaterialFabScroll } from "./MaterialFabScrollContext";
import { OutboxRecovery } from "./OutboxRecovery";
import { useWorkspaceTabs } from "../workspace/WorkspaceTabsContext";
import type { PreviewCounts } from "../../state/shell-preview";

/* ─── Types ──────────────────────────────────────────────────────────── */

interface HomeScreenProps {
  readonly previewCounts?: PreviewCounts;
  readonly readOnlyEnvironmentIds?: ReadonlySet<import("@t3tools/contracts").EnvironmentId>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly childThreads?: ReadonlyArray<EnvironmentThreadShell>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly catalogState: WorkspaceState;
  readonly environments: ReadonlyArray<
    Pick<
      WorkspaceEnvironment,
      "environmentId" | "connectionState" | "environmentLabel" | "isEnabled"
    >
  >;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly onAddConnection: () => void;
  readonly onOpenSettings: () => void;
  readonly onStartNewTask: () => void;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSetThreadAutoSettle: (
    thread: EnvironmentThreadShell,
    enabled: boolean,
  ) => Promise<boolean>;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onSnoozeThread: (
    thread: EnvironmentThreadShell,
    snoozedUntil: string,
  ) => Promise<boolean>;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onPinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onMoveThread: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => Promise<boolean>;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
}

/* ─── Layout constants ───────────────────────────────────────────────── */

// v2 rows are mixed-height: the old cards measured ~74dp single-line and
// ~94dp two-line on device (252px on the Pixel 10 Pro screenshot); dropping
// their ~23dp project line leaves ~51dp and ~71dp. The estimate seeds the
// recycler's initial container count,
// `ceil((scrollLength + 2 * INITIAL_DRAW_DISTANCE) / estimate)` with the
// initial draw distance capped at 50, so an estimate at or below the average
// row height starts the pool at or above the item count for the short lists
// that LegendList otherwise keeps pooling to exactly its item count — that is
// what stopped the dev-mode "no unused container available" warning on the
// seeded short-list device passes. It is a mitigation, not an elimination:
// after first layout the full drawDistance applies, and a sudden expansion
// past the pooled headroom (~25+ items appearing at once) still creates a
// container on demand with the dev-only warning one pass ahead of the
// measured-height pool expansion. A tallest-row estimate fired that warning on
// every ordinary shelf expand, so the average wins.
const ESTIMATED_THREAD_LIST_V2_ROW_HEIGHT = 56;
// Rows away from the viewport are cheap dormant frames (see
// swipe-row-activation), so render further ahead: a fast fling then reaches
// rows that are already built instead of rows still being rebuilt.
const THREAD_LIST_V2_DRAW_DISTANCE = 1_000;
// Session box grid: gap between boxes and the list's side margin.
const BOX_GAP = 10;
const BOX_EDGE = 14;
/**
 * Top spacing between the list and the Android custom header. The Android
 * header is rendered in-flow above this screen and
 * already consumes the top safe-area inset, so the list only needs breathing
 * room here.
 */

function HomeTopContentSpacer() {
  return <View className="h-4" />;
}

function HomeScrollView(props: ComponentProps<typeof ScrollView>) {
  const insets = useSafeAreaInsets();
  const primaryColumn = use(NativePrimaryColumnContext);
  const [uiMode] = useUiMode();
  // The resting offset clears the bar until the owner first drags. UIKit moves the list
  // whenever this prop's value changes, and the bar hides and returns while the list
  // scrolls, changing the top inset: following it then threw the list to the top.
  const [draggedAtTop, setDraggedAtTop] = useState<number | null>(null);
  const restingTop = draggedAtTop ?? insets.top;
  if (Platform.OS !== "ios") return <ScrollView {...props} />;

  // v5 needs the actual content scroll view registered with its screen controller.
  // The layout observer and header siblings prevent UIKit from finding it implicitly.
  return (
    <ScrollViewMarker
      style={{ flex: 1 }}
      scrollEdgeEffects={{
        ...nativeHeaderScrollEdgeEffects(Platform.OS, Platform.Version),
        // Retain the existing sidebar fade on iOS 26; iOS 27 uses the native bar material.
        top: Number.parseInt(String(Platform.Version), 10) >= 27 ? "automatic" : "soft",
      }}
    >
      <ScrollView
        {...props}
        // UIKit's scroll-edge material needs the scroll view's own surface color.
        className={cn(
          props.className,
          primaryColumn || uiMode === "discord" ? "bg-drawer" : "bg-screen",
        )}
        // Use the column's measured inset so UIKit recognizes the resting top.
        // Padding visually clears the bar but leaves the native scroll offset
        // past its edge, activating scroll-edge protection before any scroll.
        automaticallyAdjustContentInsets={false}
        contentInsetAdjustmentBehavior="never"
        onScrollBeginDrag={(event) => {
          if (draggedAtTop === null) setDraggedAtTop(insets.top);
          props.onScrollBeginDrag?.(event);
        }}
        contentOffset={props.contentOffset ?? { x: 0, y: -restingTop }}
      />
    </ScrollViewMarker>
  );
}

function renderHomeScrollView(props: ScrollViewProps) {
  // FlatList clones this element with its cells and ref. Keep the marker inside
  // the component so those cells remain children of the actual ScrollView.
  return <HomeScrollView {...props} />;
}

// The gesture hooks memoize on this object, so an inline literal made a new gesture on every
// Home render, and with it a new prop for every visible row.
const HOME_SCROLL_GESTURE_CONFIG = { disableReanimated: true } as const;

/* ─── Main screen ────────────────────────────────────────────────────── */

export function HomeScreen(props: HomeScreenProps) {
  const threads = useMemo(() => groupComparisonThreads(props.threads), [props.threads]);
  return <HomeScreenContent {...props} threads={threads} />;
}

function HomeScreenContent(allProps: HomeScreenProps) {
  const privateLabel = usePrivacyLabel();
  const { selectThread, layout } = useAdaptiveWorkspaceLayout();
  const [uiMode] = useUiMode();
  const discord = uiMode === "discord";
  const [storedMachine, selectMachine] = useHomeMachine();
  const machines = useMemo(
    () => homeMachineSummaries(allProps.threads, allProps.previewCounts),
    [allProps.threads, allProps.previewCounts],
  );
  const unknownCountEnvironments = useMemo(
    () =>
      new Set(
        [...(allProps.previewCounts ?? [])]
          .filter(([, counts]) => counts === null)
          .map(([id]) => id),
      ),
    [allProps.previewCounts],
  );
  const selectedMachine = visibleHomeMachine(
    storedMachine,
    discord
      ? new Map([
          ...machines,
          ...allProps.environments.map(
            (environment) =>
              [
                environment.environmentId,
                machines.get(environment.environmentId) ?? { needsYou: 0, unread: false },
              ] as const,
          ),
        ])
      : machines,
  );
  const filteredThreads = useMemo(
    () =>
      selectedMachine === null
        ? allProps.threads
        : allProps.threads.filter((thread) => thread.environmentId === selectedMachine),
    [allProps.threads, selectedMachine],
  );
  const filteredPending = useMemo(
    () =>
      selectedMachine === null
        ? allProps.pendingTasks
        : allProps.pendingTasks.filter((task) => task.environmentId === selectedMachine),
    [allProps.pendingTasks, selectedMachine],
  );
  // Chat tabs narrow the list to one tab's chats; search always covers every tab.
  const shownPhases = useAtomValue(shownPhasesAtom);
  const connectionPhases = useMemo(
    () =>
      new Map(
        allProps.environments.map((environment) => [
          environment.environmentId,
          shownPhases.get(environment.environmentId) ?? environment.connectionState,
        ]),
      ),
    [allProps.environments, shownPhases],
  );
  const chatTabs = useHomeChatTabs(filteredThreads, connectionPhases, selectedMachine);
  const bootFilterKey = homeFirstScreenFilterKey(selectedMachine, chatTabs.selected);
  // A fast Mac must not erase a remote host's rows while its shell is loading,
  // including when only one of the two on-disk caches is usable.
  const beforeCatalog = !allProps.environments.length && !allProps.threads.length;
  const pendingHosts = beforeCatalog ? undefined : allProps.readOnlyEnvironmentIds;
  const restoringHome = beforeCatalog || (pendingHosts?.size ?? 0) > 0;
  const bootFirstScreen =
    restoringHome && allProps.searchQuery.trim().length === 0
      ? readHomeBootFirstScreenSync(bootFilterKey)
      : null;
  const effectiveThreads = useMemo(
    () => restorePendingHomeRows(filteredThreads, bootFirstScreen?.threads, pendingHosts),
    [filteredThreads, bootFirstScreen, pendingHosts],
  );
  const usingBootFirstScreen = effectiveThreads !== filteredThreads;
  const props = { ...allProps, threads: effectiveThreads, pendingTasks: filteredPending };
  const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<string>>(
    () => new Set(["Snoozed", "Settled"]),
  );
  const usesNativeWorkspaceColumns = useNativeWorkspaceColumnsSupported();
  const workspace = useWorkspaceTabs();
  const [initialScrollOffset] = useState(() => workspace?.getScrollOffset("threads") ?? 0);
  const primaryColumn = use(NativePrimaryColumnContext);
  const contentBackground = discord || primaryColumn ? "bg-drawer" : "bg-screen";
  const containerClassName = cn(
    "flex-1",
    Platform.OS === "android" ? "bg-header" : contentBackground,
  );
  const columnMetrics = useNativeColumnLayoutMetrics();
  const selectedThreadKey = primaryColumn?.selectedThreadKey ?? null;
  const { beside, openBeside } = useBesideChat(
    allProps.threads,
    layout.usesSplitView && !usingBootFirstScreen && !allProps.searchQuery.trim()
      ? selectedThreadKey
      : null,
    allProps.onSelectThread,
  );
  const fullSwipeWidth = primaryColumn && columnMetrics ? columnMetrics.width - 20 : undefined;
  const queuedThreadKeys = useQueuedThreadKeys();
  const openSwipeableRef = useRef<SwipeableMethods | null>(null);
  // Let trackpad scrolling coexist with each row's horizontal swipe gesture.
  // This gesture only declares the native scroll relation. Keeping its event
  // handler on JS avoids freezing Reanimated handler refs shared with swipe rows.
  const homeScrollGesture = useNativeGesture(HOME_SCROLL_GESTURE_CONFIG);
  const insets = useSafeAreaInsets();
  const { fabClearance } = useAndroidControlSizing();
  const screenMetrics = useNativeLayoutMetrics();
  // The home column is not inset (see its route options): the list pads itself.
  const contentSideInsets = usesNativeWorkspaceColumns
    ? (columnMetrics ?? screenMetrics)?.safeArea
    : Platform.OS === "ios"
      ? { left: insets.left, right: insets.right }
      : undefined;
  // UIKit's column safe area already includes its bottom toolbar.
  const iosBottomClearance = Math.max(
    columnMetrics?.safeArea.bottom ?? insets.bottom,
    24,
    workspace?.bottomClearance ?? 0,
  );
  const searchEnvironmentIds = useMemo(
    () =>
      props.environments
        .filter((environment) => environment.connectionState === "connected")
        .map((environment) => environment.environmentId),
    [props.environments],
  );
  const [refreshing, setRefreshing] = useState(false);
  const refreshInFlight = useRef(false);
  const refreshThreads = useCallback(() => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    void refreshHomeThreads(searchEnvironmentIds)
      .catch((error: unknown) => {
        Alert.alert(
          "Could not refresh chats",
          error instanceof Error ? error.message : "Try again.",
        );
      })
      .finally(() => {
        refreshInFlight.current = false;
        setRefreshing(false);
      });
  }, [searchEnvironmentIds]);
  const threadSearch = useThreadSearch(
    searchEnvironmentIds,
    chatTabs.selected === CLAUDE_RC_TAB ? "" : props.searchQuery,
  );
  const workflowHiddenKeys = useMemo(
    () => workflowListHiddenKeys(props.childThreads ?? props.threads),
    [props.childThreads, props.threads],
  );
  const botThreadKeys = useBotThreadKeys();
  const searchMatches = useMemo(
    () =>
      threadSearch.matches.filter(
        (match) =>
          !workflowHiddenKeys.has(threadSearchMatchKey(match)) &&
          !isBotThreadKey(botThreadKeys, match),
      ),
    [threadSearch.matches, workflowHiddenKeys, botThreadKeys],
  );
  const threadSearchMatchByKey = useMemo(
    () => new Map(searchMatches.map((match) => [threadSearchMatchKey(match), match] as const)),
    [searchMatches],
  );
  const projects = useProjects();
  const effectiveProjects = useMemo(
    () => restorePendingHomeRows(projects, bootFirstScreen?.projects, pendingHosts),
    [projects, bootFirstScreen, pendingHosts],
  );
  const projectByKey = useMemo(
    () =>
      new Map(
        effectiveProjects.map(
          (project) => [`${project.environmentId}:${project.id}`, project] as const,
        ),
      ),
    [effectiveProjects],
  );
  const searchContextOf = useCallback(
    (thread: EnvironmentThreadShell) =>
      threadSearchContextTerms(
        thread,
        projectByKey.get(`${thread.environmentId}:${thread.projectId}`),
      ),
    [projectByKey],
  );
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

  const handleScrollBeginDrag = useCallback(() => {
    openSwipeableRef.current?.close();
  }, []);
  const onMaterialFabScroll = useMaterialFabScroll();
  const listRef = useRef<LegendListRef>(null);
  // Insights live past the end of the chats: a spacer keeps them below the first screen
  // of a short list, they mount once the list has settled and they are near, and each
  // card arrives as it scrolls into view.
  // Made once, from the resting offset at mount; scroll events keep it current.
  const [insightsViewport] = useState(() =>
    createInsightsViewport(Platform.OS === "ios" ? -insets.top : 0),
  );
  const [insightsRevealed, setInsightsRevealed] = useState(false);
  const insightsRevealPending = useRef(false);
  const revealInsights = useCallback(() => {
    if (insightsRevealPending.current) return;
    insightsRevealPending.current = true;
    setTimeout(() => setInsightsRevealed(true), 450);
  }, []);
  const insightsAnchorRef = useRef<ViewInstance>(null);
  const listEndRef = useRef<ViewInstance>(null);
  const [insightsSpacer, setInsightsSpacer] = useState(0);
  const placeInsights = useCallback(() => {
    // Where the chats end with the list at rest: Insights start no higher than the bottom edge.
    listEndRef.current?.measureInWindow((_x, y) => {
      const atRest = y + insightsViewport.offset() + (Platform.OS === "ios" ? insets.top : 0);
      const spacer = Math.max(0, Math.round(Dimensions.get("window").height - atRest));
      setInsightsSpacer((current) => (Math.abs(current - spacer) > 4 ? spacer : current));
    });
  }, [insets.top, insightsViewport]);
  const checkInsightsInView = useCallback(() => {
    placeInsights();
    insightsViewport.remeasure();
    if (insightsRevealPending.current) return;
    insightsAnchorRef.current?.measureInWindow((_x, y, _width, height) => {
      // Near is enough to mount: the cards are ready by the time they scroll in.
      if (height > 0 && y < Dimensions.get("window").height * 1.4) revealInsights();
    });
  }, [insightsViewport, placeInsights, revealInsights]);
  // Rows settle into their measured heights over the first moments, moving the anchor
  // without a scroll or a layout of its own: look again while they do.
  useEffect(() => {
    const timers = [700, 1500, 3000].map((delay) => setTimeout(checkInsightsInView, delay));
    return () => timers.forEach(clearTimeout);
  }, [checkInsightsInView]);
  const listVisibleMarked = useRef(false);
  const homeRowsCommittedMarked = useRef(false);
  const homeRowsLoadedMarked = useRef(false);
  const [visibleRequest, setVisibleRequest] = useState<Pick<
    EnvironmentThreadShell,
    "id" | "environmentId"
  > | null>(null);
  const markListVisible = useCallback<NonNullable<OnViewableItemsChanged<HomeListItem>>>(
    ({ viewableItems }) => {
      if (
        !listVisibleMarked.current &&
        viewableItems.some(({ item }) => item.type === "v2-thread" || item.type === "box-row")
      ) {
        listVisibleMarked.current = true;
        markLoad("home.list.visible");
        settleLaunchSplashHomeRows();
        if (!homeRowsLoadedMarked.current) {
          homeRowsLoadedMarked.current = true;
          perfProbe?.mark("home-rows-loaded");
        }
      }
      if (Platform.OS !== "ios" || Platform.isPad) return;
      let pending: EnvironmentThreadShell | null = null;
      for (const { item } of viewableItems) {
        if (item.type === "v2-thread" && item.item.thread.hasPendingUserInput) {
          pending = item.item.thread;
        } else if (item.type === "box-row") {
          pending = item.entries.find(({ thread }) => thread.hasPendingUserInput)?.thread ?? null;
        }
        if (pending) break;
      }
      setVisibleRequest((current) =>
        current?.environmentId === pending?.environmentId && current?.id === pending?.id
          ? current
          : pending,
      );
    },
    [],
  );
  const pendingEnvironment = visibleRequest?.environmentId;
  const pendingThread = visibleRequest?.id;
  const connected = allProps.environments.some(
    (environment) =>
      environment.environmentId === pendingEnvironment &&
      environment.connectionState === "connected",
  );
  const preloadedOnVisit = useRef(false);
  useFocusEffect(
    useCallback(() => {
      preloadedOnVisit.current = false;
    }, []),
  );
  useFocusEffect(
    useCallback(() => {
      if (!connected || !pendingEnvironment || !pendingThread) return;
      if (preloadedOnVisit.current) return;
      let stop: (() => void) | undefined;
      // Let a quick scroll or an immediate chat selection win the link.
      const timer = setTimeout(() => {
        stop = preloadPendingPhoneThread(pendingEnvironment, pendingThread);
        if (stop) preloadedOnVisit.current = true;
      }, 400);
      return () => {
        clearTimeout(timer);
        stop?.();
      };
    }, [connected, pendingEnvironment, pendingThread]),
  );
  const searchMode = workspace?.state.tabs.threads.searchMode;
  const restoredOffset = workspace?.state.tabs.threads.scrollOffset;
  useEffect(() => {
    if (searchMode !== "resting" || restoredOffset === undefined) return;
    listRef.current?.scrollToOffset({
      offset: restoredOffset - (Platform.OS === "ios" ? insets.top : 0),
      animated: false,
    });
  }, [searchMode, insets.top, restoredOffset]);
  const swipeRowActivation = useMemo(() => createSwipeRowActivation(), []);
  const activateVisibleRows = useCallback(
    (rows: ReadonlyArray<{ readonly key: string }>) => {
      const state = listRef.current?.getState();
      if (state === undefined || !(state.end >= 0)) return;
      swipeRowActivation.activate(
        rows.slice(Math.max(0, state.start - 2), state.end + 3).map((row) => row.key),
      );
    },
    [swipeRowActivation],
  );
  // Status-bar, accessibility and programmatic scrolls never arm the scroll
  // gate, so every scroll also activates the visible rows once it settles.
  const activationTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(activationTimerRef.current), []);
  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      onMaterialFabScroll?.(event);
      insightsViewport.setOffset(event.nativeEvent.contentOffset.y);
      if (workspace)
        workspace.recordScrollOffset(
          "threads",
          Math.max(0, event.nativeEvent.contentOffset.y + (Platform.OS === "ios" ? insets.top : 0)),
        );
      clearTimeout(activationTimerRef.current);
      activationTimerRef.current = setTimeout(() => {
        activateVisibleRows(listRef.current?.getState().data ?? []);
        checkInsightsInView();
      }, 200);
    },
    [
      activateVisibleRows,
      checkInsightsInView,
      insightsViewport,
      onMaterialFabScroll,
      workspace,
      insets.top,
    ],
  );
  const [heldMainOrderKeys, setHeldMainOrderKeys] = useState<ReadonlyArray<string> | null>(null);
  const shownMainKeysRef = useRef<ReadonlyArray<string>>([]);
  const orderHoldRef = useRef<OrderHoldController | null>(null);
  useEffect(() => {
    const controller = createOrderHoldController({
      scrollSettleMs: 450,
      idleReleaseMs: 4_000,
      onHold: () => setHeldMainOrderKeys((current) => current ?? shownMainKeysRef.current),
      onRelease: () => setHeldMainOrderKeys(null),
      setTimeoutFn: setTimeout,
      clearTimeoutFn: clearTimeout,
    });
    orderHoldRef.current = controller;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") controller.forceRelease();
    });
    return () => {
      subscription.remove();
      controller.dispose();
      orderHoldRef.current = null;
    };
  }, []);
  useFocusEffect(useCallback(() => () => orderHoldRef.current?.forceRelease(), []));
  const trackListTouches = useCallback(
    (event: GestureResponderEvent, started: boolean) => {
      const { changedTouches, touches } = event.nativeEvent;
      swipeRowActivation.trackTouches(
        started ? changedTouches.map((touch) => String(touch.identifier)) : [],
        touches.map((touch) => String(touch.identifier)),
      );
      if (started) {
        orderHoldRef.current?.beginPointer();
      } else if (touches.length === 0) {
        orderHoldRef.current?.endPointer();
      }
    },
    [swipeRowActivation],
  );
  const handleOrderAwareScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      orderHoldRef.current?.markScroll();
      handleListScroll(event);
    },
    [handleListScroll],
  );
  const handleOrderAwareScrollBeginDrag = useCallback(() => {
    orderHoldRef.current?.markScroll();
    handleScrollBeginDrag();
  }, [handleScrollBeginDrag]);
  const { swipeEnabled, scrollGateHandlers } = useSwipeableScrollGate({
    onScroll: handleOrderAwareScroll,
    onScrollBeginDrag: handleOrderAwareScrollBeginDrag,
  });
  useEffect(() => {
    orderHoldRef.current?.setScrollGate(!swipeEnabled);
  }, [swipeEnabled]);

  const hasSearchQuery = props.searchQuery.trim().length > 0;
  const handleSnoozeThread = useCallback(
    (thread: EnvironmentThreadShell, snoozedUntil: string) => {
      void props.onSnoozeThread(thread, snoozedUntil);
    },
    [props.onSnoozeThread],
  );
  const handleUnsnoozeThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      void props.onUnsnoozeThread(thread);
    },
    [props.onUnsnoozeThread],
  );
  const handlePinThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      void props.onPinThread(thread);
    },
    [props.onPinThread],
  );
  const handleMoveThread = useCallback(
    (thread: EnvironmentThreadShell, direction: ThreadMoveDestination) => {
      void props.onMoveThread(thread, direction);
    },
    [props.onMoveThread],
  );
  const handleUnpinThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      void props.onUnpinThread(thread);
    },
    [props.onUnpinThread],
  );
  const handleRegenerateThreadTitle = useCallback(
    (thread: EnvironmentThreadShell) => {
      void props.onRegenerateThreadTitle(thread);
    },
    [props.onRegenerateThreadTitle],
  );
  const handleRenameThread = useCallback(
    (thread: EnvironmentThreadShell) => props.onRenameThread(thread),
    [props.onRenameThread],
  );
  const handleDeleteThread = props.onDeleteThread;
  const {
    loaded: shelfPreferencesLoaded,
    settledShelfExpanded,
    toggleSettledShelf,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
  } = useThreadListV2ShelfPreferences();
  // The queued-start and snooze helpers need a clock while the list stays visible and active.
  const nowMinuteMs = useVisibleMinuteClock(true);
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
    settlementEnvironmentIds: liveSettlementEnvironmentIds,
    snoozeEnvironmentIds: liveSnoozeEnvironmentIds,
    pinningEnvironmentIds: livePinningEnvironmentIds,
    pinReorderEnvironmentIds,
    titleRegenerationEnvironmentIds,
  } = listEnvironments;
  const settlementEnvironmentIds = useMemo(
    () =>
      restorePendingHomeCapabilities(
        liveSettlementEnvironmentIds,
        bootFirstScreen?.settlementEnvironmentIds,
        pendingHosts,
      ),
    [liveSettlementEnvironmentIds, bootFirstScreen, pendingHosts],
  );
  const snoozeEnvironmentIds = useMemo(
    () =>
      restorePendingHomeCapabilities(
        liveSnoozeEnvironmentIds,
        bootFirstScreen?.snoozeEnvironmentIds,
        pendingHosts,
      ),
    [liveSnoozeEnvironmentIds, bootFirstScreen, pendingHosts],
  );
  const pinningEnvironmentIds = useMemo(
    () =>
      restorePendingHomeCapabilities(
        livePinningEnvironmentIds,
        bootFirstScreen?.pinningEnvironmentIds,
        pendingHosts,
      ),
    [livePinningEnvironmentIds, bootFirstScreen, pendingHosts],
  );
  const resolveProviderInstance = useThreadRowProviderInstanceResolver(providersByEnvironmentId);
  const pendingOrder = usePendingThreadOrder(nowMinute, snoozeWakeTick);
  // Up/down menu availability for every pinned row, computed once per rebuild
  // (see computeThreadMoveAvailability): per-thread planner calls made list
  // construction quadratic, and this list rebuilds on every minute tick. The
  // rest of the list orders itself by activity, so only pins can move.
  const threadMoveAvailability = useMemo(
    () =>
      computeThreadMoveAvailability({
        allThreads: props.threads,
        section: "pinned",
        pendingOrder,
        reorderableEnvironmentIds: pinReorderEnvironmentIds,
        ordered: getThreadListV2OrderedSection({
          threads: props.threads,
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
      props.threads,
      pendingOrder,
      queuedThreadKeys,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      nowMinute,
      snoozeWakeTick,
    ],
  );
  // Keep an opened Needs-you chat in place until the user selects another chat.
  const [heldOpenNeedsYou, setHeldOpenNeedsYou] = useState<{
    readonly key: string | null;
    readonly held: boolean;
  }>({ key: null, held: false });
  const visibleThreads = useMemo(
    () =>
      props.threads.filter(
        (thread) =>
          thread.archivedAt === null &&
          (hasSearchQuery || homeChatTabShows(chatTabs.selected, chatTabs.tabs, thread)),
      ),
    [chatTabs.selected, chatTabs.tabs, hasSearchQuery, props.threads],
  );
  const openNeedsYouHeld =
    heldOpenNeedsYou.key === selectedThreadKey
      ? heldOpenNeedsYou.held
      : (() => {
          if (selectedThreadKey === null) return false;
          const open = visibleThreads.find(
            (thread) => `${thread.environmentId}:${thread.id}` === selectedThreadKey,
          );
          if (!open) return false;
          const status = resolveThreadListV2Status(open);
          return threadListV2WaitsOnYou(open, status, Date.parse(`${nowMinute}:00.000Z`));
        })();
  if (heldOpenNeedsYou.key !== selectedThreadKey) {
    setHeldOpenNeedsYou({ key: selectedThreadKey, held: openNeedsYouHeld });
  }
  // Keep working sessions visible and fold settled history into its own shelf.
  const threadListV2Layout = useMemo(
    () =>
      buildThreadListV2Items({
        pendingOrder,
        threads: visibleThreads,
        searchQuery: props.searchQuery,
        searchContextOf,
        matches: threadSearchMatchByKey,
        settlementEnvironmentIds,
        snoozeEnvironmentIds,
        queuedThreadKeys,
        now: new Date().toISOString(),
        settledShelfExpanded: discord || settledShelfExpanded,
        snoozedShelfExpanded: discord || snoozedShelfExpanded,
        selectedThreadKey,
        heldNeedsYouKey: openNeedsYouHeld ? selectedThreadKey : null,
        heldMainOrderKeys,
      }),
    [
      discord,
      heldMainOrderKeys,
      openNeedsYouHeld,
      pendingOrder,
      selectedThreadKey,
      queuedThreadKeys,
      nowMinute,
      snoozeWakeTick,
      settledShelfExpanded,
      snoozedShelfExpanded,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      props.searchQuery,
      searchContextOf,
      threadSearchMatchByKey,
      visibleThreads,
    ],
  );
  useEffect(() => {
    shownMainKeysRef.current = threadListV2Layout.items
      .filter((item) => !item.pinned && !item.snoozed && !item.settled)
      .map((item) => `${item.thread.environmentId}:${item.thread.id}`);
  }, [threadListV2Layout.items]);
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
  // Queued tasks are not thread shells, so the v2 partition never sees them;
  // they are spliced in below live work and stay visible and deletable while
  // their environment is offline. Same search filter as the list itself.
  const v2SearchQuery = props.searchQuery.trim().toLocaleLowerCase();
  const v2PendingTasks = useMemo(
    () =>
      v2SearchQuery.length === 0
        ? props.pendingTasks
        : props.pendingTasks.filter((pendingTask) =>
            pendingTask.title.toLocaleLowerCase().includes(v2SearchQuery),
          ),
    [props.pendingTasks, v2SearchQuery],
  );
  // Topic paintings come from the full unfiltered chat set so switching machines,
  // chat tabs, search queries, or collapsed shelves never re-picks a chat's picture.
  const allFaceThreads = useMemo(() => sessionBoxFaceThreads(allProps.threads), [allProps.threads]);
  const threadListV2Items = useMemo(
    () =>
      buildThreadListV2ListItems({
        layout: threadListV2Layout,
        pendingTasks: v2PendingTasks,
        settledShelfExpanded: discord || settledShelfExpanded,
        snoozedShelfExpanded: discord || snoozedShelfExpanded,
        snoozeLabelNow: `${nowMinute}:00.000Z`,
        queuedThreadKeys,
        moveAvailability: threadMoveAvailability,
        shelfPreferencesLoading: !shelfPreferencesLoaded,
        faceThreads: allFaceThreads,
      }),
    [
      allFaceThreads,
      nowMinute,
      queuedThreadKeys,
      threadMoveAvailability,
      shelfPreferencesLoaded,
      settledShelfExpanded,
      snoozedShelfExpanded,
      threadListV2Layout,
      v2PendingTasks,
    ],
  );

  // Session boxes group the resting list by status.
  const [homeLayout] = useHomeListLayout();
  const [listWidth, setListWidth] = useState(0);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const boxLayoutActive = !discord && homeLayout === "boxes";
  const boxSidePadding =
    (contentSideInsets?.left ?? 0) + (contentSideInsets?.right ?? 0) + (primaryColumn ? 16 : 0);
  const boxColumns = Math.max(
    3,
    Math.floor((listWidth - boxSidePadding - BOX_EDGE * 2 + BOX_GAP) / (124 + BOX_GAP)),
  );
  const boxSize =
    listWidth > 0
      ? Math.floor(
          (listWidth - boxSidePadding - BOX_EDGE * 2 - BOX_GAP * (boxColumns - 1)) / boxColumns,
        )
      : 0;
  const searchListItems = useMemo(
    () =>
      hasSearchQuery
        ? mergeMobileThreadSearchResults({
            items: threadListV2Items,
            matches: searchMatches,
            query: props.searchQuery,
            contextOf: searchContextOf,
          })
        : threadListV2Items,
    [hasSearchQuery, threadListV2Items, searchMatches, props.searchQuery, searchContextOf],
  );
  const homeListItems = useMemo<ReadonlyArray<HomeListItem>>(
    () =>
      hasSearchQuery
        ? searchListItems
        : discord
          ? discordHomeList(
              threadListV2Items,
              collapsedCategories,
              allProps.childThreads ?? [],
              connectionPhases,
            )
          : boxLayoutActive && boxSize > 0
            ? buildSessionBoxListItems({
                items: threadListV2Items,
                columns: boxColumns,
                now: Date.parse(`${nowMinute}:00.000Z`),
                connectionPhases,
              })
            : withThreadListV2SectionLabels(threadListV2Items),
    [
      discord,
      collapsedCategories,
      allProps.childThreads,
      boxLayoutActive,
      boxColumns,
      boxSize,
      nowMinute,
      connectionPhases,
      threadListV2Items,
      hasSearchQuery,
      searchListItems,
    ],
  );
  const environmentLabels = useEnvironmentDisplayLabels();
  const machineLabelFor = useCallback(
    (thread: EnvironmentThreadShell) =>
      serverConfigs.size > 1 ? (environmentLabels.get(thread.environmentId) ?? null) : null,
    [serverConfigs, environmentLabels],
  );
  const openBoxActions = useCallback(
    (entry: SessionBoxEntry) => {
      const thread = entry.thread;
      const runForKind = {
        open: () => props.onSelectThread(thread),
        pin: () => void props.onPinThread(thread),
        unpin: () => void props.onUnpinThread(thread),
        settle: () => void props.onSettleThread(thread),
        unsettle: () => void props.onUnsettleThread(thread),
        unsnooze: () => void props.onUnsnoozeThread(thread),
        rename: () => props.onRenameThread(thread),
        archive: () => props.onArchiveThread(thread),
      };
      const actions = resolveSessionBoxMenuActions(entry, {
        pinningSupported: pinningEnvironmentIds.has(thread.environmentId),
        settlementSupported: settlementEnvironmentIds.has(thread.environmentId),
        snoozeSupported: snoozeEnvironmentIds.has(thread.environmentId),
      }).map((action) => ({
        label: action.label,
        destructive: action.destructive,
        run: runForKind[action.kind],
      }));
      if (Platform.OS === "ios") {
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: privateLabel("Chat", thread.id, thread.title),
            options: [...actions.map((action) => action.label), "Cancel"],
            cancelButtonIndex: actions.length,
            destructiveButtonIndex: actions.findIndex((action) => action.destructive === true),
          },
          (index) => actions[index]?.run(),
        );
        return;
      }
      Alert.alert(privateLabel("Chat", thread.id, thread.title), undefined, [
        ...actions.map((action) => ({
          text: action.label,
          onPress: action.run,
          ...(action.destructive ? { style: "destructive" as const } : {}),
        })),
        { text: "Cancel", style: "cancel" as const },
      ]);
    },
    [pinningEnvironmentIds, privateLabel, props, settlementEnvironmentIds, snoozeEnvironmentIds],
  );

  const { remember: rememberSearch } = useChatSearchHistory();
  const selectMessageSearchResult = useCallback(
    (thread: Parameters<typeof selectThread>[0]) => {
      rememberSearch(props.searchQuery);
      selectThread(thread);
    },
    [props.searchQuery, rememberSearch, selectThread],
  );
  const selectSearchThread = useCallback(
    (thread: EnvironmentThreadShell) => {
      const match = threadSearchMatchByKey.get(
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      );
      appAtomRegistry.set(pendingThreadSearchJumpAtom, match?.messageId ? match : null);
      rememberSearch(props.searchQuery);
      props.onSelectThread(thread);
    },
    [props.onSelectThread, props.searchQuery, rememberSearch, threadSearchMatchByKey],
  );
  useThreadJumpShortcuts(searchListItems, selectSearchThread);
  // Rows get one callback for the screen's lifetime that reads the current search matches when
  // tapped. Rebuilding it whenever the list changed re-rendered every visible row.
  const latestSelectSearchThread = useRef(selectSearchThread);
  useLayoutEffect(() => {
    latestSelectSearchThread.current = selectSearchThread;
  });
  const selectRowThread = useCallback(
    (thread: EnvironmentThreadShell) => latestSelectSearchThread.current(thread),
    [],
  );
  useEffect(() => {
    if (swipeEnabled) activateVisibleRows(homeListItems);
  }, [activateVisibleRows, swipeEnabled, homeListItems]);

  const renderV2Item = useCallback(
    ({ item }: { readonly item: ThreadListV2ListItem | ThreadListV2SectionListItem }) => {
      if (item.type === "v2-section") {
        return (
          <ThreadListV2SectionLabel
            label={item.label}

            pane={primaryColumn ? "sidebar" : "screen"}
          />
        );
      }
      if (item.type === "v2-pending") {
        return (
          <ThreadListV2PendingRow
            pendingTask={item.pendingTask}
            onSelectPendingTask={props.onSelectPendingTask}
            onDeletePendingTask={props.onDeletePendingTask}
          />
        );
      }
      if (item.type === "v2-settled-shelf") {
        return (
          <ThreadListV2SnoozedShelfHeader
            label="Settled"
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            searchExpanded={item.searchExpanded}
            onToggle={toggleSettledShelf}
          />
        );
      }
      if (item.type === "v2-snoozed-shelf") {
        return (
          <ThreadListV2SnoozedShelfHeader
            count={item.count}
            disabled={item.disabled}
            expanded={item.expanded}
            searchExpanded={item.searchExpanded}
            onToggle={toggleSnoozedShelf}
          />
        );
      }
      const thread = item.item.thread;
      return (
        <ThreadListV2Row
          onOpenBeside={openBeside}
          readOnly={props.readOnlyEnvironmentIds?.has(thread.environmentId)}
          pane={primaryColumn ? "sidebar" : "screen"}
          selected={scopedThreadKey(thread.environmentId, thread.id) === selectedThreadKey}
          fullSwipeWidth={fullSwipeWidth}
          onNewThreadOnBranch={props.onNewThreadOnBranch}
          thread={thread}
          face={item.face}
          hasQueuedMessages={item.hasQueuedMessages}
          snoozed={item.item.snoozed}
          settled={item.item.settled}
          settlementSupported={settlementEnvironmentIds.has(thread.environmentId)}
          onSettleThread={props.onSettleThread}
          onUnsettleThread={props.onUnsettleThread}
          onSetThreadAutoSettle={props.onSetThreadAutoSettle}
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
          onSelectThread={selectRowThread}
          onDeleteThread={handleDeleteThread}
          onArchiveThread={props.onArchiveThread}
          onRenameThread={handleRenameThread}
          onRegenerateThreadTitle={handleRegenerateThreadTitle}
          titleRegenerationSupported={titleRegenerationEnvironmentIds.has(thread.environmentId)}
          snoozeSupported={snoozeEnvironmentIds.has(thread.environmentId)}
          pinningSupported={pinningEnvironmentIds.has(thread.environmentId)}
          reorderSupported={pinReorderEnvironmentIds.has(thread.environmentId)}
          canMoveUp={item.canMoveUp}
          canMoveDown={item.canMoveDown}
          onSnoozeThread={handleSnoozeThread}
          onUnsnoozeThread={handleUnsnoozeThread}
          onPinThread={handlePinThread}
          onUnpinThread={handleUnpinThread}
          onMoveThread={handleMoveThread}
          onSwipeableClose={handleSwipeableClose}
          onSwipeableWillOpen={handleSwipeableWillOpen}
          simultaneousSwipeGesture={homeScrollGesture}
          activationKey={item.key}
        />
      );
    },
    [
      handleDeleteThread,
      handleMoveThread,
      handlePinThread,
      handleRegenerateThreadTitle,
      handleRenameThread,
      handleSnoozeThread,
      handleUnpinThread,
      handleUnsnoozeThread,
      handleSwipeableClose,
      handleSwipeableWillOpen,
      homeScrollGesture,
      pinningEnvironmentIds,
      pinReorderEnvironmentIds,
      props.onArchiveThread,
      props.readOnlyEnvironmentIds,
      props.onDeletePendingTask,
      props.onSelectPendingTask,
      selectRowThread,
      openBeside,
      props.searchQuery,
      primaryColumn,
      selectedThreadKey,
      fullSwipeWidth,
      props.onNewThreadOnBranch,
      resolveProviderInstance,
      providersByEnvironmentId,
      snoozeEnvironmentIds,
      threadSearchMatchByKey,
      titleRegenerationEnvironmentIds,
      toggleSnoozedShelf,
      toggleSettledShelf,
      settlementEnvironmentIds,
      props.onSettleThread,
      props.onUnsettleThread,
      props.onSetThreadAutoSettle,
      props.searchQuery,
    ],
  );
  const renderHomeItem = useCallback(
    ({ item }: { readonly item: HomeListItem }) => {
      if (item.type === "v2-search-match") {
        return (
          <ThreadSearchResultRow
            match={item.match}
            query={props.searchQuery}
            onSelectThread={selectMessageSearchResult}
          />
        );
      }
      if (item.type === "discord-heading") {
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.type === "discord-heading" && item.key !== "all" ? privateLabel("Computer", item.key, item.label) : item.label}, ${item.count} chats`}
            accessibilityState={{ expanded: item.expanded }}
            onPress={() =>
              setCollapsedCategories((previous) => {
                const next = new Set(previous);
                if (next.has(item.label)) next.delete(item.label);
                else next.add(item.label);
                return next;
              })
            }
            className="min-h-11 flex-row items-center gap-1 px-2 pt-3 pb-1"
            hitSlop={{ top: 3, bottom: 3 }}
          >
            <SymbolView
              name={item.expanded ? "chevron.down" : "chevron.right"}
              size={10}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              style={{ fontSize: 12, fontWeight: "600", letterSpacing: 0.24 }}
              className="flex-1 uppercase text-foreground-muted"
            >
              {item.type === "discord-heading" && item.key !== "all"
                ? privateLabel("Computer", item.key, item.label)
                : item.label}
            </Text>
            <Text style={{ fontSize: 12 }} className="pr-3 text-foreground-muted">
              {item.count}
            </Text>
          </Pressable>
        );
      }
      if (item.type === "box-heading") {
        return (
          <View style={{ paddingHorizontal: BOX_EDGE, paddingTop: 14, paddingBottom: 7 }}>
            <Text className="font-t3-semibold text-xs tracking-wide text-foreground-muted uppercase">
              {item.label}
              <Text className="font-t3-regular text-xs text-foreground-muted"> {item.count}</Text>
            </Text>
          </View>
        );
      }
      if (item.type === "box-row") {
        return (
          <View
            style={{
              flexDirection: "row",
              gap: BOX_GAP,
              paddingHorizontal: BOX_EDGE,
              paddingBottom: BOX_GAP,
            }}
          >
            {item.entries.map((entry) => {
              const key = scopedThreadKey(entry.thread.environmentId, entry.thread.id);
              const provider = resolveProviderInstance(entry.thread);
              return (
                <SessionBoxTile
                  disabled={props.readOnlyEnvironmentIds?.has(entry.thread.environmentId)}
                  key={key}
                  box={entry.box}
                  identity={entry.thread.id}
                  machineIdentity={entry.thread.environmentId}
                  title={entry.thread.title}
                  {...harnessMascotIdentity({
                    driver: provider?.driverKind ?? null,
                    instanceId:
                      entry.thread.runtime?.providerInstanceId ??
                      entry.thread.modelSelection.instanceId,
                    model: entry.thread.modelSelection.model,
                    agentId: harnessMascotAgentId(
                      provider?.driverKind,
                      serverConfigs.get(entry.thread.environmentId)?.settings.providerInstances[
                        entry.thread.runtime?.providerInstanceId ??
                          entry.thread.modelSelection.instanceId
                      ]?.config,
                    ),
                  })}
                  size={boxSize}
                  selected={key === selectedThreadKey}
                  pinned={entry.pinned}
                  machineLabel={machineLabelFor(entry.thread)}
                  match={entry.match}
                  onPressIn={() => preloadPhoneThread(entry.thread.environmentId, entry.thread.id)}
                  onPress={() => props.onSelectThread(entry.thread)}
                  onLongPress={() => {
                    if (!props.readOnlyEnvironmentIds?.has(entry.thread.environmentId))
                      openBoxActions(entry);
                  }}
                />
              );
            })}
          </View>
        );
      }
      return renderV2Item({ item });
    },
    [
      boxSize,
      privateLabel,
      props.searchQuery,
      selectMessageSearchResult,
      machineLabelFor,
      openBoxActions,
      props.onSelectThread,
      renderV2Item,
      props.readOnlyEnvironmentIds,
      resolveProviderInstance,
      selectedThreadKey,
      serverConfigs,
    ],
  );
  const v2KeyExtractor = useCallback((item: HomeListItem) => item.key, []);

  // FlatList/LegendList treat a changed extraData identity as "re-render every
  // visible row", so an inline object literal would invalidate all rows on
  // every HomeScreen render — and the minute clock must stay out of it for
  // the same reason: the clock text is precomputed per item instead.
  const v2ExtraData = useMemo(
    () => ({
      listEnvironments,
      searchQuery: props.searchQuery,
      selectedThreadKey,
      discord,
      threadSearchMatchByKey,
      readOnlyEnvironmentIds: props.readOnlyEnvironmentIds,
    }),
    [
      props.searchQuery,
      props.readOnlyEnvironmentIds,
      selectedThreadKey,
      listEnvironments,
      threadSearchMatchByKey,
      discord,
    ],
  );

  /* Empty states */
  // The signal must ignore the search: an active query that matches nothing
  // needs the in-list "No results" state, not the full-page "No threads yet".
  // Settled threads are unarchived live shells, so the archived-at check
  // already covers them.
  const hasAnyThreads =
    effectiveThreads.some((thread) => thread.archivedAt === null) ||
    allProps.pendingTasks.length > 0;
  const hasRenderableHomeRows =
    hasAnyThreads &&
    homeListItems.some((item) => item.type === "v2-thread" || item.type === "box-row");
  const lastCapturedBootSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasRenderableHomeRows) return;
    const release = holdLaunchSplashForHomeRows();
    return release;
  }, [hasRenderableHomeRows]);
  useEffect(() => {
    if (!hasRenderableHomeRows) return;
    if (usingBootFirstScreen) {
      markLaunchSplashHomeBootSnapshotRowsRendered();
    }
    if (perfProbe !== null && !homeRowsCommittedMarked.current) {
      homeRowsCommittedMarked.current = true;
      perfProbe.mark("home-rows-committed");
    }
  }, [hasRenderableHomeRows, usingBootFirstScreen]);
  useEffect(() => {
    // A partial list must never replace the complete first frame on disk.
    if (restoringHome || allProps.threads.length === 0 || hasSearchQuery) return;
    if (threadListV2Items.length === 0) return;
    const snapshot = captureHomeFirstScreenSnapshot({
      filterKey: bootFilterKey,
      items: threadListV2Items,
      projectByKey,
      settlementEnvironmentIds,
      snoozeEnvironmentIds,
      pinningEnvironmentIds,
    });
    if ((snapshot.shells?.length ?? 0) === 0) return;
    const sig = homeFirstScreenSignature(snapshot);
    if (sig === lastCapturedBootSigRef.current) return;
    lastCapturedBootSigRef.current = sig;
    updateBootSnapshot({ homeFirstScreen: snapshot });
  }, [
    allProps.threads.length,
    bootFilterKey,
    hasSearchQuery,
    pinningEnvironmentIds,
    projectByKey,
    settlementEnvironmentIds,
    snoozeEnvironmentIds,
    threadListV2Items,
    restoringHome,
  ]);
  // Connection state surfaces in the header title slot
  // (WorkspaceConnectionTitle) — nothing renders inside the list, so
  // reconnects never shift the rows.
  const activeComputers = props.environments.filter((environment) => environment.isEnabled);
  const computer =
    props.catalogState.connectingEnvironments[0] ??
    (activeComputers.length === 1 ? activeComputers[0] : undefined);
  const emptyState = deriveHomeEmptyState(props.catalogState, computer?.environmentLabel);
  useEffect(() => {
    if (!hasAnyThreads && !hasSearchQuery && !emptyState.loading) {
      settleLaunchSplashHomeRows();
    }
  }, [emptyState.loading, hasAnyThreads, hasSearchQuery]);
  // While a saved environment is still connecting, adding another is not the
  // way forward.
  const offerAddEnvironment = !props.catalogState.hasReadyEnvironment && !emptyState.loading;

  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={refreshThreads} />;
  const chatTabStrip = chatTabs.enabled ? (
    <HomeChatTabs
      tabs={chatTabs.tabs}
      selected={chatTabs.selected}
      onSelect={chatTabs.select}
      trailing={<HomeShortcutChips />}
    />
  ) : null;
  const machineChips =
    machines.size >= 2 ? (
      <HomeMachines
        unknownCountEnvironments={unknownCountEnvironments}
        rail={false}
        machines={machines}
        configs={serverConfigs}
        selected={selectedMachine}
        onSelect={selectMachine}
        top={0}
        bottom={0}
        trailing={!chatTabs.enabled && !hasSearchQuery ? <HomeShortcutChips /> : null}
      />
    ) : null;

  // iOS: computers, chat tabs, Terminal and Overview share one row above the list.
  const controlRow =
    Platform.OS === "ios" && !discord ? (
      <HomeControlRow
        machines={machines}
        unknownCountEnvironments={unknownCountEnvironments}
        selectedMachine={selectedMachine}
        onSelectMachine={selectMachine}
        chatTabs={chatTabs}
      />
    ) : null;

  if (chatTabs.selected === CLAUDE_RC_TAB) {
    const terminalTop = Platform.OS === "ios" ? insets.top + 8 : 0;
    return (
      <View className={cn(containerClassName, discord && "flex-row")}>
        {discord ? (
          <HomeMachines
            unknownCountEnvironments={unknownCountEnvironments}
            rail
            machines={machines}
            configs={serverConfigs}
            selected={selectedMachine}
            onSelect={selectMachine}
            top={Platform.OS === "ios" ? insets.top : 0}
            bottom={iosBottomClearance}
          />
        ) : null}
        <View
          className={
            discord
              ? "flex-1 bg-drawer"
              : Platform.OS === "android"
                ? "flex-1 overflow-hidden rounded-t-[28px] bg-screen"
                : cn("flex-1", contentBackground)
          }
          style={{
            paddingTop: terminalTop,
            paddingBottom: Platform.OS === "ios" ? iosBottomClearance : insets.bottom,
          }}
        >
          {Platform.OS === "android" ? <HomeTopContentSpacer /> : null}
          {controlRow ?? (
            <>
              {!discord ? machineChips : null}
              {chatTabStrip}
            </>
          )}
          <TerminalSessionsPanel
            environments={allProps.environments}
            selectedMachineId={selectedMachine}
            searchQuery={props.searchQuery}
          />
        </View>
      </View>
    );
  }

  if (!hasAnyThreads && !hasSearchQuery) {
    return (
      <View className={containerClassName}>
        <ScrollView
          alwaysBounceVertical
          refreshControl={refreshControl}
          className={cn(
            "flex-1",
            contentBackground,
            Platform.OS === "android" && "overflow-hidden rounded-t-[28px]",
          )}
          contentContainerStyle={{
            flexGrow: 1,
            paddingBottom: Platform.OS === "ios" ? iosBottomClearance : Math.max(insets.bottom, 24),
            // Lands the chips where the chat list has them, so they hold still when the
            // first chats arrive. The scroll view already clears the status bar itself.
            paddingTop: NATIVE_LIQUID_GLASS_SUPPORTED ? insets.top + 8 : 0,
          }}
        >
          <BotsStrip onOpen={selectThread} />
          {controlRow ?? chatTabStrip ?? <HomeShortcutsRow />}
          <View
            className="w-full max-w-[430px] flex-1 items-center justify-center self-center"
            style={{
              paddingLeft: 32 + (contentSideInsets?.left ?? 0),
              paddingRight: 32 + (contentSideInsets?.right ?? 0),
            }}
          >
            <OutboxRecovery threads={allProps.threads} />
            <EmptyState
              title={emptyState.title}
              detail={emptyState.detail}
              actionLabel={offerAddEnvironment ? "Add environment" : undefined}
              onAction={offerAddEnvironment ? props.onAddConnection : undefined}
              action={
                Platform.OS === "android" && offerAddEnvironment ? (
                  <MaterialFloatingActionButton
                    label="Add environment"
                    icon="plus"
                    variant="extended"
                    tone="primary"
                    onPress={props.onAddConnection}
                  />
                ) : undefined
              }
              variant="plain"
            />
            {emptyState.loading ? (
              <View className="mt-4 items-center">
                <AppActivityIndicator colorClassName="accent-icon-muted" />
              </View>
            ) : null}
          </View>
        </ScrollView>
      </View>
    );
  }

  const listChatTabStrip = hasSearchQuery
    ? null
    : (chatTabStrip ?? (machineChips ? null : <HomeShortcutsRow />));
  // The phone's own home list; the iPad sidebar and the Discord layout keep to chats.
  const showsSky = Platform.OS === "ios" && !Platform.isPad && !discord && !primaryColumn;
  const showsInsights = showsSky && !hasSearchQuery;
  const v2ListHeader = discord ? (
    <>
      <OutboxRecovery threads={allProps.threads} />
      {!hasSearchQuery ? <HomeShortcutsRow /> : null}
    </>
  ) : Platform.OS === "ios" ? (
    <>
      {showsSky ? (
        <HomeSky top={-insets.top - 8} bleedRight={contentSideInsets?.right ?? 0} />
      ) : null}
      <OutboxRecovery threads={allProps.threads} />
      {!hasSearchQuery ? (
        <>
          <BotsStrip
            onOpen={selectThread}
            backgroundClassName={primaryColumn ? "bg-drawer" : "bg-screen"}
          />
          {controlRow}
          <HomeNowCard />
        </>
      ) : null}
    </>
  ) : (
    <>
      <HomeTopContentSpacer />
      <OutboxRecovery threads={allProps.threads} />
      {!hasSearchQuery ? <BotsStrip onOpen={selectThread} /> : null}
      {machineChips}
      {listChatTabStrip}
      {!hasSearchQuery ? <HomeNowCard /> : null}
    </>
  );

  // Snoozed threads need no special empty state: their shelf header is a list
  // row even while collapsed.
  const v2ListEmpty =
    hasSearchQuery && threadSearch.isPending ? undefined : hasSearchQuery ? (
      <EmptyState
        title={
          threadSearch.failed
            ? "Search failed"
            : (threadSearchNotice(threadSearch, props.environments.map(searchedComputer)) ??
              "No matching chats")
        }
        detail={
          threadSearch.failed
            ? `Couldn't search messages for "${props.searchQuery}". Change the search to try again.`
            : undefined
        }
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    ) : (
      <EmptyState
        title="No chats yet"
        detail={emptyState.detail}
        variant={Platform.OS === "android" ? "plain" : undefined}
      />
    );

  if (Platform.OS === "android" && homeListItems.length === 0 && !threadSearch.pagination) {
    return (
      <View className="flex-1 bg-header">
        <View
          className="flex-1 overflow-hidden rounded-t-[28px] bg-screen"
          style={{ paddingBottom: insets.bottom }}
        >
          <HomeTopContentSpacer />
          {hasSearchQuery ? null : <BotsStrip onOpen={selectThread} />}
          {hasSearchQuery ? null : (chatTabStrip ?? <HomeShortcutsRow />)}
          <View className="flex-1 items-center justify-center px-4">
            <OutboxRecovery threads={allProps.threads} />
            {v2ListEmpty}
          </View>
        </View>
      </View>
    );
  }

  return (
    <View
      className={cn(containerClassName, discord && "flex-row")}
      onLayout={(event) => setListWidth(Math.round(event.nativeEvent.layout.width))}
    >
      {discord ? (
        <HomeMachines
          unknownCountEnvironments={unknownCountEnvironments}
          rail
          machines={machines}
          configs={serverConfigs}
          selected={selectedMachine}
          onSelect={selectMachine}
          top={Platform.OS === "ios" ? insets.top : 0}
          bottom={iosBottomClearance}
        />
      ) : null}
      <View
        className={
          discord
            ? "flex-1 bg-drawer"
            : Platform.OS === "android"
              ? "flex-1 overflow-hidden rounded-t-[28px] bg-screen"
              : cn("flex-1", contentBackground)
        }
      >
        {/* Shared with the iPad sidebar: cells are reused across data
            rebuilds and `itemsAreEqual` keeps a minute tick (or an unrelated
            shell update) from re-rendering untouched rows. */}
        <SwipeableScrollGateProvider enabled={swipeEnabled} activation={swipeRowActivation}>
          <GestureDetector gesture={homeScrollGesture}>
            <LegendList
              ref={listRef}
              onLoad={() => {
                activateVisibleRows(homeListItems);
                if (
                  homeListItems.some((item) => item.type === "v2-thread" || item.type === "box-row")
                ) {
                  settleLaunchSplashHomeRows();
                  if (!homeRowsLoadedMarked.current) {
                    homeRowsLoadedMarked.current = true;
                    perfProbe?.mark("home-rows-loaded");
                  }
                }
              }}
              onViewableItemsChanged={markListVisible}
              onTouchStart={(event) => trackListTouches(event, true)}
              onTouchEnd={(event) => trackListTouches(event, false)}
              onTouchCancel={(event) => trackListTouches(event, false)}
              renderScrollComponent={Platform.OS === "ios" ? renderHomeScrollView : undefined}
              data={homeListItems}
              renderItem={renderHomeItem}
              keyExtractor={v2KeyExtractor}
              getItemType={(item) => item.type}
              itemsAreEqual={homeListItemsAreEqual}
              estimatedItemSize={ESTIMATED_THREAD_LIST_V2_ROW_HEIGHT}
              drawDistance={THREAD_LIST_V2_DRAW_DISTANCE}
              recycleItems
              extraData={v2ExtraData}
              ListHeaderComponent={v2ListHeader}
              ListEmptyComponent={threadSearch.pagination ? null : v2ListEmpty}
              onEndReached={showsInsights ? revealInsights : undefined}
              onEndReachedThreshold={0.6}
              ListFooterComponent={
                <>
                  <ThreadSearchMoreButton pagination={threadSearch.pagination} />
                  {showsInsights ? (
                    <InsightsViewportContext value={insightsViewport}>
                      <View ref={listEndRef} collapsable={false} onLayout={placeInsights} />
                      <View style={{ height: insightsSpacer }} />
                      <View
                        ref={insightsAnchorRef}
                        collapsable={false}
                        onLayout={checkInsightsInView}
                      >
                        <HomeInsights revealed={insightsRevealed} />
                      </View>
                    </InsightsViewportContext>
                  ) : null}
                </>
              }
              alwaysBounceVertical
              refreshControl={refreshControl}
              style={{ flex: 1 }}
              automaticallyAdjustsScrollIndicatorInsets={Platform.OS === "ios"}
              contentInsetAdjustmentBehavior="never"
              contentInset={Platform.OS === "ios" ? { top: insets.top } : undefined}
              contentInsetStartAdjustment={Platform.OS === "ios" ? insets.top : 0}
              initialScrollOffset={
                initialScrollOffset > 0
                  ? initialScrollOffset - (Platform.OS === "ios" ? insets.top : 0)
                  : undefined
              }
              showsVerticalScrollIndicator={false}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              {...scrollGateHandlers}
              scrollEventThrottle={16}
              contentContainerStyle={{
                // A little air between the large title and the first thread.
                paddingTop: Platform.OS === "ios" ? 8 : 0,
                paddingLeft: (contentSideInsets?.left ?? 0) + (primaryColumn ? 8 : 0),
                paddingRight: (contentSideInsets?.right ?? 0) + (primaryColumn ? 8 : 0),
                paddingBottom:
                  Platform.OS === "ios"
                    ? iosBottomClearance
                    : (workspace?.bottomClearance ??
                      Math.max(insets.bottom, 16) +
                        (Platform.OS === "android" ? fabClearance : 88)),
              }}
            />
          </GestureDetector>
        </SwipeableScrollGateProvider>
        {Platform.OS === "ios" &&
        !Platform.isPad &&
        !discord &&
        hasFloatingBottomControls(screenMetrics) ? (
          <HomeControlsFade clearance={iosBottomClearance} />
        ) : null}
        {beside ? (
          <BesideChat
            key={scopedThreadKey(beside.thread.environmentId, beside.thread.id)}
            {...beside}
            top={Math.max(columnMetrics?.safeArea.top ?? 0, insets.top)}
            bottom={iosBottomClearance}
            left={contentSideInsets?.left ?? 0}
            right={contentSideInsets?.right ?? 0}
          />
        ) : null}
      </View>
    </View>
  );
}
