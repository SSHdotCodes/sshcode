import { useWithoutBotThreads } from "../bots/state";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  isUsageWindowAlmostOut,
  usedPercentLabel,
  recentUseBySource,
  limitPoolIconUrl,
} from "@t3tools/shared/usageLimits";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import { useMemo, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Circle, Svg } from "react-native-svg";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { GlassSurface } from "../../components/GlassSurface";
import { ProviderIcon } from "../../components/ProviderIcon";
import { useNavigationThreadShells, useThreadShells } from "../../state/entities";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { useWorkspaceConnectionState } from "../../state/workspace";
import { shellPreviewPresentation } from "../../state/threads";
import { workspaceThreadCounts } from "../../state/shell-preview";
import {
  LIMIT_TONE_COLOR,
  limitTone,
  planRunsFromThreads,
  planUse,
  resetsInShort,
  statusRowRings,
  statusRowVisibleRings,
  summarizeProviderLimits,
  tightestProviderLimits,
  type ProviderLimits,
} from "../usage/limitsGlance";
import {
  resolveStatusAccessoryItems,
  statusAccessoryItemsNeedClock,
  type StatusAccessoryItem,
} from "../../lib/statusAccessoryItems";
import type { ConnectionSummary } from "./statusAccessory";
import { useConnectionAccessoryStatus } from "./useConnectionAccessoryStatus";
import { useVisibleMinuteClock } from "../threads/use-visible-second-clock";

const CAPSULE_HEIGHT = 44;
/** Room a list keeps under its last row for the status row at its foot. */
export const STATUS_ACCESSORY_CLEARANCE = CAPSULE_HEIGHT + 12;
/** The sidebar's status row: its bottom offset, and how far above the pane's foot its top sits. */
const sidebarAccessoryBottom = (bottomInset: number) => Math.max(bottomInset, 12);
export const sidebarStatusAccessoryTop = (bottomInset: number) =>
  sidebarAccessoryBottom(bottomInset) + CAPSULE_HEIGHT;
const ITEM_GAP = 16;
const CAPSULE_PADDING = 16;
const RING_SIZE = 24;
// The folded iPhone Duo keeps the Chats/Pulls switch in a side strip, and a vertical bar
// has no accessory slot. The rings stand in their own capsule just above that switch.
const STRIP_RING_SIZE = 28;
const STRIP_MAX_RINGS = 4;
const STRIP_CAPSULE_WIDTH = 46;
/** Centre line of UIKit's strip capsules, measured in from the screen edge. */
const STRIP_CENTER_FROM_EDGE = 48;
/** Top of UIKit's tab switch above the screen's bottom edge, plus the gap above it. */
const STRIP_CAPSULE_BOTTOM = 148;

function LimitRing(props: { readonly limits: ProviderLimits; readonly size?: number }) {
  const { tightest, driver, pool } = props.limits;
  const size = props.size ?? RING_SIZE;
  // Only older readings behind it (their probes read nothing lately): drawn quieter.
  const older =
    pool.accounts.length > 0 &&
    pool.accounts.every((account) => account.asOf !== undefined && !account.limits.refreshing);
  const stroke = size > RING_SIZE ? 3 : 2.5;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const used = Math.min(
    isUsageWindowAlmostOut(tightest) ? 99 : 100,
    Math.max(0, tightest.usedPercent),
  );
  return (
    <View style={{ width: size, height: size, opacity: older ? 0.45 : 1 }}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke="rgba(127,127,127,0.28)"
          strokeWidth={stroke}
          fill="none"
        />
        {used > 0 ? (
          <Circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            stroke={LIMIT_TONE_COLOR[limitTone(used)]}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={
              used < 100 ? `${(used / 100) * circumference} ${circumference}` : undefined
            }
            fill="none"
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        ) : null}
      </Svg>
      <View style={StyleSheet.absoluteFill} className="items-center justify-center">
        <ProviderIcon
          provider={driver}
          iconUrl={limitPoolIconUrl(pool)}
          size={size > RING_SIZE ? 13 : 11}
        />
      </View>
    </View>
  );
}

const CONNECTION_SYMBOL: Record<
  Exclude<ConnectionSummary, "none">,
  { readonly name: "wifi" | "wifi.slash" | "arrow.clockwise"; readonly tint: string }
> = {
  connected: { name: "wifi", tint: "accent-icon-muted" },
  connecting: { name: "arrow.clockwise", tint: "accent-warning-foreground" },
  offline: { name: "wifi.slash", tint: "accent-danger-foreground" },
};

const CONNECTION_LABEL: Record<ConnectionSummary, string> = {
  connected: "Connected",
  connecting: "Reconnecting",
  offline: "Offline",
  none: "No computer connected",
};

function CountBadge(props: {
  readonly icon: "bolt.circle" | "bell.badge";
  readonly count: number;
  readonly tint: string;
}) {
  return (
    <View className="flex-row items-center gap-0.5">
      <SymbolView name={props.icon} size={14} tintColorClassName={props.tint} type="monochrome" />
      <Text className="text-xs font-t3-medium tabular-nums text-foreground">{props.count}</Text>
    </View>
  );
}

