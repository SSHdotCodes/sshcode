import { useId, useState, type ReactNode } from "react";
import {
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { AppText } from "../components/AppText";
import {
  canFoldUserMessage,
  USER_MESSAGE_FOLDED_LINES,
  USER_MESSAGE_THRESHOLD_LINES,
} from "./userMessageDisclosure.logic";

export interface UserMessageDisclosureProps {
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly fadeColor: string;
  readonly linkColor: string;
}

export function UserMessageDisclosure(
  props: UserMessageDisclosureProps & {
    readonly children: ReactNode;
    readonly renderText: (lines: number, measuring?: boolean) => ReactNode;
    readonly lineHeight: number;
  },
) {
  const { fontScale } = useWindowDimensions();
  return <MeasuredUserMessage {...props} key={fontScale} fontScale={fontScale} />;
}

interface MeasuredHeight {
  readonly width: number;
  readonly height: number;
}

function MeasuredUserMessage(
  props: Parameters<typeof UserMessageDisclosure>[0] & {
    readonly fontScale: number;
  },
) {
  const gradientId = `message-fade-${useId().replaceAll(":", "")}`;
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState<MeasuredHeight>();
  const [threshold, setThreshold] = useState<MeasuredHeight>();

  const naturalHeight =
    layout.width > 0 && natural !== undefined && natural.width === layout.width
      ? natural.height
      : undefined;
  const thresholdHeight =
    layout.width > 0 && threshold !== undefined && threshold.width === layout.width
      ? threshold.height
      : undefined;

  // Ordinary Markdown lines use at least this much space. Most user messages need no probes.
  const tallEnough =
    layout.height >= props.lineHeight * props.fontScale * USER_MESSAGE_FOLDED_LINES;
  const measured = naturalHeight !== undefined && thresholdHeight !== undefined;
  const foldable = measured && canFoldUserMessage(naturalHeight, thresholdHeight);
  const collapsed = foldable && !props.expanded;

  const handleContainerLayout = ({ nativeEvent: { layout: next } }: LayoutChangeEvent) =>
    setLayout((previous) =>
      previous.width === next.width && previous.height === next.height
        ? previous
        : { width: next.width, height: next.height },
    );

  // Measure both unclamped and threshold heights from the same CommonMark renderer at the bubble's
  // width while keeping `props.children` mounted across initial 0 -> width layout.
  const probeWidth = layout.width;
  const handleNaturalLayout = ({ nativeEvent: { layout: next } }: LayoutChangeEvent) => {
    if (probeWidth <= 0) return;
    setNatural((previous) =>
      previous !== undefined && previous.width === probeWidth && previous.height === next.height
        ? previous
        : { width: probeWidth, height: next.height },
    );
  };

  const handleThresholdLayout = ({ nativeEvent: { layout: next } }: LayoutChangeEvent) => {
    if (probeWidth <= 0) return;
    setThreshold((previous) =>
      previous !== undefined && previous.width === probeWidth && previous.height === next.height
        ? previous
        : { width: probeWidth, height: next.height },
    );
  };

  return (
    <View onLayout={handleContainerLayout} style={{ minWidth: 84 }}>
      <View style={collapsed ? { width: layout.width, maxWidth: "100%" } : undefined}>
        {collapsed ? props.renderText(USER_MESSAGE_FOLDED_LINES) : props.children}
        {collapsed ? (
          <Pressable
            accessible={false}
            importantForAccessibility="no"
            onPress={props.onToggle}
            className="absolute inset-x-0 bottom-0 h-7"
          >
            <View pointerEvents="none" style={StyleSheet.absoluteFill}>
              <Svg width="100%" height="100%">
                <Defs>
                  <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
                    <Stop offset={0} stopColor={props.fadeColor} stopOpacity={0} />
                    <Stop offset={1} stopColor={props.fadeColor} />
                  </LinearGradient>
                </Defs>
                <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
              </Svg>
            </View>
          </Pressable>
        ) : null}
      </View>
      {layout.width > 0 && tallEnough && !measured ? (
        // Probe at the bubble's real width using the same native layout as the clamped preview.
        <View
          key={layout.width}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{ position: "absolute", top: 0, width: layout.width, opacity: 0 }}
        >
          <View onLayout={handleNaturalLayout}>{props.renderText(0, true)}</View>
          <View onLayout={handleThresholdLayout}>
            {props.renderText(USER_MESSAGE_THRESHOLD_LINES, true)}
          </View>
        </View>
      ) : null}
      {foldable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          onPress={props.onToggle}
          className="min-h-11 items-end justify-center active:opacity-70"
        >
          <AppText className="text-xs font-t3-medium" style={{ color: props.linkColor }}>
            {props.expanded ? "Show less" : "Show more"}
          </AppText>
        </Pressable>
      ) : null}
    </View>
  );
}
