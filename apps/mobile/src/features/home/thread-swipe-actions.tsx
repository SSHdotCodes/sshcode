import { SymbolView } from "../../components/AppSymbol";
import { ControlPillMenu } from "../../components/ControlPill";
import type { MenuAction } from "@react-native-menu/menu";
import * as Haptics from "expo-haptics";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  ColorValue,
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleProp,
  ViewStyle,
} from "react-native";
import { Pressable, View } from "react-native";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  ReduceMotion,
  interpolate,
  runOnJS,
  runOnUI,
  type SharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/AppText";
import { SwipeRowActivationContext, type SwipeRowActivation } from "./swipe-row-activation";
import { registerThreadDismissal } from "./thread-dismissal";
import { createSwipeableHandle } from "./swipeable-handle";

// Wide enough for the longest action label ("Unarchive").
const ACTION_ITEM_WIDTH = 58;
const ACTION_CIRCLE_SIZE = 36;
const ACTION_ICON_SIZE = 15;
const COMPACT_ACTION_CIRCLE_SIZE = 28;
const COMPACT_ACTION_ICON_SIZE = 13;

export const THREAD_SWIPE_ACTIONS_WIDTH = ACTION_ITEM_WIDTH * 2;
export const THREAD_SWIPE_SPRING = {
  damping: 26,
  mass: 0.7,
  overshootClamping: true,
  stiffness: 330,
};

interface ThreadSwipeAction {
  readonly accessibilityLabel: string;
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly label: string;
  readonly menu?: {
    readonly actions: MenuAction[];
    readonly onPressAction: NonNullable<ComponentProps<typeof ControlPillMenu>["onPressAction"]>;
    /** Runs as the menu starts opening, so time-dependent actions can refresh. */
    readonly onOpen?: () => void;
    readonly title?: string;
  };
  readonly onPress: () => void;
}

interface ThreadSwipeSecondaryAction extends ThreadSwipeAction {
  readonly tone: "primary" | "secondary" | "danger";
}

function swipeActionsWidth(hasSecondaryAction: boolean) {
  return hasSecondaryAction ? THREAD_SWIPE_ACTIONS_WIDTH : ACTION_ITEM_WIDTH;
}

/** `undefined` keeps the v1 Delete default; `null` means one action only. */
function resolveSecondaryAction(input: {
  readonly close: () => void;
  readonly onDelete: () => void;
  readonly secondaryAction: ThreadSwipeAction | null | undefined;
  readonly threadTitle: string;
}): ThreadSwipeSecondaryAction | null {
  if (input.secondaryAction === null) return null;
  if (input.secondaryAction === undefined) {
    return {
      accessibilityLabel: `Delete ${input.threadTitle}`,
      tone: "danger",
      icon: "trash",
      label: "Delete",
      onPress: () => {
        input.close();
        input.onDelete();
      },
    };
  }
  const action = input.secondaryAction;
  return {
    ...action,
    tone: "secondary",
    menu:
      action.menu === undefined
        ? undefined
        : {
            ...action.menu,
            onPressAction: (event) => {
              input.close();
              action.menu?.onPressAction(event);
            },
          },
    onPress: () => {
      input.close();
      action.onPress();
    },
  };
}

/**
 * Delivers the scroll gate to swipeables via context so that flipping it does
 * NOT re-render whole rows: putting the flag in list extraData/renderItem deps
 * re-rendered every visible row (hooks, subscriptions and all) exactly at
 * scroll start — peak frame pressure. As a context value only the
 * ThreadSwipeable consumers re-render.
 */
const SwipeableScrollGateContext = createContext(true);

export function SwipeableScrollGateProvider(props: {
  readonly enabled: boolean;
  readonly activation?: SwipeRowActivation;
  readonly children: ReactNode;
}) {
  return (
    <SwipeableScrollGateContext.Provider value={props.enabled}>
      <SwipeRowActivationContext value={props.activation ?? null}>
        {props.children}
      </SwipeRowActivationContext>
    </SwipeableScrollGateContext.Provider>
  );
}

