import { DISCORD_UI_THEME } from "@t3tools/shared/harnessThemes";
import { useUiMode } from "../discord/useUiMode";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Keyboard, Platform, View, type NativeSyntheticEvent } from "react-native";
import {
  Tabs,
  type TabSelectedEvent,
  type TabSelectionPreventedEvent,
  type TabSelectionRejectedEvent,
} from "react-native-screens";

import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";
import type { WorkspaceTab } from "./workspace-tabs-state";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useSystemWorkspaceTabBar } from "./useSystemWorkspaceTabBar";
import {
  WorkspaceStatusAccessory,
  useWorkspaceStatusAccessoryVisible,
} from "./WorkspaceStatusAccessory";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";

// Tabler's git-pull-request geometry, rasterized at 1x/2x/3x for UIKit template images.
const PULL_REQUEST_ICON = require("../../../assets/icons/pull-request.png");
const COMPOSE_TAB = "compose";

/** Retain each native controller tree; removing its root can leave RNS's stack empty. */
function RetainedWorkspaceTab(props: {
  readonly tab: WorkspaceTab;
  readonly active: boolean;
  readonly children: ReactNode;
}) {
  const workspace = useWorkspaceTabs()!;
  const { isTabActive } = workspace;
  const isActive = useCallback(() => isTabActive(props.tab), [isTabActive, props.tab]);
  const activity = useMemo(
    () => ({
      active: props.active,
      isActive,
    }),
    [props.active, isActive],
  );
  const [content, setContent] = useState(
    props.active ? { workspace, children: props.children } : null,
  );
  if (props.active && (content?.workspace !== workspace || content?.children !== props.children))
    setContent({ workspace, children: props.children });
  return content ? (
    <NativeWorkspaceTabActivityContext value={activity}>
      <WorkspaceTabsContext value={content.workspace}>{content.children}</WorkspaceTabsContext>
    </NativeWorkspaceTabActivityContext>
  ) : null;
}

/**
 * UIKit retains both controller trees and displays the system tab bar or sidebar for the current size class.
 * On phones, compose is UIKit's own search-role tab, detached like Photos' search button; it never
 * becomes selected and opens a new chat instead.
 */
export function WorkspaceNativeTabs(props: {
  readonly children: ReactNode;
  readonly hidden: boolean;
  /** The chat or pull request list is the screen showing, not a chat opened from it. */
  readonly listShowing: boolean;
  readonly onSelect: () => void;
  readonly onNewTask: () => void;
}) {
  const [uiMode] = useUiMode();
  const workspace = useWorkspaceTabs()!;
  const metrics = useNativeLayoutMetrics();
  const stripEdge = Platform.OS === "ios" && !Platform.isPad ? metrics?.verticalBarEdge : undefined;
  const phoneBar = Platform.OS === "ios" && !Platform.isPad && (stripEdge ?? "none") === "none";
  const [provenance, setProvenance] = useState(0);
  const systemTabBar = useSystemWorkspaceTabBar();
  const statusAccessoryVisible = useWorkspaceStatusAccessoryVisible();
  const renderStatusAccessory = useCallback(
    () => <WorkspaceStatusAccessory native hidden={props.hidden || !systemTabBar} />,
    [props.hidden, systemTabBar],
  );
  const selectedTab = workspace.state.selectedTab;
  const request = useMemo(
    () => ({ selectedScreenKey: selectedTab, baseProvenance: provenance }),
    [selectedTab, provenance],
  );
  return (
    <View style={{ flex: 1 }}>
      <Tabs.Host
        navStateRequest={request}
        tabBarHidden={props.hidden || !systemTabBar}
        ios={{
          tabBarControllerMode: "tabBar",
          tabBarTintColor: uiMode === "discord" ? DISCORD_UI_THEME.theme.colors.accent : undefined,
          tabBarMinimizeBehavior:
            phoneBar && selectedTab === "threads" && !props.hidden && uiMode !== "discord"
              ? "onScrollDown"
              : "never",
          bottomAccessory:
            phoneBar && NATIVE_LIQUID_GLASS_SUPPORTED ? renderStatusAccessory : undefined,
          bottomAccessoryHidden: props.hidden || !systemTabBar || !statusAccessoryVisible,
        }}
        onTabSelectionPrevented={({
          nativeEvent,
        }: NativeSyntheticEvent<TabSelectionPreventedEvent>) => {
          if (nativeEvent.preventedScreenKey === COMPOSE_TAB) props.onNewTask();
        }}
        onTabSelectionRejected={({
          nativeEvent,
        }: NativeSyntheticEvent<TabSelectionRejectedEvent>) => {
          setProvenance(nativeEvent.provenance);
        }}
        onTabSelected={({ nativeEvent }: NativeSyntheticEvent<TabSelectedEvent>) => {
          const tab = nativeEvent.selectedScreenKey;
          if (tab !== "threads" && tab !== "pullRequests") return;
          setProvenance(nativeEvent.provenance);
          if (nativeEvent.actionOrigin === "programmatic-js" || tab === selectedTab) return;
          Keyboard.dismiss();
          props.onSelect();
          workspace.dispatch({ type: "select", tab });
        }}
      >
        {(["threads", "pullRequests"] as const).map((tab: WorkspaceTab) => (
          <Tabs.Screen
            key={tab}
            screenKey={tab}
            title={tab === "threads" ? "Chats" : "Pulls"}
            tabBarItemAccessibilityLabel={tab === "threads" ? "Chats" : "Pull requests"}
            ios={{
              icon:
                tab === "threads"
                  ? { type: "sfSymbol", name: "text.bubble" }
                  : { type: "templateSource", templateSource: PULL_REQUEST_ICON },
              selectedIcon:
                tab === "threads" ? { type: "sfSymbol", name: "text.bubble.fill" } : undefined,
              overrideScrollViewContentInsetAdjustmentBehavior: false,
            }}
          >
            <RetainedWorkspaceTab tab={tab} active={selectedTab === tab}>
              {props.children}
            </RetainedWorkspaceTab>
          </Tabs.Screen>
        ))}
        {phoneBar ? (
          <Tabs.Screen
            key={COMPOSE_TAB}
            screenKey={COMPOSE_TAB}
            title="New chat"
            preventNativeSelection
            ios={{
              role: "search",
              // iOS 27 detaches a search tab only while it may activate search.
              automaticallyActivatesSearch: true,
              icon: { type: "sfSymbol", name: "square.and.pencil" },
            }}
          >
            <View />
          </Tabs.Screen>
        ) : null}
      </Tabs.Host>
      {phoneBar && !NATIVE_LIQUID_GLASS_SUPPORTED ? (
        <WorkspaceStatusAccessory hidden={props.hidden || !systemTabBar} />
      ) : null}
      {stripEdge === "left" || stripEdge === "right" ? (
        <WorkspaceStatusAccessory
          placement="strip"
          stripEdge={stripEdge}
          hidden={props.hidden || !systemTabBar || !props.listShowing}
        />
      ) : null}
    </View>
  );
}
