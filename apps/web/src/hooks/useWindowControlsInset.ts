import { type CSSProperties, useEffect, useState } from "react";

import { isElectron } from "../env";
import { isMacPlatform } from "../lib/utils";

const MACOS_TRAFFIC_LIGHTS_LEFT_INSET = "var(--desktop-window-controls-inset, 90px)";
const NO_INSET: CSSProperties = {};
const MACOS_INSET = {
  "--workspace-controls-left": MACOS_TRAFFIC_LIGHTS_LEFT_INSET,
} as CSSProperties;

/** Room at the top left for the macOS window buttons, which a fullscreen window does not have. */
export function useWindowControlsInset(): CSSProperties {
  const isMacosDesktop = isElectron && isMacPlatform(navigator.platform);
  const [isWindowFullscreen, setIsWindowFullscreen] = useState(() => {
    const getWindowFullscreenState = window.desktopBridge?.getWindowFullscreenState;
    return isMacosDesktop && typeof getWindowFullscreenState === "function"
      ? getWindowFullscreenState()
      : false;
  });

  useEffect(() => {
    if (!isMacosDesktop) return;
    const bridge = window.desktopBridge;
    if (!bridge) return;
    const { getWindowFullscreenState, onWindowFullscreenStateChange } = bridge;
    if (
      typeof getWindowFullscreenState !== "function" ||
      typeof onWindowFullscreenStateChange !== "function"
    ) {
      return;
    }

    const unsubscribe = onWindowFullscreenStateChange(setIsWindowFullscreen);
    setIsWindowFullscreen(getWindowFullscreenState());
    return unsubscribe;
  }, [isMacosDesktop]);

  return isMacosDesktop && !isWindowFullscreen ? MACOS_INSET : NO_INSET;
}