/**
 * Gates row swipes on list scroll activity, mirroring UIKit's own swipe
 * actions (`!isDragging && !isDecelerating`). failOffsetY on the swipe pan
 * covers the first pan of a scroll, but trackpad scroll sessions spawn fresh
 * gesture sessions (momentum catch, direction changes) whose reset
 * translation can re-activate a swipe mid-scroll — so while the list has
 * moved vertically during an active drag/momentum phase, row swipes are
 * disabled entirely.
 *
 * Spread the returned handlers onto the list and pass `swipeEnabled` to rows.
 */
export function useSwipeableScrollGate(options?: {
  readonly onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onScrollBeginDrag?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
}) {
  const [gateActive, setGateActive] = useState(false);
  const gateActiveRef = useRef(false);
  const draggingRef = useRef(false);
  const dragStartYRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const externalOnScroll = options?.onScroll;
  const externalOnScrollBeginDrag = options?.onScrollBeginDrag;

  const update = useCallback((next: boolean) => {
    if (gateActiveRef.current !== next) {
      gateActiveRef.current = next;
      setGateActive(next);
    }
  }, []);
  const clearSettle = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearSettle, [clearSettle]);

  const onScrollBeginDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      draggingRef.current = true;
      dragStartYRef.current = event.nativeEvent.contentOffset.y;
      clearSettle();
      externalOnScrollBeginDrag?.(event);
    },
    [clearSettle, externalOnScrollBeginDrag],
  );
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Only vertical movement during a user drag arms the gate — a purely
      // horizontal row swipe never moves contentOffset.y, and inset-driven
      // offset changes at mount happen outside a drag.
      if (
        draggingRef.current &&
        !gateActiveRef.current &&
        Math.abs(event.nativeEvent.contentOffset.y - dragStartYRef.current) > 4
      ) {
        update(true);
      }
      externalOnScroll?.(event);
    },
    [externalOnScroll, update],
  );
  const onScrollEndDrag = useCallback(() => {
    draggingRef.current = false;
    clearSettle();
    // If momentum follows, onMomentumScrollBegin cancels this and the gate
    // stays armed until the deceleration finishes.
    settleTimerRef.current = setTimeout(() => update(false), 160);
  }, [clearSettle, update]);
  const onMomentumScrollBegin = useCallback(() => {
    clearSettle();
  }, [clearSettle]);
  const onMomentumScrollEnd = useCallback(() => {
    update(false);
  }, [update]);

  return {
    swipeEnabled: !gateActive,
    scrollGateHandlers: {
      onScroll,
      onScrollBeginDrag,
      onScrollEndDrag,
      onMomentumScrollBegin,
      onMomentumScrollEnd,
    },
  };
}

interface ThreadSwipeableProps {
  readonly backgroundColor: ColorValue;
  readonly children: (close: () => void) => ReactNode;
  /** Uses action visuals that fit inside compact 44pt rows. The press target
   * still spans the row's full height and width. */
  readonly compactActions?: boolean;
  readonly containerStyle?: StyleProp<ViewStyle>;
  /** Disables NEW swipe activations (e.g. while the list scrolls). */
  readonly enabled?: boolean;
  readonly enableTrackpadSwipe?: boolean;
  /**
   * What a full swipe commits. Omitted keeps the v1 Delete behavior only when
   * the built-in Delete secondary action is in use; custom or absent
   * secondary actions default to the advertised primary action.
   */
  readonly fullSwipeAction?: "delete" | "primary";
  readonly fullSwipeWidth: number;
  readonly onDelete: () => void;
  readonly onSwipeableClose?: (methods: SwipeableMethods) => void;
  readonly onSwipeableWillOpen?: (methods: SwipeableMethods) => void;
  readonly primaryAction: ThreadSwipeAction;
  readonly threadKey: string;
  /**
   * Omitted keeps the v1 destructive Delete action. Explicit null opts out of
   * a secondary action entirely so a gated Snooze can never fall back to an
   * unadvertised Delete.
   */
  readonly secondaryAction?: ThreadSwipeAction | null;
  /**
   * Identity of the content being wrapped. When a recycled list reuses this
   * component for a different item, the swipeable snaps back to closed so an
   * open/mid-drag state can't leak onto another row.
   */
  readonly resetKey?: string;
  /** Paints the row without swipe machinery; see swipe-row-activation. */
  readonly dormant?: boolean;
  readonly simultaneousWith?: ComponentProps<typeof ReanimatedSwipeable>["simultaneousWith"];
  readonly threadTitle: string;
}

