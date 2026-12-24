import { useWithoutBotThreads } from "../bots/state";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  isUsageWindowAlmostOut,
  isUsageWindowLimited,
  usedPercentLabel,
  recentUseBySource,
  limitPoolIconUrl,
} from "@t3tools/shared/usageLimits";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import { useMemo, useState, type ReactElement, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useKeyboardState, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  type DerivedValue,
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
} from "react-native-reanimated";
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
  type StatusRing,
  type RingAccount,
  ringAccount,
} from "../usage/limitsGlance";
import {
  resolveStatusAccessoryItems,
  statusAccessoryItemsNeedClock,
  type StatusAccessoryItem,
} from "../../lib/statusAccessoryItems";
import {
  statusAccessoryPages,
  statusRingLayout,
  statusStripLayout,
  statusStripFrame,
  statusStripReveal,
  STRIP_MORE_HEIGHT,
  STRIP_PADDING,
  type ConnectionSummary,
} from "./statusAccessory";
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
const RING_SIZE = 24;
// The folded iPhone Duo keeps the Chats/Pulls switch in a side strip, and a vertical bar
// has no accessory slot. The rings stand in their own capsule just above that switch.
const STRIP_RING_SIZE = 28;
const STRIP_CAPSULE_WIDTH = 46;
/** Centre line of UIKit's strip capsules, measured in from the screen edge. */
const STRIP_CENTER_FROM_EDGE = 48;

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
  const used = isUsageWindowLimited(tightest)
    ? 100
    : Math.min(isUsageWindowAlmostOut(tightest) ? 99 : 100, Math.max(0, tightest.usedPercent));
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

type SideStrip = {
  readonly top?: number;
  readonly edge: "left" | "right";
  readonly height: number;
};

function useStatusAccessoryState(side?: SideStrip) {
  const keyboardHeight = useKeyboardState((state) => (state.isVisible ? state.height : null));
  const preferences = useAtomValue(mobilePreferencesAtom);
  const items = resolveStatusAccessoryItems(
    AsyncResult.isSuccess(preferences) ? preferences.value.statusAccessoryItems : undefined,
  );
  const connection = useConnectionAccessoryStatus(useWorkspaceConnectionState());
  const strip = side ? statusStripLayout(side.height, side.top) : null;
  const visible =
    (side ? strip !== null : keyboardHeight === null) &&
    items.some((item) => item !== "connection" || connection !== null);
  const ringChoices = AsyncResult.isSuccess(preferences)
    ? preferences.value.statusAccessoryRings
    : undefined;
  const combinedRings = AsyncResult.isSuccess(preferences)
    ? preferences.value.statusAccessoryCombinedRings
    : undefined;
  return { items, connection, visible, ringChoices, combinedRings, strip, keyboardHeight };
}

function StripSlot(props: {
  readonly frame: DerivedValue<ReturnType<typeof statusStripFrame>>;
  readonly index: number;
  readonly more?: boolean;
  readonly children: ReactNode;
}) {
  const { frame, index, more } = props;
  const reduced = useReducedMotion();
  const reveal = useDerivedValue(() => {
    const { height, cell, inset } = frame.value;
    return statusStripReveal(height - 2 * inset, index, cell, more ? STRIP_MORE_HEIGHT : cell);
  });
  const style = useAnimatedStyle(() => {
    const amount = reveal.value;
    return {
      height: more ? STRIP_MORE_HEIGHT : frame.value.cell,
      opacity: reduced ? (amount === 1 ? 1 : 0) : amount,
      transform: [
        { translateY: frame.value.inset + (reduced ? 0 : -8 * (1 - amount)) },
        { scale: reduced ? 1 : 0.72 + 0.28 * amount },
      ],
    };
  });
  const visibility = useAnimatedProps(() => {
    const hidden = reveal.value < 1 || frame.value.height < 40;
    return {
      accessibilityElementsHidden: hidden,
      pointerEvents: hidden ? ("none" as const) : ("box-none" as const),
    };
  });
  return (
    <Animated.View animatedProps={visibility} style={[{ width: STRIP_CAPSULE_WIDTH }, style]}>
      {props.children}
    </Animated.View>
  );
}

/** The glass and its children stay mounted. The UI thread drives the reveal
 * from the keyboard's own position, including reversals. */
