import { memo, useCallback, useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  type FrameInfo,
  useAnimatedStyle,
  useFrameCallback,
  useSharedValue,
} from "react-native-reanimated";

import { useAuraMotionState, useScreenInFront } from "../sessionAura/auraMotion";

/**
 * Color in the chat list means state, never which chat it is. Every working row shares one blue
 * glow and every row that needs the user one amber tint; other rows stay plain. Light rows use
 * the same hues, the glow a little fainter (as the web sidebar's).
 */
export type ThreadRowState = "working" | "needsYou";

const BLUE = "123, 166, 240";
const AMBER = "217, 169, 60";

/** The glow's opacity at rest (paused, off screen, Reduce Motion, Low Power) and its breath. */
const REST = 0.8;
const BREATH = 0.2;
const PERIOD_MS = 4000;
/** A slow fade reads as smooth at 20 updates a second; fewer repaints than one per frame. */
const STEP_MS = 50;

function workingImages(dark: boolean) {
  const [edge, end, spot] = dark ? [0.06, 0.14, 0.17] : [0.05, 0.11, 0.14];
  return {
    // Builds from the right end, where the time and agent sit, and leaves the title clear.
    wash: `linear-gradient(90deg, transparent 36%, rgba(${BLUE}, ${edge}) 66%, rgba(${BLUE}, ${end}))`,
    spot: `radial-gradient(closest-side, rgba(${BLUE}, ${spot}), transparent)`,
  };
}

export const ThreadRowStateFill = memo(function ThreadRowStateFill(props: {
  readonly state: ThreadRowState;
  /** The row is near the screen (the list's swipe activation). */
  readonly active: boolean;
  readonly dark: boolean;
}) {
  if (props.state === "needsYou") {
    return (
      <View
        pointerEvents="none"
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: `rgba(${AMBER}, ${props.dark ? 0.085 : 0.14})` },
        ]}
      />
    );
  }
  return <WorkingGlow active={props.active} dark={props.dark} />;
});

/**
 * Only the glow's opacity moves, on the UI thread, in step on every working row (it follows the
 * frame clock, not when the row mounted). It rests whenever the row or its screen is out of view,
 * the app is in the background, a look sheet holds the list, or Reduce Motion or Low Power is on.
 */
const WorkingGlow = memo(function WorkingGlow(props: {
  readonly active: boolean;
  readonly dark: boolean;
}) {
  const motion = useAuraMotionState();
  const inFront = useScreenInFront();
  const breathing =
    props.active &&
    inFront &&
    motion.foreground &&
    !motion.reduceMotion &&
    !motion.lowPower &&
    !motion.listHeld;
  const opacity = useSharedValue(REST);
  const lastStep = useSharedValue(0);
  const tick = useCallback(
    (frame: FrameInfo) => {
      "worklet";
      if (frame.timestamp - lastStep.get() < STEP_MS) return;
      lastStep.set(frame.timestamp);
      opacity.set(REST + BREATH * Math.sin((frame.timestamp / PERIOD_MS) * 2 * Math.PI));
    },
    [lastStep, opacity],
  );
  const callback = useFrameCallback(tick, false);
  useEffect(() => {
    callback.setActive(breathing);
    if (!breathing) opacity.set(REST);
  }, [breathing, callback, opacity]);
  const breathStyle = useAnimatedStyle(() => ({ opacity: opacity.get() }));
  const images = workingImages(props.dark);
  return (
    <Animated.View
      pointerEvents="none"
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, breathStyle]}
    >
      <View style={[StyleSheet.absoluteFill, { experimental_backgroundImage: images.wash }]} />
      <View style={[styles.spot, { experimental_backgroundImage: images.spot }]} />
    </Animated.View>
  );
});

const styles = StyleSheet.create({
  spot: { position: "absolute", right: -34, top: -22, width: 170, height: 104 },
});