const closeDormant = () => {};

export function ThreadSwipeable(props: ThreadSwipeableProps) {
  if (props.dormant) {
    // Mirrors ReanimatedSwipeable's container and children views.
    return (
      <View
        style={[
          { overflow: "hidden", backgroundColor: props.backgroundColor },
          props.containerStyle,
        ]}
      >
        <View style={{ backgroundColor: props.backgroundColor }}>
          {props.children(closeDormant)}
        </View>
      </View>
    );
  }
  // Recycled content gets fresh native and animation state. Late callbacks
  // from the previous row retain its action, never the replacement's action.
  return <ThreadSwipeableRow key={props.resetKey} {...props} />;
}

interface ActiveSwipeSlot {
  readonly translation: SharedValue<number>;
  readonly actionOpacity: SharedValue<number>;
}

type DismissState =
  | null
  | { readonly kind: "swipe-slide" }
  | { readonly kind: "fallback-slide"; readonly height: number; readonly width: number }
  | { readonly kind: "collapse-height"; readonly height: number };

const FAIL_OFFSET_Y: [number, number] = [-10, 10];

function ThreadSwipeableRow(props: ThreadSwipeableProps) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  // What the lists see as this row; see swipeable-handle.
  const [swipeSlot] = useState(createSwipeableHandle);
  const swipeHandle = swipeSlot.handle;
  const attachSwipeable = useCallback(
    (methods: SwipeableMethods | null) => {
      swipeableRef.current = methods;
      swipeSlot.attach(methods);
    },
    [swipeSlot],
  );
  const fullSwipeArmedRef = useRef(false);
  const hasSecondaryAction = props.secondaryAction !== null;
  const actionsWidth = swipeActionsWidth(hasSecondaryAction);
  const fullSwipeThreshold = Math.max(actionsWidth + 44, props.fullSwipeWidth * 0.58);
  const fullSwipeAction =
    props.fullSwipeAction ?? (props.secondaryAction === undefined ? "delete" : "primary");
  const close = useCallback(() => swipeableRef.current?.close(), []);
  const gateEnabled = use(SwipeableScrollGateContext);
  const mountedRef = useRef(true);
  const dismissalRef = useRef<{ finished: Promise<void>; restore: () => void } | null>(null);
  const pendingDismissRef = useRef<(() => void) | null>(null);
  const activeSwipeSlotRef = useRef<ActiveSwipeSlot | null>(null);
  const lastLayoutRef = useRef({ height: 0, width: props.fullSwipeWidth });
  const [actionsMounted, setActionsMounted] = useState(false);
  const [dismissState, setDismissState] = useState<DismissState>(null);
  const isDismissing = dismissState !== null;
  const primaryAction = props.primaryAction;
  const onSwipeableClose = props.onSwipeableClose;
  const onSwipeableWillOpen = props.onSwipeableWillOpen;
  const onDelete = props.onDelete;

  const restoreRow = useCallback(() => {
    if (!mountedRef.current) return;
    dismissalRef.current = null;
    setActionsMounted(false);
    const activeSlot = activeSwipeSlotRef.current;
    runOnUI((methods: SwipeableMethods | null, opacity: SharedValue<number> | null) => {
      "worklet";
      methods?.reset();
      methods?.close();
      opacity?.set(1);
    })(swipeableRef.current, activeSlot?.actionOpacity ?? null);
    setDismissState(null);
  }, []);

  const finishDismiss = useCallback(() => {
    const finish = pendingDismissRef.current;
    pendingDismissRef.current = null;
    finish?.();
  }, []);

  const handleSwipeSlideFinished = useCallback(() => {
    if (!mountedRef.current || pendingDismissRef.current === null) return;
    const height = lastLayoutRef.current.height;
    if (height <= 0) {
      finishDismiss();
      return;
    }
    setDismissState({ kind: "collapse-height", height });
  }, [finishDismiss]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const activeSlot = activeSwipeSlotRef.current;
      if (activeSlot) {
        cancelAnimation(activeSlot.translation);
        cancelAnimation(activeSlot.actionOpacity);
      }
      // Recycling a row must not prevent the waiting action from running.
      finishDismiss();
    };
  }, [finishDismiss]);

  const animateSwipeSlide = useCallback(
    (translation: SharedValue<number>, actionOpacity: SharedValue<number>, slideWidth: number) => {
      "worklet";
      const timing = {
        duration: 220,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      };
      actionOpacity.set(withTiming(0, timing));
      translation.set(
        withTiming(Math.min(translation.value, -slideWidth), timing, (finished) => {
          if (finished) runOnJS(handleSwipeSlideFinished)();
        }),
      );
    },
    [handleSwipeSlideFinished],
  );

  useLayoutEffect(
    () =>
      registerThreadDismissal(props.threadKey, () => {
        if (dismissalRef.current) return dismissalRef.current;
        const finished = new Promise<void>((resolve) => {
          pendingDismissRef.current = resolve;
        });
        fullSwipeArmedRef.current = false;
        if (swipeableRef.current) onSwipeableClose?.(swipeHandle);
        const activeSlot = activeSwipeSlotRef.current;
        const slideWidth =
          lastLayoutRef.current.width > 0 ? lastLayoutRef.current.width : props.fullSwipeWidth;
        if (activeSlot !== null) {
          setDismissState({ kind: "swipe-slide" });
          runOnUI(animateSwipeSlide)(activeSlot.translation, activeSlot.actionOpacity, slideWidth);
        } else {
          setDismissState({
            kind: "fallback-slide",
            height: lastLayoutRef.current.height,
            width: slideWidth,
          });
        }
        dismissalRef.current = { finished, restore: restoreRow };
        return dismissalRef.current;
      }),
    [
      animateSwipeSlide,
      onSwipeableClose,
      props.fullSwipeWidth,
      props.threadKey,
      restoreRow,
      swipeHandle,
    ],
  );

  const commitPrimaryAction = useCallback(() => {
    primaryAction.onPress();
    if (!pendingDismissRef.current) swipeableRef.current?.close();
  }, [primaryAction]);

  const handleRelease = useCallback(
    (translation: SharedValue<number>) => {
      "worklet";
      if (isDismissing) return true;
      if (fullSwipeAction === "primary" && -translation.value >= fullSwipeThreshold) {
        runOnJS(commitPrimaryAction)();
        return true;
      }
      return false;
    },
    [commitPrimaryAction, fullSwipeAction, fullSwipeThreshold, isDismissing],
  );

  const handleFullSwipeArmedChange = useCallback((armed: boolean) => {
    if (armed && !fullSwipeArmedRef.current) {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    fullSwipeArmedRef.current = armed;
  }, []);

  const handleRowLayout = useCallback(({ nativeEvent: { layout } }: LayoutChangeEvent) => {
    lastLayoutRef.current = layout;
  }, []);

  const actionSlotStyle = useMemo(
    () => ({ width: actionsWidth, height: "100%" as const }),
    [actionsWidth],
  );
  const childrenContainerStyle = useMemo(
    () => ({ backgroundColor: props.backgroundColor }),
    [props.backgroundColor],
  );
  const swipeableContainerStyle = useMemo(
    () => [{ backgroundColor: props.backgroundColor }, props.containerStyle],
    [props.backgroundColor, props.containerStyle],
  );

  const renderRightActions = useCallback(
    (
      _progress: SharedValue<number>,
      translation: SharedValue<number>,
      methods: SwipeableMethods,
    ) => (
      <View style={actionSlotStyle}>
        {actionsMounted ? (
          <SwipeActionSlot activeSlotRef={activeSwipeSlotRef} translation={translation}>
            <ThreadSwipeActions
              backgroundColor={props.backgroundColor}
              compact={props.compactActions === true}
              fullSwipeAction={fullSwipeAction}
              fullSwipeThreshold={fullSwipeThreshold}
              onFullSwipeArmedChange={handleFullSwipeArmedChange}
              primaryAction={{
                ...primaryAction,
                onPress: commitPrimaryAction,
              }}
              secondaryAction={resolveSecondaryAction({
                close: () => methods.close(),
                onDelete,
                secondaryAction: props.secondaryAction,
                threadTitle: props.threadTitle,
              })}
              translation={translation}
            />
          </SwipeActionSlot>
        ) : null}
      </View>
    ),
    [
      actionSlotStyle,
      actionsMounted,
      commitPrimaryAction,
      fullSwipeAction,
      fullSwipeThreshold,
      handleFullSwipeArmedChange,
      onDelete,
      primaryAction,
      props.backgroundColor,
      props.compactActions,
      props.secondaryAction,
      props.threadTitle,
    ],
  );

  const rowBody = (
    <View onLayout={handleRowLayout}>
      <ReanimatedSwipeable
        ref={attachSwipeable}
        animationOptions={THREAD_SWIPE_SPRING}
        childrenContainerStyle={childrenContainerStyle}
        containerStyle={swipeableContainerStyle}
        dragOffsetFromRight={-8}
        enabled={!isDismissing && props.enabled !== false && gateEnabled}
        enableTrackpadTwoFingerGesture={props.enableTrackpadSwipe ?? true}
        // Fail the swipe once the pan is vertically dominant (patched-in RNGH
        // prop) — otherwise trackpad scrolls with ~8px of horizontal drift
        // start opening rows because the swipe pan runs simultaneously with
        // the list scroll gesture and never gets disqualified by Y movement.
        failOffsetY={FAIL_OFFSET_Y}
        friction={1}
        onSwipeableClose={() => {
          fullSwipeArmedRef.current = false;
          if (!dismissalRef.current) setActionsMounted(false);
          if (swipeableRef.current) {
            onSwipeableClose?.(swipeHandle);
          }
        }}
        onSwipeableRelease={handleRelease}
        onSwipeableOpenStartDrag={() => {
          if (!dismissalRef.current) setActionsMounted(true);
          if (swipeableRef.current) {
            onSwipeableWillOpen?.(swipeHandle);
          }
        }}
        onSwipeableWillOpen={() => {
          const methods = swipeableRef.current;
          if (!methods) {
            return;
          }
          if (!dismissalRef.current) setActionsMounted(true);
          onSwipeableWillOpen?.(swipeHandle);
          if (fullSwipeArmedRef.current && fullSwipeAction !== "primary") {
            fullSwipeArmedRef.current = false;
            methods.close();
            onDelete();
          }
        }}
        overshootFriction={1}
        overshootRight
        renderRightActions={renderRightActions}
        rightThreshold={actionsWidth * 0.42}
        simultaneousWith={props.simultaneousWith}
      >
        {props.children(close)}
      </ReanimatedSwipeable>
    </View>
  );

  // Idle rows stay plain Views with zero Reanimated shared values or Animated.Views.
  return (
    <View pointerEvents={isDismissing ? "none" : "auto"}>
      {dismissState?.kind === "fallback-slide" ? (
        <FallbackDismissRow
          height={dismissState.height}
          width={dismissState.width}
          onFinished={finishDismiss}
        >
          {rowBody}
        </FallbackDismissRow>
      ) : dismissState?.kind === "collapse-height" ? (
        <DismissCollapseView height={dismissState.height} onFinished={finishDismiss} />
      ) : (
        rowBody
      )}
    </View>
  );
}