function DuoStatusStrip(props: {
  readonly side: SideStrip;
  readonly cell: number;
  readonly rings: readonly ReactElement[];
  readonly more: ReactElement;
}) {
  const { cell, rings, side } = props;
  const { height, top } = side;
  const count = rings.length;
  const keyboard = useReanimatedKeyboardAnimation();
  const frame = useDerivedValue(() =>
    statusStripFrame(height, count, cell, -keyboard.height.value, keyboard.progress.value, top),
  );
  const position = useAnimatedStyle(() => {
    const { bottom, height } = frame.value;
    // Keep the last sliver out of the way when even one target won't fit.
    return { bottom, height, opacity: Math.max(0, Math.min(1, height - 39)) };
  });
  return (
    <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
      <Animated.View
        style={[
          {
            position: "absolute",
            [side.edge]: STRIP_CENTER_FROM_EDGE - STRIP_CAPSULE_WIDTH / 2,
            width: STRIP_CAPSULE_WIDTH,
            borderRadius: STRIP_CAPSULE_WIDTH / 2,
            overflow: "hidden",
          },
          position,
        ]}
      >
        <GlassSurface
          chrome="none"
          style={[StyleSheet.absoluteFill, { borderRadius: STRIP_CAPSULE_WIDTH / 2 }]}
        >
          <View style={{ paddingVertical: STRIP_PADDING }}>
            {rings.map((ring, index) => (
              <StripSlot key={ring.key} frame={frame} index={index}>
                {ring}
              </StripSlot>
            ))}
            <StripSlot frame={frame} index={count} more>
              {props.more}
            </StripSlot>
          </View>
        </GlassSurface>
      </Animated.View>
    </View>
  );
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
  readonly inline?: boolean;
  readonly placement?: "sidebar";
  readonly strip?: SideStrip;
  readonly onOpenUsage?: (account?: RingAccount) => void;
  readonly onOpenStatusSettings?: () => void;
}) {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { visible, items, connection, ringChoices, combinedRings, strip, keyboardHeight } =
    useStatusAccessoryState(props.strip);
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
        collectLimitPools(collectLimitAccounts(presentations, { now }), now, recentUse),
        now,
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
  // UIKit narrows the accessory between Chats and Compose when scrolling.
  // Measure this instance, since both tab bar environments can be mounted.
  const [width, setWidth] = useState(0);
  const [itemWidths, setItemWidths] = useState<Partial<Record<StatusAccessoryItem, number>>>({});

  const counts = workspaceThreadCounts(threads, previewCounts);
  const workingCount = counts?.working ?? 0;
  const needsYouCount = counts?.needsYou ?? 0;

  if (props.hidden || !visible) return null;

  const otherItems = items.reduce((width, item) => {
    if (
      item === "limits" ||
      (item === "connection" && connection === null) ||
      ((item === "working" || item === "needsYou") && counts === null)
    )
      return width;
    return width + (itemWidths[item] ?? 0) + ITEM_GAP;
  }, 0);
  const layout = statusRingLayout(width, rings.length, props.inline, otherItems);
  const limit = strip?.limit ?? layout.limit;
  const visibleRings = statusRowVisibleRings(rings, use, limit);

  const openUsage = (account?: RingAccount) => {
    if (props.onOpenUsage) return props.onOpenUsage(account);
    if (account) {
      navigation.navigate("SettingsSheet", {
        screen: "SettingsContent",
        params: { screen: "SettingsUsageAccount", initial: false, params: account },
      });
      return;
    }
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsUsage", initial: false },
    });
  };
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

  const renderRing = (ring: StatusRing, vertical: boolean, all = false) => {
    const account = all ? null : ringAccount(ring);
    const label = ring.label ?? PROVIDER_DISPLAY_NAMES[ring.limits.driver] ?? ring.limits.driver;
    return (
      <Pressable
        key={ring.key}
        accessibilityRole="button"
        accessibilityLabel={`${label}, ${usedPercentLabel(ring.limits.tightest)}`}
        accessibilityHint={
          account
            ? "Opens plan activity. Long press for display settings."
            : "Opens usage. Long press for display settings."
        }
        onPress={() => openUsage(account ?? undefined)}
        onLongPress={openSettings}
        style={{
          width: vertical ? STRIP_CAPSULE_WIDTH : layout.cell,
          height: vertical ? "100%" : CAPSULE_HEIGHT,
        }}
        className="items-center justify-center active:opacity-60"
      >
        <LimitRing
          limits={ring.limits}
          size={vertical && strip ? Math.min(STRIP_RING_SIZE, strip.ringHeight - 4) : RING_SIZE}
        />
      </Pressable>
    );
  };

  if (props.strip && strip) {
    if (!items.includes("limits") || rings.length === 0) return null;
    const { shown, more } = visibleRings;
    // When the keyboard leaves room for only a ring, keep All usage one
    // tap away. The keyboard end event changes the shortcut, never geometry.
    const compact =
      keyboardHeight !== null &&
      statusStripFrame(
        props.strip.height,
        shown.length,
        strip.ringHeight,
        keyboardHeight,
        1,
        props.strip.top,
      ).height <
        2 * STRIP_PADDING + shown.length * strip.ringHeight + STRIP_MORE_HEIGHT;
    return (
      <DuoStatusStrip
        side={props.strip}
        cell={strip.ringHeight}
        rings={shown.map((ring, index) => renderRing(ring, true, compact && index === 0))}
        more={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="All usage limits"
            onPress={() => openUsage()}
            onLongPress={openSettings}
            style={{ height: STRIP_MORE_HEIGHT }}
            className="w-full items-center justify-center active:opacity-60"
          >
            {more > 0 ? (
              <Text className="text-[11px] font-t3-medium tabular-nums text-foreground-muted">
                +{more}
              </Text>
            ) : (
              <SymbolView name="chart.bar.xaxis" size={14} tintColorClassName="accent-icon-muted" />
            )}
          </Pressable>
        }
      />
    );
  }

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
              <View className="flex-row items-center">
                {visibleRings.shown.map((ring) => renderRing(ring, false))}
                {visibleRings.more > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={visibleRings.more + " more usage limits"}
                    accessibilityHint="Opens all usage limits. Long press for display settings."
                    onPress={() => openUsage()}
                    onLongPress={openSettings}
                    style={{ width: layout.moreWidth, height: CAPSULE_HEIGHT }}
                    className="items-center justify-center active:opacity-60"
                  >
                    <Text
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      className="text-xs font-t3-medium tabular-nums text-foreground-muted"
                    >
                      +{visibleRings.more}
                    </Text>
                  </Pressable>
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
                <Text
                  numberOfLines={1}
                  adjustsFontSizeToFit
                  className="shrink text-xs text-foreground-muted"
                >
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
  const ringItem = (item: RenderedItem) => item.key === "limits" && rings.length > 0;
  const pages = statusAccessoryPages(
    rendered,
    (item) => (ringItem(item) ? layout.used : (itemWidths[item.key] ?? layout.available)),
    layout.available,
    ITEM_GAP,
  );
  const row = (page: RenderedItem[]) => (
    <View
      key={page[0]!.key}
      style={{
        width,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: ITEM_GAP,
      }}
    >
      {page.map((item) => (
        <View
          key={item.key}
          style={{ maxWidth: layout.available }}
          onLayout={
            ringItem(item)
              ? undefined
              : (event) => {
                  const next = Math.ceil(event.nativeEvent.layout.width);
                  setItemWidths((current) =>
                    current[item.key] === next ? current : { ...current, [item.key]: next },
                  );
                }
          }
        >
          {item.node}
        </View>
      ))}
    </View>
  );
  const content = (
    <Pressable
      accessibilityRole="button"
      onLayout={(event) => setWidth(Math.floor(event.nativeEvent.layout.width))}
      accessible={!rendered.some(ringItem)}
      accessibilityLabel={rendered.map((item) => item.label).join(", ")}
      accessibilityHint="Opens usage. Long press to choose what shows here."
      onPress={() => openUsage()}
      onLongPress={openSettings}
      style={{ flex: 1, minHeight: CAPSULE_HEIGHT, justifyContent: "center" }}
      className="active:opacity-80"
    >
      {pages.length > 1 ? (
        <ScrollView
          horizontal
          key={width}
          pagingEnabled
          contentInsetAdjustmentBehavior="never"
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ alignItems: "center" }}
        >
          {pages.map(row)}
        </ScrollView>
      ) : (
        pages.map(row)
      )}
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
