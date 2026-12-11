import { NavigationContext } from "@react-navigation/native";
import { use, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { requireOptionalNativeModule } from "expo";
import { AccessibilityInfo, AppState } from "react-native";
import { type SharedValue, useFrameCallback, useSharedValue } from "react-native-reanimated";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

// ---- When auras may move ----------------------------------------------------------------

interface MotionState {
  readonly foreground: boolean;
  readonly reduceMotion: boolean;
  /** Low Power Mode (Battery Saver on Android): looping decoration rests. */
  readonly lowPower: boolean;
  /** A look sheet is open over the list: list rows hold still while its previews move. */
  readonly listHeld: boolean;
}

let state: MotionState = {
  foreground: AppState.currentState === "active",
  reduceMotion: false,
  lowPower: false,
  listHeld: false,
};
let holds = 0;
const listeners = new Set<() => void>();
let installed = false;

function setState(next: Partial<MotionState>) {
  const merged = { ...state, ...next };
  if (
    merged.foreground === state.foreground &&
    merged.reduceMotion === state.reduceMotion &&
    merged.lowPower === state.lowPower &&
    merged.listHeld === state.listHeld
  ) {
    return;
  }
  state = merged;
  for (const listener of listeners) listener();
}

/** Low Power Mode, or false on a build without the native read. */
function lowPowerMode(): boolean {
  return (
    requireOptionalNativeModule<{ isLowPowerModeEnabled?: () => boolean }>(
      "T3NativeControls",
    )?.isLowPowerModeEnabled?.() === true
  );
}

/**
 * One app-state and one Reduce Motion listener for every aura, installed on first use. Low Power
 * Mode is switched outside the app (Control Center, Settings), so it is read again on return.
 */
function install() {
  if (installed) return;
  installed = true;
  setState({ lowPower: lowPowerMode() });
  AppState.addEventListener("change", (appState) =>
    setState(
      appState === "active"
        ? { foreground: true, lowPower: lowPowerMode() }
        : { foreground: false },
    ),
  );
  AccessibilityInfo.addEventListener("reduceMotionChanged", (reduceMotion) =>
    setState({ reduceMotion }),
  );
  void AccessibilityInfo.isReduceMotionEnabled().then((reduceMotion) => setState({ reduceMotion }));
}

function subscribe(listener: () => void) {
  install();
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const snapshot = () => state;

export function useAuraMotionState(): MotionState {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Holds list auras still while it is mounted (the look sheet's previews take over). */
export function useHoldListAuras() {
  useEffect(() => {
    holds += 1;
    setState({ listHeld: true });
    return () => {
      holds -= 1;
      setState({ listHeld: holds > 0 });
    };
  }, []);
}

/** Whether the screen showing this aura is in front. True outside a navigator. */
export function useScreenInFront(): boolean {
  const navigation = use(NavigationContext);
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const [focused, setFocused] = useState(() => navigation?.isFocused() ?? true);
  useEffect(() => {
    if (!navigation) return;
    setFocused(navigation.isFocused());
    const offFocus = navigation.addListener("focus", () => setFocused(true));
    const offBlur = navigation.addListener("blur", () => setFocused(false));
    return () => {
      offFocus();
      offBlur();
    };
  }, [navigation]);
  return focused && tabActive;
}

export interface AuraClock {
  /** Cycle seconds since the aura appeared; holds while it may not move. */
  readonly clock: SharedValue<number>;
  /** Reduce Motion: draw a still picture, no flashes or sparks. */
  readonly still: boolean;
}

/**
 * The aura's clock. It runs only while the aura is near the screen (`active`), its screen is
 * in front, the app is in the foreground and Reduce Motion is off; otherwise every layer holds
 * where it is. `rate` is 1 / the CSS --aura-cycle.
 */
export function useAuraClock(options: {
  readonly active: boolean;
  readonly rate: number;
  readonly list: boolean;
}): AuraClock {
  const motion = useAuraMotionState();
  const inFront = useScreenInFront();
  const clock = useSharedValue(0);
  const rate = useSharedValue(options.rate);
  const still = motion.reduceMotion;
  const running =
    options.active &&
    inFront &&
    motion.foreground &&
    !still &&
    !motion.lowPower &&
    !(options.list && motion.listHeld);
  const tick = useCallback(
    (frame: { readonly timeSincePreviousFrame: number | null }) => {
      "worklet";
      // A long gap (the UI thread was busy) moves the aura on by one frame, not a jump.
      const delta = Math.min(frame.timeSincePreviousFrame ?? 0, 50);
      clock.value += (delta / 1000) * rate.value;
    },
    [clock, rate],
  );
  const callback = useFrameCallback(tick, false);
  useEffect(() => {
    rate.value = options.rate;
  }, [options.rate, rate]);
  // Unmounting unregisters the callback itself (useFrameCallback's own cleanup).
  useEffect(() => {
    callback.setActive(running);
  }, [callback, running]);
  return { clock, still };
}
