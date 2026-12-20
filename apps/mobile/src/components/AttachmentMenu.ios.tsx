import type { MenuAction } from "@react-native-menu/menu";
import { useIsFocused } from "@react-navigation/native";
import { use, useLayoutEffect, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewInstance,
} from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, {
  ZoomIn,
  ReduceMotion,
  measure,
  useAnimatedReaction,
  useAnimatedRef,
  useAnimatedStyle,
  useSharedValue,
  type AnimatedRef,
} from "react-native-reanimated";
import { FullWindowOverlay } from "react-native-screens";

import type { NativeLayoutMetrics } from "../lib/reserved-regions";
import { useNativeLayoutMetrics } from "../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../native/v5-workspace-context";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { attachmentMenuLayout } from "./attachmentMenuLayout";
import { ControlPillMenu } from "./ControlPill";
import type { ControlPillMenuProps } from "./ControlPillMenu.types";

const sources = new Map([
  ["photos", "Photos"],
  ["camera", "Camera"],
  ["files", "Files"],
]);
const enter = ZoomIn.duration(125).reduceMotion(ReduceMotion.System);

// The native menu on the folded phone dismissed the keyboard but kept
// presenting at the old insertion point, halfway up the conversation.
export function AttachmentMenu(props: ControlPillMenuProps) {
  const metrics = useNativeLayoutMetrics();
  return metrics && metrics.verticalBarEdge !== "none" ? (
    <DuoAttachmentMenu menu={props} metrics={metrics} />
  ) : (
    <ControlPillMenu {...props} />
  );
}

function DuoAttachmentMenu({
  menu,
  metrics,
}: {
  readonly menu: ControlPillMenuProps;
  readonly metrics: NativeLayoutMetrics;
}) {
  const anchor = useAnimatedRef<ViewInstance>();
  const [open, setOpen] = useState(false);
  const focused = useIsFocused();
  const active = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const visible = focused && active && !menu.accessibilityElementsHidden;
  if (open && !visible) setOpen(false);
  return (
    <>
      <Animated.View ref={anchor} collapsable={false} className="shrink-0">
        <Pressable
          accessible={menu.accessible}
          accessibilityLabel={menu.accessibilityLabel}
          accessibilityRole={menu.accessibilityRole}
          accessibilityState={{ expanded: open }}
          accessibilityElementsHidden={menu.accessibilityElementsHidden}
          importantForAccessibility={menu.importantForAccessibility}
          className="rounded-full active:opacity-60"
          onPress={() => setOpen(true)}
        >
          {menu.children}
        </Pressable>
      </Animated.View>
      {open && visible ? (
        <AttachmentChoices
          anchor={anchor}
          metrics={metrics}
          menu={menu}
          close={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function AttachmentChoices({
  anchor,
  metrics,
  menu,
  close,
}: {
  readonly anchor: AnimatedRef<ViewInstance>;
  readonly metrics: NativeLayoutMetrics;
  readonly menu: ControlPillMenuProps;
  readonly close: () => void;
}) {
  const keyboard = useReanimatedKeyboardAnimation();
  const { width, height, fontScale } = useWindowDimensions();
  const { top, bottom, left, right } = metrics.safeArea;
  const position = useSharedValue<ReturnType<typeof attachmentMenuLayout> | null>(null);
  // During the first commit Fabric can still be attaching a native sheet.
  // Keep a window measurement as a fallback until the UI can measure it.
  useLayoutEffect(() => {
    anchor.current?.measureInWindow((pageX, pageY, _, buttonHeight) => {
      if (buttonHeight > 0 && !position.get()) {
        position.set(
          attachmentMenuLayout(
            { pageX, pageY, height: buttonHeight },
            { width, height, top, bottom, left, right },
            -keyboard.height.get(),
          ),
        );
      }
    });
  }, [anchor, position, keyboard.height, width, height, top, bottom, left, right]);
  // Measure only on open, relayout or keyboard movement. The overlay
  // follows an interactive dismissal without a round trip through JS.
  useAnimatedReaction(
    () => -keyboard.height.value,
    (heightOfKeyboard) => {
      const rect = measure(anchor);
      if (rect)
        position.set(
          attachmentMenuLayout(rect, { width, height, top, bottom, left, right }, heightOfKeyboard),
        );
    },
  );
  const style = useAnimatedStyle(() =>
    position.value ? { ...position.value, opacity: 1 } : { opacity: 0 },
  );
  const tiles =
    fontScale <= 1.3 && width - left - right >= 280
      ? menu.actions.filter((a) => sources.has(a.id ?? ""))
      : [];
  const rows = menu.actions.filter((a) => !tiles.includes(a));
  const choice = (action: MenuAction, tile: boolean) => {
    const id = action.id ?? action.title;
    const disabled = action.attributes?.disabled;
    return (
      <Pressable
        key={id}
        accessibilityLabel={action.title}
        accessibilityRole={action.state ? "switch" : "button"}
        accessibilityState={{ disabled, checked: action.state ? action.state === "on" : undefined }}
        disabled={disabled}
        onPress={() => {
          close();
          menu.onPressAction?.({ nativeEvent: { event: id } });
        }}
        className={
          tile
            ? "flex-1 min-h-[70px] items-center justify-center gap-1.5 rounded-[18px] bg-foreground/5 active:bg-foreground/10 disabled:opacity-50"
            : "min-h-[46px] flex-row items-center gap-3 rounded-2xl px-3 py-2 active:bg-foreground/10 disabled:opacity-50"
        }
      >
        <SymbolView
          name={action.image as AppSymbolName}
          size={tile ? 22 : 19}
          tintColorClassName="accent-icon"
          type="monochrome"
        />
        <Text
          className={
            tile
              ? "text-[13px] font-t3-medium text-foreground"
              : "flex-1 text-[16px] text-foreground"
          }
        >
          {tile ? sources.get(id) : action.title}
        </Text>
        {action.state === "on" ? (
          <SymbolView name="checkmark" size={16} tintColorClassName="accent-icon" />
        ) : null}
      </Pressable>
    );
  };
  return (
    <FullWindowOverlay unstable_accessibilityContainerViewIsModal>
      <View style={StyleSheet.absoluteFill} accessibilityViewIsModal onAccessibilityEscape={close}>
        <Pressable
          className="bg-black/30"
          accessibilityLabel="Dismiss attachment menu"
          accessibilityRole="button"
          style={StyleSheet.absoluteFill}
          onPress={close}
        />
        <Animated.View style={[{ position: "absolute" }, style]}>
          <Animated.View entering={enter} style={{ maxHeight: "100%" }}>
            {/* A window overlay can cover both the status pill and text. Give
                every row, including the spaces between tiles, a solid surface. */}
            <View
              className="bg-card rounded-[26px] border border-foreground/15 shadow-xl shadow-black/25"
              style={{ borderCurve: "continuous", maxHeight: "100%" }}
            >
              <ScrollView
                style={{ borderRadius: 25, overflow: "hidden" }}
                keyboardShouldPersistTaps="always"
                bounces={false}
                contentContainerStyle={{ padding: 10 }}
              >
                {tiles.length ? (
                  <View className="flex-row gap-1.5">{tiles.map((a) => choice(a, true))}</View>
                ) : null}
                {rows.length && tiles.length ? (
                  <View className="my-2 mx-2 h-px bg-foreground/10" />
                ) : null}
                {rows.map((a) => choice(a, false))}
              </ScrollView>
            </View>
          </Animated.View>
        </Animated.View>
      </View>
    </FullWindowOverlay>
  );
}