function FallbackDismissRow(props: {
  readonly children: ReactNode;
  readonly height: number;
  readonly width: number;
  readonly onFinished: () => void;
}) {
  const { height, width, onFinished } = props;
  const translateX = useSharedValue(0);
  const collapse = useSharedValue(0);
  const collapsing = useSharedValue(false);

  useLayoutEffect(() => {
    runOnUI(() => {
      "worklet";
      const timing = {
        duration: 220,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      };
      translateX.set(
        withTiming(-width, timing, (finished) => {
          if (!finished) return;
          if (height <= 0) {
            runOnJS(onFinished)();
            return;
          }
          collapsing.set(true);
          collapse.set(
            withTiming(1, { ...timing, duration: 180 }, (collapsed) => {
              if (collapsed) runOnJS(onFinished)();
            }),
          );
        }),
      );
    })();
    return () => {
      cancelAnimation(translateX);
      cancelAnimation(collapse);
    };
  }, [collapse, collapsing, height, onFinished, translateX, width]);

  const style = useAnimatedStyle(() => ({
    height: collapsing.value && height > 0 ? height * (1 - collapse.value) : "auto",
    pointerEvents: "none",
    overflow: "hidden",
    transform: [{ translateX: translateX.value }],
  }));

  return <Animated.View style={style}>{props.children}</Animated.View>;
}