interface RenderedItem {
  readonly key: StatusAccessoryItem;
  readonly label: string;
  readonly node: ReactNode;
}

function useStatusAccessoryState() {
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const items = resolveStatusAccessoryItems(
    AsyncResult.isSuccess(preferences) ? preferences.value.statusAccessoryItems : undefined,
  );
  const connection = useConnectionAccessoryStatus(useWorkspaceConnectionState());
  const visible =
    !keyboardVisible && items.some((item) => item !== "connection" || connection !== null);
  const ringChoices = AsyncResult.isSuccess(preferences)
    ? preferences.value.statusAccessoryRings
    : undefined;
  const combinedRings = AsyncResult.isSuccess(preferences)
    ? preferences.value.statusAccessoryCombinedRings
    : undefined;
  return { items, connection, visible, ringChoices, combinedRings };
}

export function useWorkspaceStatusAccessoryVisible() {
  return useStatusAccessoryState().visible;
}

/**
 * UIKit owns this row's size and position; older iOS uses a row above the tabs. The wide
 * layout has no tab bar, so its sidebar shows the row at its foot and passes handlers: the
 * sidebar renders inside a navigation tree without the Settings sheet. A side strip (the
 * folded iPhone Duo) gets the rings alone, stacked above its tab switch.
 */
