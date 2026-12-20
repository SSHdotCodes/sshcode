import { formatLiveElapsed } from "@t3tools/shared/orchestrationTiming";
import { MaskedView } from "@expo/ui/community/masked-view";
import {
  createContext,
  memo,
  use,
  useId,
  useLayoutEffect,
  useState,
  type ReactElement,
} from "react";
import { StyleSheet, View } from "react-native";
import Animated, { css, cubicBezier, type CSSAnimationPlayState } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { useAuraMotionState, useScreenInFront } from "../sessionAura/auraMotion";
import { WorkLogIconSlot } from "./work-log-layout";

// The feed also keeps measurement copies and rows beyond the viewport mounted.
export const WorkRowVisibleContext = createContext(true);

export function useWorkMotion(enabled = true) {
  const rowVisible = use(WorkRowVisibleContext);
  const inFront = useScreenInFront();
  const { foreground, reduceMotion } = useAuraMotionState();
  const visible = enabled && rowVisible && inFront && foreground;
  const playState: CSSAnimationPlayState | null = reduceMotion
    ? null
    : visible
      ? "running"
      : "paused";
  return { visible, playState };
}

// Native keyframes move only the two composited layers. Stable rules let a
// label or viewport change reuse the same animation, including its phase.
const motion = css.create({
  mark: {
    animationName: [
      { from: { transform: [{ rotate: "0deg" }] }, to: { transform: [{ rotate: "360deg" }] } },
      { from: { opacity: 0.45 }, to: { opacity: 1 } },
    ],
    animationDuration: [3_200, 1_600],
    animationTimingFunction: ["linear", "ease-in-out"],
    animationDirection: ["normal", "alternate"],
    animationIterationCount: "infinite",
  },
  sweep: {
    animationName: {
      from: { transform: [{ translateX: "-100%" }] },
      to: { transform: [{ translateX: "100%" }] },
    },
    animationDuration: 2_400,
    animationTimingFunction: cubicBezier(0.4, 0, 0.2, 1),
    animationIterationCount: "infinite",
  },
});

/** The real label sets the width. Its stationary mask clips a single moving
 * foreground gradient, so neither the glyphs nor the SVG change per frame. */
export function WorkSweep(props: {
  readonly children: ReactElement;
  readonly playState: CSSAnimationPlayState | null;
}) {
  const id = `work-sweep-${useId().replaceAll(":", "")}`;
  const { accentColor } = useResolveClassNames("accent-foreground");
  return (
    <View className="min-w-0 shrink overflow-hidden">
      {props.children}
      {props.playState !== null ? (
        <MaskedView
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          maskElement={props.children}
        >
          <Animated.View
            renderToHardwareTextureAndroid
            shouldRasterizeIOS
            style={[StyleSheet.absoluteFill, motion.sweep, { animationPlayState: props.playState }]}
          >
            <Svg width="100%" height="100%">
              <Defs>
                <LinearGradient id={id} x1="0%" x2="100%" y1="0%" y2="0%">
                  {/* Same band as stops at 40%, 50%, 60% on a triple-width gradient. */}
                  <Stop offset="0.2" stopColor={accentColor} stopOpacity={0} />
                  <Stop offset="0.5" stopColor={accentColor} />
                  <Stop offset="0.8" stopColor={accentColor} stopOpacity={0} />
                </LinearGradient>
              </Defs>
              <Rect width="100%" height="100%" fill={`url(#${id})`} />
            </Svg>
          </Animated.View>
        </MaskedView>
      ) : null}
    </View>
  );
}

const MARK_PATH =
  "M12 1.5c.5 0 .9.4 1 .9l1 6.6 6.6 1c.5.1.9.5.9 1s-.4.9-.9 1l-6.6 1-1 6.6c-.1.5-.5.9-1 .9s-.9-.4-1-.9l-1-6.6-6.6-1c-.5-.1-.9-.5-.9-1s.4-.9.9-1l6.6-1 1-6.6c.1-.5.5-.9 1-.9z";

export const LiveWorkIndicator = memo(function LiveWorkIndicator(props: {
  readonly label: string;
  readonly startedAt: number | null;
  readonly visible?: boolean;
  readonly compact?: boolean;
  readonly hideElapsed?: boolean;
}) {
  const { visible, playState } = useWorkMotion(props.visible);
  const { accentColor } = useResolveClassNames("accent-foreground");
  const textSize = props.compact ? "font-t3-medium text-xs" : "text-sm";
  return (
    <View
      accessible
      accessibilityLabel={props.label}
      className="min-w-0 flex-1 flex-row items-center gap-1.5"
    >
      <WorkLogIconSlot>
        <Animated.View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          renderToHardwareTextureAndroid
          shouldRasterizeIOS
          style={playState === null ? undefined : [motion.mark, { animationPlayState: playState }]}
        >
          <Svg width={14} height={14} viewBox="0 0 24 24" color={accentColor} fill="currentColor">
            <Path d={MARK_PATH} />
          </Svg>
        </Animated.View>
      </WorkLogIconSlot>
      <WorkSweep playState={playState}>
        <Text
          numberOfLines={1}
          ellipsizeMode="clip"
          className={cn(textSize, "text-foreground-muted")}
        >
          {props.label}
        </Text>
      </WorkSweep>
      {props.hideElapsed ? null : (
        <LiveWorkElapsed startedAt={props.startedAt} visible={visible} textSize={textSize} />
      )}
    </View>
  );
});

/** Only this text ticks. Wake on the work's next whole second, even after a
 * delayed callback, a background pause, or joining partway through a turn. */
function LiveWorkElapsed(props: {
  readonly startedAt: number | null;
  readonly visible: boolean;
  readonly textSize: string;
}) {
  const [firstSeen] = useState(Date.now);
  const [now, setNow] = useState(firstSeen);
  const startedAt = props.startedAt ?? firstSeen;
  useLayoutEffect(() => {
    if (!props.visible || !Number.isFinite(startedAt)) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      const elapsed = time - startedAt;
      const delay = elapsed < 3_000 ? 3_000 - elapsed : 1_000 - (elapsed % 1_000);
      timer = setTimeout(tick, Math.min(delay, 2_147_483_647));
    };
    tick();
    return () => clearTimeout(timer);
  }, [startedAt, props.visible]);
  const seconds = Math.floor((now - startedAt) / 1_000);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="ml-0.5 min-w-0 flex-1 self-stretch"
    >
      <View className="absolute inset-0 justify-center">
        <Text
          numberOfLines={1}
          ellipsizeMode="clip"
          className={cn(props.textSize, "tabular-nums text-foreground-muted opacity-55")}
        >
          {seconds >= 3 ? `· ${formatLiveElapsed(seconds)}` : ""}
        </Text>
      </View>
    </View>
  );
}
