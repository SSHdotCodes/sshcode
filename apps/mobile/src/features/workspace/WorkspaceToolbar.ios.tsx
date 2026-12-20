import { useChatSearchHistory } from "../home/useChatSearchHistory";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { use, useCallback, useEffect, useRef } from "react";
import { Platform } from "react-native";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import type { SearchBarCommands } from "react-native-screens";

import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";

/** Root actions stay in the header; UIKit owns the bottom compose button. */
export function WorkspaceToolbar(props: {
  readonly onNewTask: () => void;
  readonly sidebar?: boolean;
  /**
   * The chat list sidebar beside Home (an unfolded iPhone Duo) already has settings and
   * search, so Home keeps only compose.
   */
  readonly chromeInSidebar?: boolean;
}) {
  const workspace = useWorkspaceTabs()!;
  const navigation = useNavigation<NativeStackNavigationProp<ReactNavigation.RootParamList>>();
  const metrics = useNativeLayoutMetrics();
  const nativeToolbarCompose =
    Platform.OS === "ios" && (Platform.isPad || (metrics?.verticalBarEdge ?? "none") !== "none");
  const { dispatch, isTabActive, recordScrollOffset } = workspace;
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const { panes, togglePrimarySidebar } = useAdaptiveWorkspaceLayout();
  const searchRef = useRef<SearchBarCommands>(null);
  const tab = workspace.state.tabs[workspace.state.selectedTab];
  const selectedTab = workspace.state.selectedTab;
  const history = useChatSearchHistory();
  const isChatSearch = selectedTab === "threads";
  const hasSearch = tab.searchMode !== "resting" || tab.query !== "";
  const enterSearch = useCallback(() => {
    workspace.dispatch({
      type: "scroll",
      tab: selectedTab,
      offset: workspace.getScrollOffset(selectedTab),
    });
    workspace.dispatch({ type: "search", tab: selectedTab });
    if (props.sidebar && !panes.primarySidebarVisible) togglePrimarySidebar();
  }, [workspace, selectedTab, props.sidebar, panes.primarySidebarVisible, togglePrimarySidebar]);
  const chromeInSidebar = props.chromeInSidebar === true;
  const focusSearch = useCallback(() => {
    if (chromeInSidebar || !workspace.isTabActive(selectedTab)) return false;
    // A mounted bar enters search from its own onFocus.
    if (!NATIVE_LIQUID_GLASS_SUPPORTED) enterSearch();
    searchRef.current?.focus();
    return true;
  }, [chromeInSidebar, workspace, selectedTab, enterSearch]);
  useHardwareKeyboardCommand("focusSearch", focusSearch);
  const restoreSearch = useCallback(() => {
    if (isTabActive(selectedTab) && tab.searchMode !== "resting")
      searchRef.current?.setText(tab.query);
  }, [isTabActive, selectedTab, tab.searchMode, tab.query]);
  const cancelSearch = useCallback(() => {
    recordScrollOffset(selectedTab, tab.searchEntryOffset);
    dispatch({ type: "cancel", tab: selectedTab });
  }, [dispatch, recordScrollOffset, selectedTab, tab.searchEntryOffset]);
  useFocusEffect(
    useCallback(() => {
      const frame = requestAnimationFrame(restoreSearch);
      return () => cancelAnimationFrame(frame);
    }, [restoreSearch]),
  );
  useEffect(() => {
    if (!NATIVE_LIQUID_GLASS_SUPPORTED || props.sidebar || !hasSearch) return;
    // UIKit collapses the integrated field when a pushed screen takes over the header.
    return navigation.addListener("transitionEnd", ({ data }) => {
      if (!data.closing) return;
      searchRef.current?.clearText();
      cancelSearch();
    });
  }, [cancelSearch, hasSearch, navigation, props.sidebar]);
  useEffect(() => {
    if (!tabActive) return;
    const frame = requestAnimationFrame(restoreSearch);
    return () => cancelAnimationFrame(frame);
  }, [restoreSearch, tabActive]);
  return (
    <>
      <NativeStackScreenOptions
        optionsVersion={[selectedTab, tab.searchMode, chromeInSidebar]}
        options={{
          // Liquid Glass keeps search mounted as UIKit's own header button, which
          // morphs into the field; swapping a stacked bar in and out cannot animate.
          headerSearchBarOptions:
            !chromeInSidebar && (NATIVE_LIQUID_GLASS_SUPPORTED || tab.searchMode !== "resting")
              ? {
                  ref: searchRef,
                  autoFocus: tab.searchMode === "active",
                  autoCapitalize: "none",
                  hideNavigationBar: false,
                  hideWhenScrolling: false,
                  obscureBackground: false,
                  placement: NATIVE_LIQUID_GLASS_SUPPORTED ? "integratedButton" : "stacked",
                  allowToolbarIntegration: NATIVE_LIQUID_GLASS_SUPPORTED,
                  placeholder:
                    selectedTab === "pullRequests" ? "Search pull requests" : "Search chats",
                  cancelButtonText: "✕",
                  onFocus: () =>
                    tab.searchMode === "resting"
                      ? enterSearch()
                      : workspace.dispatch({ type: "search", tab: selectedTab }),
                  onBlur: () => workspace.dispatch({ type: "expand", tab: selectedTab }),
                  onSearchButtonPress: () => {
                    if (isChatSearch) history.remember(tab.query);
                    searchRef.current?.blur();
                  },
                  onChangeText: ({ nativeEvent }) => {
                    workspace.dispatch({
                      type: "query",
                      query: nativeEvent.text,
                      tab: selectedTab,
                    });
                  },
                  onCancelButtonPress: () => {
                    if (isChatSearch) history.remember(tab.query);
                    cancelSearch();
                  },
                }
              : undefined,
        }}
      />
      {/* UIKit lays trailing items out from the edge inward. */}
      <NativeHeaderToolbar placement="right">
        {!chromeInSidebar && isChatSearch && history.queries.length > 0 ? (
          <NativeHeaderToolbar.Menu
            identifier="workspace-recent"
            title="Recent searches"
            accessibilityLabel="Recent searches"
            icon="clock"
          >
            {history.queries.map((query) => (
              <NativeHeaderToolbar.MenuAction
                key={query}
                onPress={() => {
                  history.remember(query);
                  enterSearch();
                  dispatch({ type: "query", query, tab: selectedTab });
                }}
              >
                {query}
              </NativeHeaderToolbar.MenuAction>
            ))}
            <NativeHeaderToolbar.MenuAction
              onPress={() => {
                cancelSearch();
                searchRef.current?.clearText();
                history.clear();
              }}
            >
              Clear search history
            </NativeHeaderToolbar.MenuAction>
          </NativeHeaderToolbar.Menu>
        ) : null}
        {chromeInSidebar ? null : (
          <NativeHeaderToolbar.Button
            identifier="workspace-settings"
            accessibilityLabel="Settings"
            icon="gearshape"
            onPress={() =>
              navigation.navigate("SettingsSheet", {
                screen: "SettingsContent",
                params: { screen: "Settings" },
              })
            }
          />
        )}
        {NATIVE_LIQUID_GLASS_SUPPORTED || chromeInSidebar ? null : (
          <NativeHeaderToolbar.Button
            accessibilityLabel={
              selectedTab === "pullRequests" ? "Search pull requests" : "Search chats"
            }
            icon="magnifyingglass"
            onPress={focusSearch}
          />
        )}
      </NativeHeaderToolbar>
      <NativeHeaderToolbar placement="bottom">
        {nativeToolbarCompose ? <NativeHeaderToolbar.Spacer flexible /> : null}
        {nativeToolbarCompose ? (
          <NativeHeaderToolbar.Button
            identifier="workspace-compose"
            accessibilityLabel="New chat"
            icon="square.and.pencil"
            onPress={props.onNewTask}
            separateBackground
          />
        ) : null}
      </NativeHeaderToolbar>
    </>
  );
}
