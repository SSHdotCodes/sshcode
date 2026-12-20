import { useNavigation } from "@react-navigation/native";
import { use, useCallback, useEffect, useMemo } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import {
  SafeAreaInsetsContext,
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";

import { CompactBrandTitle } from "../../components/CompactBrandTitle";
import { AndroidScreenHeader } from "../../components/AndroidScreenHeader";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import {
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { HomeRouteScreen } from "../home/HomeRouteScreen";
import { markLaunchHomeRoutePainted } from "../home/home-launch-splash";
import { useChatSearchHistory } from "../home/useChatSearchHistory";
import { dispatchHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { WorkspaceConnectionTitle } from "../home/WorkspaceConnectionTitle";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { PullRequestsScreen } from "../pull-requests/PullRequestsScreen";
import {
  WorkspaceTabsContext,
  WorkspaceTabsProvider,
  useWorkspaceTabs,
} from "./WorkspaceTabsContext";
import { WorkspaceToolbar } from "./WorkspaceToolbar";
import { WORKSPACE_DOCK, workspaceToolbarHeight } from "./workspace-tabs-state";
import { workspaceTitleMaxWidth } from "./workspaceHeaderLayout";
import { WorkspaceSidebarTabs } from "./WorkspaceSidebarTabs";
import { useSidebarWorkspaceTabs, useSystemWorkspaceTabBar } from "./useSystemWorkspaceTabBar";

const TAB_TITLES = {
  threads: "Chats",
  pullRequests: "Pull requests",
};

/** Brand and connection status occupy the same leading slot in both roots. */
function WorkspaceRootTitle(props: {
  readonly maxWidth: number;
  readonly onOpenEnvironments: () => void;
}) {
  const { state } = useWorkspaceTabs()!;
  return (
    <View style={{ width: props.maxWidth, minHeight: 32, justifyContent: "center" }}>
      <WorkspaceConnectionTitle
        brand={
          <CompactBrandTitle accessibilityLabel={`SSHCode, ${TAB_TITLES[state.selectedTab]}`} />
        }
        maxWidth={props.maxWidth}
        onPress={props.onOpenEnvironments}
      />
    </View>
  );
}

function WorkspaceRootContent() {
  const navigation = useNavigation();
  const { width: windowWidth } = useWindowDimensions();
  const { layout } = useAdaptiveWorkspaceLayout();
  const primaryColumn = use(NativePrimaryColumnContext);
  const columnMetrics = useNativeColumnLayoutMetrics();
  const nativeMetrics = useNativeLayoutMetrics();
  const systemTabBar = useSystemWorkspaceTabBar();
  const sidebarTabs = useSidebarWorkspaceTabs();
  const sidebarNavigation =
    primaryColumn !== null &&
    (layout.usesSplitView ||
      (Platform.OS === "ios" && Platform.isPad) ||
      (nativeMetrics !== null && nativeMetrics.verticalBarEdge !== "none"));
  const width = columnMetrics?.width ?? windowWidth;
  const insets = useSafeAreaInsets();
  // Home does not horizontally inset its native column container so its sky can bleed
  // under the Duo's 84 pt side strip; subtract that strip from the header's usable width.
  const horizontalInset = columnMetrics
    ? columnMetrics.safeArea.left + columnMetrics.safeArea.right
    : insets.left + insets.right;
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const workspace = useWorkspaceTabs()!;
  const { state } = workspace;
  // An iPhone wide enough for the chat list sidebar (the unfolded iPhone Duo) shows Home
  // beside it. The sidebar carries the brand, settings and search; Home keeps compose.
  const chromeInSidebar =
    Platform.OS === "ios" &&
    primaryColumn === null &&
    layout.usesSplitView &&
    state.selectedTab === "threads";
  // The Recent searches button joins Settings and Search once a chat search is saved.
  const showsRecentSearches =
    useChatSearchHistory().queries.length > 0 && state.selectedTab === "threads";
  // On folded Duo, V5StackHeader moves the bottom Compose button into the top-right header
  // bar, so count it as an extra trailing button or the title overlaps and steals its taps.
  const showsHeaderCompose =
    Platform.OS === "ios" &&
    !chromeInSidebar &&
    nativeMetrics !== null &&
    nativeMetrics.verticalBarEdge !== "none" &&
    (primaryColumn === null || nativeMetrics.horizontalSizeClass === "compact");
  const titleMaxWidth = workspaceTitleMaxWidth(
    width,
    (showsRecentSearches ? 1 : 0) + (showsHeaderCompose ? 1 : 0),
    horizontalInset,
  );
  const renderHeaderTitle = useCallback(
    () => (
      <WorkspaceRootTitle
        maxWidth={titleMaxWidth}
        onOpenEnvironments={() =>
          navigation.navigate("SettingsSheet", {
            screen: "SettingsContent",
            params: { screen: "SettingsEnvironments", initial: false },
          })
        }
      />
    ),
    [titleMaxWidth, navigation],
  );
  const tab = state.tabs[state.selectedTab];
  const bottomClearance =
    Platform.OS === "ios"
      ? Math.max(insets.bottom, keyboardHeight) +
        (systemTabBar || sidebarTabs || tab.searchMode !== "resting"
          ? 16
          : WORKSPACE_DOCK.height + WORKSPACE_DOCK.bottomGap + 16)
      : keyboardHeight > 0 && tab.searchMode !== "resting"
        ? keyboardHeight + 64
        : Math.max(insets.bottom, 12) + workspaceToolbarHeight(tab.searchMode) + 16;
  const context = useMemo(() => ({ ...workspace, bottomClearance }), [workspace, bottomClearance]);

  return (
    <WorkspaceTabsContext value={context}>
      <View
        className="flex-1 bg-screen"
        style={sidebarTabs ? { paddingTop: insets.top } : undefined}
      >
        {Platform.OS === "ios" ? (
          <NativeStackScreenOptions
            optionsVersion={[
              state.selectedTab,
              state.selectionRevision,
              titleMaxWidth,
              sidebarNavigation,
              chromeInSidebar,
            ]}
            options={{
              title: chromeInSidebar ? "" : TAB_TITLES[state.selectedTab],
              headerShown: true,
              // iOS 27 minimizes the bar while the list scrolls and restores it on a scroll
              // up, changing the list's top inset each time; UIKit then snapped the list
              // to the bar's edges and threw it to the top from Insights.
              unstable_headerMinimization: "never",
              unstable_headerLeftItems: () => [],
              headerTitle: chromeInSidebar ? "" : renderHeaderTitle,
            }}
          />
        ) : (
          <AndroidScreenHeader
            title="SSHCode"
            titleContent={renderHeaderTitle()}
            actions={[
              {
                accessibilityLabel:
                  state.selectedTab === "threads" ? "Search chats" : "Search pull requests",
                icon: "magnifyingglass",
                onPress: () => {
                  dispatchHardwareKeyboardCommand("focusSearch");
                },
              },
              {
                accessibilityLabel: "Notes",
                icon: "checklist",
                onPress: () => navigation.navigate("Notes"),
              },
              {
                accessibilityLabel: "Settings",
                icon: "gearshape",
                onPress: () =>
                  navigation.navigate("SettingsSheet", {
                    screen: "SettingsContent",
                    params: { screen: "Settings" },
                  }),
              },
            ]}
          />
        )}
        {/* The home column runs under side strips; only the chat list pads itself. */}
        {sidebarTabs ? (
          <SafeAreaView edges={["left", "right"]}>
            <WorkspaceSidebarTabs />
          </SafeAreaView>
        ) : null}
        {/* The pinned picker already clears the navigation bar; lists must not inset it again. */}
        <SafeAreaInsetsContext value={sidebarTabs ? { ...insets, top: 0 } : insets}>
          {state.selectedTab === "threads" ? (
            <HomeRouteScreen />
          ) : (
            <SafeAreaView edges={["left", "right"]} style={{ flex: 1 }}>
              <PullRequestsScreen />
            </SafeAreaView>
          )}
        </SafeAreaInsetsContext>
        <WorkspaceToolbar
          sidebar={sidebarNavigation}
          chromeInSidebar={chromeInSidebar}
          onNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
        />
      </View>
    </WorkspaceTabsContext>
  );
}

/** Keep workspace state mounted as the native columns expand and collapse. */
export function WorkspaceRootScreen() {
  const { layout } = useAdaptiveWorkspaceLayout();
  const workspace = useWorkspaceTabs();
  // Runs after Home's own effects, which hold the splash while its rows lay out.
  useEffect(markLaunchHomeRoutePainted, []);
  return Platform.OS === "android" && layout.usesSplitView ? (
    <HomeRouteScreen />
  ) : workspace ? (
    <WorkspaceRootContent />
  ) : (
    <WorkspaceTabsProvider>
      <WorkspaceRootContent />
    </WorkspaceTabsProvider>
  );
}