export function WorkspaceStatusAccessory(props: {
  readonly hidden: boolean;
  readonly native?: boolean;
  readonly placement?: "sidebar" | "strip";
  /** The screen edge holding the side strip, for `placement="strip"`. */
  readonly stripEdge?: "left" | "right";
  readonly onOpenUsage?: () => void;
  readonly onOpenStatusSettings?: () => void;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { visible, items, connection, ringChoices, combinedRings } = useStatusAccessoryState();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const threads = useWithoutBotThreads(useNavigationThreadShells());
  const previewCounts = useAtomValue(shellPreviewPresentation.countsAtom);
  // The rings pool windows by the minute too, so they share the countdown's clock.
  const now = useVisibleMinuteClock(
    !props.hidden && visible && statusAccessoryItemsNeedClock(items),
  );

  // Hours each plan's chats and subagents ran this past week, as their servers count them.
  const recentUse = useMemo(() => recentUseBySource(presentations), [presentations]);
  const providers = useMemo(
    () =>
      summarizeProviderLimits(
        collectLimitPools(collectLimitAccounts(presentations), now, recentUse),
      ),
    [now, presentations, recentUse],
  );
  // Rings the user turned off stay out of the row and out of its countdown.
  const rings = useMemo(
    () => statusRowRings(providers, ringChoices, combinedRings),
    [combinedRings, providers, ringChoices],
  );
  // Every chat and subagent, archived too: the plans they ran on lately get the room.
  const allThreads = useThreadShells();
  const planRuns = useMemo(() => planRunsFromThreads(allThreads), [allThreads]);
  const use = useMemo(() => planUse(planRuns, now, recentUse), [now, planRuns, recentUse]);
  // Room for the plans in use; the rest are a count, and all are on Usage.
  const visibleRings = useMemo(() => statusRowVisibleRings(rings, use), [rings, use]);
  const counts = workspaceThreadCounts(threads, previewCounts);
  const workingCount = counts?.working ?? 0;
  const needsYouCount = counts?.needsYou ?? 0;

  if (props.hidden || !visible) return null;

  const rendered = items.flatMap((item): RenderedItem[] => {
    switch (item) {
      case "limits": {
        if (rings.length === 0)
          return [
            {
              key: item,

              label: "Usage limits unavailable",
              node: (
                <View className="flex-row items-center gap-1.5">
                  <SymbolView
                    name="chart.bar.xaxis"
                    size={16}
                    tintColorClassName="accent-icon-muted"
                  />
                  <Text className="text-xs text-foreground-muted">Usage</Text>
                </View>
              ),
            },
          ];
        return [
          {
            key: item,

            label: rings
              .map(
                (ring) =>
                  `${ring.label ?? PROVIDER_DISPLAY_NAMES[ring.limits.driver] ?? ring.limits.driver} ${ring.limits.tightest.label} ${usedPercentLabel(ring.limits.tightest)}${ring.limits.pool.accounts.some((account) => account.limits.refreshing) ? ", refreshing" : ""}`,
              )
              .join(", "),
            node: (
              <View className="flex-row items-center gap-1">
                {visibleRings.shown.map((ring) => (
                  <LimitRing key={ring.key} limits={ring.limits} />
                ))}
                {visibleRings.more > 0 ? (
                  <Text className="ml-0.5 text-xs font-t3-medium tabular-nums text-foreground-muted">
                    +{visibleRings.more}
                  </Text>
                ) : null}
              </View>
            ),
          },
        ];
      }
      case "connection": {
        if (connection === null) return [];
        const symbol = CONNECTION_SYMBOL[connection === "none" ? "offline" : connection];
        return [
          {
            key: item,

            label: CONNECTION_LABEL[connection],
            node: (
              <View className="flex-row items-center gap-1.5">
                <SymbolView
                  name={symbol.name}
                  size={15}
                  tintColorClassName={symbol.tint}
                  type="monochrome"
                />
                <Text className="text-xs text-foreground-muted">
                  {CONNECTION_LABEL[connection]}
                </Text>
              </View>
            ),
          },
        ];
      }
      case "working":
        if (counts === null) return [];
        return [
          {
            key: item,

            label: `${workingCount} working`,
            node: <CountBadge icon="bolt.circle" count={workingCount} tint="accent-icon-muted" />,
          },
        ];
      case "needsYou":
        if (counts === null) return [];
        return [
          {
            key: item,

            label: `${needsYouCount} waiting for you`,
            node: (
              <CountBadge
                icon="bell.badge"
                count={needsYouCount}
                tint="accent-warning-foreground"
              />
            ),
          },
        ];
      case "nextReset": {
        const tightest = tightestProviderLimits(rings.map((ring) => ring.limits))?.tightest;
        const resetsIn = tightest ? resetsInShort(tightest, now) : null;
        if (!tightest || !resetsIn)
          return [
            {
              key: item,
              label: "Next reset unavailable",
              node: <Text className="text-xs text-foreground-muted">Reset unavailable</Text>,
            },
          ];
        return [
          {
            key: item,

            label: `${tightest.label} resets in ${resetsIn}`,
            node: (
              <View className="flex-row items-center gap-0.5">
                <SymbolView
                  name="arrow.clockwise"
                  size={11}
                  tintColorClassName="accent-icon-muted"
                  type="monochrome"
                />
                <Text className="text-xs tabular-nums text-foreground-muted">{resetsIn}</Text>
              </View>
            ),
          },
        ];
      }
    }
  });
  if (rendered.length === 0) return null;
  const openUsage =
    props.onOpenUsage ??
    (() =>
      navigation.navigate("SettingsSheet", {
        screen: "SettingsContent",
        params: { screen: "SettingsUsage", initial: false },
      }));
  const openSettings = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (props.onOpenStatusSettings) {
      props.onOpenStatusSettings();
      return;
    }
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsStatusAccessory", initial: false },
    });
  };

  if (props.placement === "strip") {
    if (!items.includes("limits") || rings.length === 0) return null;
    const shown = visibleRings.shown.slice(0, STRIP_MAX_RINGS);
    const more = visibleRings.shown.length + visibleRings.more - shown.length;
    return (
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        <GlassSurface
          chrome="none"
          style={{
            position: "absolute",
            [props.stripEdge === "left" ? "left" : "right"]:
              STRIP_CENTER_FROM_EDGE - STRIP_CAPSULE_WIDTH / 2,
            bottom: STRIP_CAPSULE_BOTTOM,
            width: STRIP_CAPSULE_WIDTH,
            borderRadius: STRIP_CAPSULE_WIDTH / 2,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={rendered.find((item) => item.key === "limits")?.label}
            accessibilityHint="Opens usage. Long press to choose what shows here."
            onPress={openUsage}
            onLongPress={openSettings}
            style={{ alignItems: "center", gap: 8, paddingVertical: 9 }}
            className="active:opacity-80"
          >
            {shown.map((ring) => (
              <LimitRing key={ring.key} limits={ring.limits} size={STRIP_RING_SIZE} />
            ))}
            {more > 0 ? (
              <Text className="text-[11px] font-t3-medium tabular-nums text-foreground-muted">
                +{more}
              </Text>
            ) : null}
          </Pressable>
        </GlassSurface>
      </View>
    );
  }

  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={rendered.map((item) => item.label).join(", ")}
      accessibilityHint="Opens usage. Long press to choose what shows here."
      onPress={openUsage}
      onLongPress={openSettings}
      style={{ flex: 1, minHeight: CAPSULE_HEIGHT }}
      className="active:opacity-80"
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: ITEM_GAP,
          paddingHorizontal: CAPSULE_PADDING,
        }}
      >
        {rendered.map((item) => (
          <View key={item.key}>{item.node}</View>
        ))}
      </ScrollView>
    </Pressable>
  );
  if (props.native) return content;
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <GlassSurface
        chrome="none"
        style={{
          position: "absolute",
          left: props.placement === "sidebar" ? 12 : 20,
          right: props.placement === "sidebar" ? 12 : 20,
          bottom:
            props.placement === "sidebar"
              ? sidebarAccessoryBottom(insets.bottom)
              : insets.bottom + 74,
          height: CAPSULE_HEIGHT,
          borderRadius: CAPSULE_HEIGHT / 2,
        }}
      >
        {content}
      </GlassSurface>
    </View>
  );
}