function DismissCollapseView(props: { readonly height: number; readonly onFinished: () => void }) {
  const { height, onFinished } = props;
  const collapse = useSharedValue(0);

  useLayoutEffect(() => {
    if (height <= 0) {
      onFinished();
      return;
    }
    runOnUI(() => {
      "worklet";
      collapse.set(
        withTiming(
          1,
          {
            duration: 180,
            easing: Easing.out(Easing.cubic),
            reduceMotion: ReduceMotion.System,
          },
          (collapsed) => {
            if (collapsed) runOnJS(onFinished)();
          },
        ),
      );
    })();
    return () => {
      cancelAnimation(collapse);
    };
  }, [collapse, height, onFinished]);

  const style = useAnimatedStyle(() => ({
    height: height * (1 - collapse.value),
    pointerEvents: "none",
    overflow: "hidden",
  }));

  return <Animated.View style={style} />;
}

function SwipeActionSlot({
  activeSlotRef,
  children,
  translation,
}: {
  readonly activeSlotRef: RefObject<ActiveSwipeSlot | null>;
  readonly children: ReactNode;
  readonly translation: SharedValue<number>;
}) {
  const actionOpacity = useSharedValue(1);
  const style = useAnimatedStyle(() => ({ opacity: actionOpacity.value, height: "100%" }));
  const attach = useCallback(() => {
    const slot: ActiveSwipeSlot = { translation, actionOpacity };
    activeSlotRef.current = slot;
    return () => {
      cancelAnimation(actionOpacity);
      if (activeSlotRef.current === slot) activeSlotRef.current = null;
    };
  }, [actionOpacity, activeSlotRef, translation]);

  return (
    <Animated.View ref={attach} style={style}>
      {children}
    </Animated.View>
  );
}

