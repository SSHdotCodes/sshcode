import { useAtomValue } from "@effect/atom-react";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  launchSplashHomeRowsPending,
  markPostLaunchIdleReady,
  markPostSplashReady,
  settleLaunchSplashHomeRows,
  splashCanHide,
  useLaunchHomeRoutePainted,
  useLaunchNonHomeRoutePainted,
  useLaunchSplashHomeBootSnapshotRowsRendered,
  useLaunchSplashHomeRowsPending,
} from "../features/home/home-launch-splash";
import { perfProbe } from "../lib/perf-probe-hooks";
import { shellCachesReadAtom } from "../state/shell";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "./native-glass";

const SPLASH_WAIT_TIMEOUT_MS = 1_500;

export function NavigationStartup(props: {
  readonly appearanceReady: boolean;
  readonly navigationReady?: boolean;
  readonly children: ReactNode;
}) {
  const [started, setStarted] = useState(!NATIVE_LIQUID_GLASS_SUPPORTED);
  const [waitEnded, setWaitEnded] = useState(false);
  const splashHiddenRef = useRef(false);
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const homeRowsPending = useLaunchSplashHomeRowsPending();
  const bootSnapshotRowsRendered = useLaunchSplashHomeBootSnapshotRowsRendered();
  const nonHomeRoutePainted = useLaunchNonHomeRoutePainted();
  const homeRoutePainted = useLaunchHomeRoutePainted();

  useEffect(() => {
    const timer = setTimeout(() => setWaitEnded(true), SPLASH_WAIT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!props.appearanceReady) return;
    if (!started) {
      // The appearance provider applies the saved window style in a layout effect.
      // Mount UIKit's bars after that commit so they start with the settled traits.
      setStarted(true);
      return;
    }
    if (splashHiddenRef.current) return;
    const readyToHide = splashCanHide({
      preferencesReady: props.appearanceReady,
      ...(props.navigationReady !== undefined ? { navigationReady: props.navigationReady } : {}),
      routePainted: homeRoutePainted || nonHomeRoutePainted,
      shellCachesRead,
      homeRowsPending: homeRowsPending || launchSplashHomeRowsPending(),
      waitEnded,
      bootSnapshotReady: bootSnapshotRowsRendered || nonHomeRoutePainted,
    });
    if (!readyToHide) return;

    splashHiddenRef.current = true;
    settleLaunchSplashHomeRows();
    void SplashScreen.hide();
    perfProbe?.mark("splash-hidden");
    markPostSplashReady();
    // Release background coordinators after the first visible frame settles.
    const idleTimer = setTimeout(() => {
      markPostLaunchIdleReady();
    }, 120);
    return () => clearTimeout(idleTimer);
  }, [
    bootSnapshotRowsRendered,
    homeRoutePainted,
    homeRowsPending,
    nonHomeRoutePainted,
    props.appearanceReady,
    props.navigationReady,
    shellCachesRead,
    started,
    waitEnded,
  ]);

  return started ? props.children : null;
}
