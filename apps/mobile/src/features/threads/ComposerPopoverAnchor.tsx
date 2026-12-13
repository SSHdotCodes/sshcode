import { HeaderHeightContext } from "@react-navigation/elements";
import { useIsFocused } from "@react-navigation/native";
import {
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { findNodeHandle, useWindowDimensions, View, type ViewInstance } from "react-native";
import {
  KeyboardControllerNative,
  useReanimatedKeyboardAnimation,
} from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { IOS_NAV_BAR_HEIGHT } from "../../lib/layoutMetrics";
import { useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { composerMenuLayout } from "./composerMenuLayout";

type Frame = { x: number; y: number; width: number };

export function ComposerPopoverAnchor(props: {
  readonly children: ReactNode;
  readonly screenRef: RefObject<ViewInstance | null>;
  readonly draftDock?: { readonly keyboardOpenedOffset: number };
  readonly labelHeight: number;
  readonly rowHeights: readonly number[];
}) {
  const focused = useIsFocused();
  const active = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const anchor = useRef<ViewInstance>(null);
  const [frame, setFrame] = useState<Frame | null>(null);
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const safe = useNativeLayoutMetrics()?.safeArea ?? insets;
  const headerHeight = use(HeaderHeightContext) ?? safe.top + IOS_NAV_BAR_HEIGHT;
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const { screenRef, labelHeight, rowHeights } = props;
  const keyboardOpenedOffset = props.draftDock?.keyboardOpenedOffset ?? 0;

  // A native sheet or split column can have its own React layout root. Get its
  // window origin from UIKit, outside the keyboard transform.
  useEffect(() => {
    const tag = findNodeHandle(screenRef.current);
    if (!focused || !active || tag == null) return;
    let cancelled = false;
    void KeyboardControllerNative.viewPositionInWindow(tag).then(
      ({ x, y }) => {
        if (!cancelled) setOrigin({ x, y });
      },
      () =>
        screenRef.current?.measureInWindow((x, y) => {
          if (!cancelled) setOrigin({ x, y });
        }),
    );
    return () => {
      cancelled = true;
    };
  }, [screenRef, focused, active, width, height, insets, headerHeight]);

  // measureLayout excludes transforms. Recheck when padding or the dashboard
  // moves the dock without changing the anchor's size.
  const measure = () => {
    if (!screenRef.current) return;
    anchor.current?.measureLayout(screenRef.current, (x, y, width) => {
      setFrame((old) =>
        old?.x === x && old.y === y && old.width === width ? old : { x, y, width },
      );
    });
  };
  useLayoutEffect(measure);

  const keyboard = useReanimatedKeyboardAnimation();
  const style = useAnimatedStyle(() => {
    if (!frame || !origin) return { opacity: 0 };
    const left = Math.max(safe.left, origin.x + frame.x);
    const right = Math.min(width - safe.right, origin.x + frame.x + frame.width);
    const { bottom, maxHeight } = composerMenuLayout({
      composerTop:
        origin.y + frame.y + keyboard.height.value + keyboard.progress.value * keyboardOpenedOffset,
      headerBottom: origin.y + headerHeight,
      safeTop: Math.max(origin.y, safe.top),
      labelHeight,
      rowHeights,
    });
    return {
      opacity: 1,
      left,
      width: Math.max(0, right - left),
      bottom: height - bottom,
      maxHeight,
    };
  });

  return (
    <>
      <View
        ref={anchor}
        collapsable={false}
        pointerEvents="none"
        className={!props.draftDock ? "absolute inset-0" : "absolute top-1 bottom-0 inset-x-[12px]"}
        onLayout={measure}
      />
      {focused && active && frame && origin ? (
        <FullWindowOverlay unstable_accessibilityContainerViewIsModal={false}>
          <Animated.View style={[{ position: "absolute" }, style]}>{props.children}</Animated.View>
        </FullWindowOverlay>
      ) : null}
    </>
  );
}