function SwipeActionButton(props: {
  readonly accessibilityLabel: string;
  readonly actionsWidth: number;
  readonly tone: "primary" | "secondary" | "danger";
  readonly compact: boolean;
  readonly entryRange: readonly [number, number];
  readonly fullSwipeThreshold: number;
  readonly icon: ComponentProps<typeof SymbolView>["name"];
  readonly label: string;
  readonly menu?: ThreadSwipeAction["menu"];
  readonly onPress: () => void;
  readonly stretchesOnFullSwipe: boolean;
  readonly translation: SharedValue<number>;
}) {
  const {
    actionsWidth,
    entryRange: [entryRangeStart, entryRangeEnd],
    fullSwipeThreshold,
    stretchesOnFullSwipe,
    translation,
  } = props;
  const circleSize = props.compact ? COMPACT_ACTION_CIRCLE_SIZE : ACTION_CIRCLE_SIZE;
  const iconSize = props.compact ? COMPACT_ACTION_ICON_SIZE : ACTION_ICON_SIZE;
  const actionStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const entryProgress = interpolate(
      reveal,
      [entryRangeStart, entryRangeEnd],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const stretch = Math.max(reveal - actionsWidth, 0);
    const fullSwipeProgress = interpolate(
      reveal,
      [actionsWidth, fullSwipeThreshold + 20],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      opacity: stretchesOnFullSwipe ? entryProgress : entryProgress * (1 - fullSwipeProgress),
      transform: [
        {
          translateX:
            interpolate(entryProgress, [0, 1], [22, 0]) - (stretchesOnFullSwipe ? 0 : stretch),
        },
        { scale: interpolate(entryProgress, [0, 1], [0.78, 1]) },
      ],
    };
  });
  const circleStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const stretch = stretchesOnFullSwipe ? Math.max(reveal - actionsWidth, 0) : 0;

    return {
      transform: [{ translateX: -stretch }],
      width: circleSize + stretch,
    };
  });
  const iconStyle = useAnimatedStyle(() => {
    const reveal = Math.max(-translation.value, 0);
    const stretch = stretchesOnFullSwipe ? Math.max(reveal - actionsWidth, 0) : 0;
    const armedProgress = interpolate(
      reveal,
      [fullSwipeThreshold, fullSwipeThreshold + 20],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      transform: [{ translateX: -stretch * (0.5 + armedProgress * 0.5) }],
    };
  });
  const labelStyle = useAnimatedStyle(() => {
    if (!stretchesOnFullSwipe) {
      return { opacity: 1 };
    }

    const reveal = Math.max(-translation.value, 0);
    const stretch = Math.max(reveal - actionsWidth, 0);
    return {
      opacity: interpolate(
        reveal,
        [fullSwipeThreshold - 24, fullSwipeThreshold],
        [1, 0],
        Extrapolation.CLAMP,
      ),
      transform: [{ translateX: -stretch * 0.5 }],
    };
  });

  const button = (
    <Pressable
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      onPress={props.menu === undefined ? props.onPress : undefined}
      style={({ pressed }) => ({
        alignItems: "center",
        height: "100%",
        justifyContent: "center",
        opacity: pressed ? 0.72 : 1,
        width: "100%",
      })}
    >
      <View style={{ height: circleSize, width: circleSize }}>
        <Animated.View
          className={
            props.tone === "danger"
              ? "bg-danger"
              : props.tone === "secondary"
                ? "bg-secondary"
                : "bg-primary"
          }
          style={[
            {
              borderRadius: 999,
              height: circleSize,
              left: 0,
              position: "absolute",
              top: 0,
            },
            circleStyle,
          ]}
        />
        <Animated.View
          style={[
            {
              alignItems: "center",
              height: circleSize,
              justifyContent: "center",
              left: 0,
              position: "absolute",
              top: 0,
              width: circleSize,
            },
            iconStyle,
          ]}
        >
          <SymbolView
            name={props.icon}
            size={iconSize}
            tintColorClassName={
              props.tone === "danger"
                ? "accent-danger-foreground"
                : props.tone === "secondary"
                  ? "accent-secondary-foreground"
                  : "accent-primary-foreground"
            }
            type="monochrome"
          />
        </Animated.View>
      </View>
      <Animated.View
        style={[
          { height: 14, justifyContent: "center", paddingTop: props.compact ? 0 : 2 },
          labelStyle,
        ]}
      >
        <Text className="text-3xs font-t3-medium text-foreground-muted" numberOfLines={1}>
          {props.label}
        </Text>
      </Animated.View>
    </Pressable>
  );

  return (
    <Animated.View
      style={[
        {
          alignItems: "center",
          height: "100%",
          justifyContent: "center",
          width: ACTION_ITEM_WIDTH,
          zIndex: props.stretchesOnFullSwipe ? 2 : 1,
        },
        actionStyle,
      ]}
    >
      {props.menu === undefined ? (
        button
      ) : (
        <ControlPillMenu
          actions={props.menu.actions}
          onPressAction={props.menu.onPressAction}
          onMenuInteractionStart={props.menu.onOpen}
          onOpenMenu={props.menu.onOpen}
          title={props.menu.title}
          style={{ height: "100%", width: "100%" }}
        >
          {button}
        </ControlPillMenu>
      )}
    </Animated.View>
  );
}

