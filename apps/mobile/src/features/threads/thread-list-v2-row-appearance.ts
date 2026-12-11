import type { ViewStyle } from "react-native";
import { flattenThemeColor, type MobileThemeVariables } from "../../lib/mobileTheme";

export const THREAD_LIST_V2_MONO_FONT = "Menlo";
/** Rows are quiet rounded cards 2 pt apart, with no hairlines; state alone gets a fill. */
export const THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME = "min-h-[60px] justify-center py-2 pl-2.5 pr-3";
const ROW_RADIUS = 13;
export const THREAD_LIST_V2_SIDEBAR_ROW_STYLE = {
  borderRadius: ROW_RADIUS,
  minHeight: 60,
  justifyContent: "center",
  paddingLeft: 10,
  paddingRight: 12,
  paddingVertical: 8,
} satisfies ViewStyle;
/** The wide sidebar's list already insets its rows; the phone's list insets them here. */
export const THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE = {
  borderRadius: ROW_RADIUS,
  overflow: "hidden",
  marginBottom: 2,
} satisfies ViewStyle;
const SCREEN_ROW_CONTAINER_STYLE = {
  ...THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE,
  marginHorizontal: 8,
} satisfies ViewStyle;

export const selectedThreadRowColors = {
  foregroundClassName: "text-thread-selected-foreground",
  mutedForegroundClassName: "text-thread-selected-foreground-muted",
  iconTintClassName: "accent-thread-selected-foreground",
  mutedIconTintClassName: "accent-thread-selected-foreground-muted",
};

/** The open chat's own effect fills its row's rounded shape. */
export function threadListV2AuraFrame(_sidebarPane: boolean) {
  return { inset: { top: 0, right: 0, bottom: 0, left: 0 }, radius: ROW_RADIUS };
}

export function getThreadListV2NewBranchMenuTitle(_branch: string) {
  return "New chat on branch";
}

/** The open chat's quiet fill: the chosen tab's neutral, made opaque on the list's color. */
const SELECTED_ROW_TINT = { dark: "rgba(255, 255, 255, 0.1)", light: "rgba(0, 0, 0, 0.06)" };

export function getThreadListV2RowAppearance(
  theme: MobileThemeVariables,
  sidebarPane: boolean,
  selected: boolean,
  dark = false,
) {
  // Both lists show the screen color (the sidebar column's native stack paints it over the
  // drawer), so a plain row has no fill of its own. Rows stay opaque, so a swipe's actions show
  // only once the row moves aside.
  const backgroundColor = theme["--color-screen"];
  const selectedBackgroundColor = flattenThemeColor(
    SELECTED_ROW_TINT[dark ? "dark" : "light"],
    backgroundColor,
  );
  const surfaceColor = selected ? selectedBackgroundColor : backgroundColor;
  const style: ViewStyle = { backgroundColor: surfaceColor, borderRadius: ROW_RADIUS };

  return {
    className: undefined,
    interactionClassName: sidebarPane ? "bg-thread-hover" : "bg-row-hover",
    interactionOpacity: selected ? 0 : 1,
    foregroundClassName: sidebarPane ? "text-drawer-foreground" : "text-foreground",
    mutedForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-muted",
    tertiaryForegroundClassName: sidebarPane
      ? "text-drawer-foreground-muted"
      : "text-foreground-tertiary",
    mutedIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-muted",
    tertiaryIconTintClassName: sidebarPane
      ? "accent-drawer-foreground-muted"
      : "accent-foreground-tertiary",
    style,
    cardStyle: sidebarPane ? { ...style, ...THREAD_LIST_V2_SIDEBAR_ROW_STYLE } : style,
    swipeContainerStyle: sidebarPane
      ? THREAD_LIST_V2_SIDEBAR_ROW_CONTAINER_STYLE
      : SCREEN_ROW_CONTAINER_STYLE,
    swipeBackgroundColor: backgroundColor,
    /** The row's own color, for anything that blends into it (provider badges, the effect). */
    surfaceColor,
    providerIconSurfaceColor: surfaceColor,
  };
}
