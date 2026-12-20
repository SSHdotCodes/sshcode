import type { ModelIconSource } from "@t3tools/client-runtime/model-makers";
import { TEAM_RING_MAX, teamRingSlots } from "@t3tools/client-runtime/state/subagent-display";
import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { ProviderIcon } from "../../components/ProviderIcon";
import { cn } from "../../lib/cn";

export interface TeamRingMember {
  readonly key: string;
  readonly model: ModelIconSource | undefined;
  readonly driver: string | undefined;
  readonly iconUrl: string | undefined;
  /** Finished, failed or stopped: its logo steps back. */
  readonly settled: boolean;
}

const RING_SIZE = 32;
const LOGO_SLOT = 14;
const LOGO_SIZE = 10;
/** One slow turn: motion that says "working" without pulling the eye. */
const TURN_MS = 18_000;

/**
 * A group of subagents as a ring of their models' logos, as on the Mac. The ring turns slowly
 * while any of them works and stands still once they all settle (or with Reduce Motion on);
 * each logo turns back so it stays upright.
 */
export function SubagentTeamRing(props: {
  readonly members: ReadonlyArray<TeamRingMember>;
  readonly working: boolean;
  readonly needsYou: boolean;
}) {
  const reduceMotion = useReducedMotion();
  const turn = useSharedValue(0);
  const spinning = props.working && !reduceMotion;
  useEffect(() => {
    if (!spinning) {
      cancelAnimation(turn);
      return;
    }
    const from = turn.value % 360;
    turn.value = from;
    turn.value = withRepeat(
      withTiming(from + 360, { duration: TURN_MS, easing: Easing.linear }),
      -1,
      false,
    );
    return () => {
      cancelAnimation(turn);
    };
  }, [spinning, turn]);
  const orbitStyle = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }));
  const uprightStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${-turn.value}deg` }],
  }));
  const shown = props.members.slice(0, TEAM_RING_MAX);
  const slots = teamRingSlots(shown.length);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="relative shrink-0 rounded-full bg-subtle"
      style={{ width: RING_SIZE, height: RING_SIZE, marginHorizontal: -2 }}
    >
      <Animated.View className="absolute inset-0" style={orbitStyle}>
        {shown.map((member, index) => {
          const slot = slots[index]!;
          return (
            <View
              key={member.key}
              className={cn("absolute items-center justify-center", member.settled && "opacity-40")}
              style={{
                left: `${slot.left}%`,
                top: `${slot.top}%`,
                width: LOGO_SLOT,
                height: LOGO_SLOT,
                marginLeft: -LOGO_SLOT / 2,
                marginTop: -LOGO_SLOT / 2,
              }}
            >
              <Animated.View style={uprightStyle}>
                <ProviderIcon
                  model={member.model}
                  provider={member.driver}
                  iconUrl={member.iconUrl}
                  size={LOGO_SIZE}
                />
              </Animated.View>
            </View>
          );
        })}
      </Animated.View>
      {props.needsYou || props.working ? (
        <View className="absolute -right-px -bottom-px rounded-full border-2 border-subtle">
          <View
            className={cn(
              "h-2 w-2 rounded-full",
              props.needsYou ? "bg-adaptive-amber-700-400" : "bg-adaptive-sky-600-400",
            )}
          />
        </View>
      ) : null}
    </View>
  );
}