export function ThreadSwipeActions(props: {
  readonly backgroundColor: ColorValue;
  readonly compact: boolean;
  readonly fullSwipeAction?: "delete" | "primary";
  readonly fullSwipeThreshold: number;
  readonly onFullSwipeArmedChange: (armed: boolean) => void;
  readonly primaryAction: ThreadSwipeAction;
  readonly secondaryAction: ThreadSwipeSecondaryAction | null;
  readonly translation: SharedValue<number>;
}) {
  const { fullSwipeThreshold, onFullSwipeArmedChange, secondaryAction, translation } = props;
  const fullSwipeIsPrimary = props.fullSwipeAction === "primary" || secondaryAction === null;
  const actionsWidth = swipeActionsWidth(secondaryAction !== null);
  useAnimatedReaction(
    () => -translation.value >= fullSwipeThreshold,
    (armed, previous) => {
      if (armed !== previous) {
        runOnJS(onFullSwipeArmedChange)(armed);
      }
    },
    [fullSwipeThreshold, onFullSwipeArmedChange, translation],
  );

  return (
    <View
      style={{
        backgroundColor: props.backgroundColor,
        flexDirection: "row",
        height: "100%",
        width: actionsWidth,
      }}
    >
      <SwipeActionButton
        accessibilityLabel={props.primaryAction.accessibilityLabel}
        actionsWidth={actionsWidth}
        tone="primary"
        compact={props.compact}
        entryRange={
          secondaryAction === null
            ? [8, ACTION_ITEM_WIDTH * 0.72]
            : [ACTION_ITEM_WIDTH * 0.55, THREAD_SWIPE_ACTIONS_WIDTH * 0.85]
        }
        fullSwipeThreshold={props.fullSwipeThreshold}
        icon={props.primaryAction.icon}
        label={props.primaryAction.label}
        onPress={props.primaryAction.onPress}
        stretchesOnFullSwipe={fullSwipeIsPrimary}
        translation={props.translation}
      />
      {secondaryAction === null ? null : (
        <SwipeActionButton
          accessibilityLabel={secondaryAction.accessibilityLabel}
          actionsWidth={actionsWidth}
          tone={secondaryAction.tone}
          compact={props.compact}
          entryRange={[8, ACTION_ITEM_WIDTH * 0.72]}
          fullSwipeThreshold={props.fullSwipeThreshold}
          icon={secondaryAction.icon}
          label={secondaryAction.label}
          menu={secondaryAction.menu}
          onPress={secondaryAction.onPress}
          stretchesOnFullSwipe={!fullSwipeIsPrimary}
          translation={props.translation}
        />
      )}
    </View>
  );
}
