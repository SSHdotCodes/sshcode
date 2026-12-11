import { requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { useNativeLayoutMetrics } from "./native-layout-metrics";

const nativeControls = requireOptionalNativeModule<{
  readonly supportsWorkspaceColumns?: boolean;
  readonly ViewPrototypes?: { readonly T3NativeControls_LayoutMetrics?: unknown };
}>("T3NativeControls");
// iPhones, the iPhone Duo included, keep the phone navigator and show the chat list
// sidebar beside it when the window is wide enough. A fold resizes that one tree rather
// than swapping navigator hosts, which would remount every open screen.
export const NATIVE_WORKSPACE_COLUMNS_SUPPORTED =
  Platform.OS === "ios" && Platform.isPad && nativeControls?.supportsWorkspaceColumns === true;

// Binaries without the native no-hinge fallback never report metrics on ordinary
// iPhones running iOS 27.1 or later. Use the compact navigator rather than staying blank.
const NATIVE_METRICS_TIMEOUT_MS = 1000;

export function useNativeWorkspaceColumnsReady() {
  const metrics = useNativeLayoutMetrics();
  const [timedOut, setTimedOut] = useState(false);
  // Wait for the window's size class before attaching any screens, so an unfolded
  // iPhone Duo opens in two columns instead of flashing the one-column layout first.
  // Older clients without the observer can immediately use the compact navigator.
  const waiting =
    !(Platform.OS === "ios" && Platform.isPad) &&
    !!nativeControls?.ViewPrototypes?.T3NativeControls_LayoutMetrics &&
    metrics === null;

  useEffect(() => {
    if (!waiting) return;
    const timeout = setTimeout(() => setTimedOut(true), NATIVE_METRICS_TIMEOUT_MS);
    return () => clearTimeout(timeout);
  }, [waiting]);

  return !waiting || timedOut;
}

export function useNativeWorkspaceColumnsSupported() {
  return NATIVE_WORKSPACE_COLUMNS_SUPPORTED;
}
