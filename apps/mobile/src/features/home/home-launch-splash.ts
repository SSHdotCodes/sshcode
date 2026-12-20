import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../state/atom-registry";

// Safety net so deferred services still start even in environments where the native splash
// coordinator is not mounted or fails to hide.
const POST_SPLASH_FALLBACK_MS = 2_000;
// Secondary safety net for purely background post-live services if App never mounts its trigger.
const POST_LAUNCH_IDLE_FALLBACK_MS = 3_500;

/**
 * Whether the launch splash still waits for Home's list. A list holds the splash while it
 * has cached rows to lay out, so the first frame after the splash shows them.
 */
export function createLaunchSplashHomeRows() {
  let holds = 0;
  let settled = false;
  const listeners = new Set<() => void>();
  const pending = () => !settled && holds > 0;
  const change = (apply: () => void) => {
    const before = pending();
    apply();
    if (pending() !== before) for (const listener of listeners) listener();
  };
  return {
    pending,
    hold: () => {
      let held = true;
      change(() => {
        holds += 1;
      });
      return () => {
        if (!held) return;
        held = false;
        change(() => {
          holds -= 1;
        });
      };
    },
    settle: () =>
      change(() => {
        settled = true;
      }),
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
  };
}

/**
 * One-way post-splash readiness gate. Flips true as soon as the splash hides, with a short
 * safety fallback timer armed on first subscriber so deferred work always runs eventually.
 */
export function createPostSplashGate(options?: {
  readonly fallbackDelayMs?: number;
  readonly onReady?: () => void;
}) {
  const fallbackDelayMs = options?.fallbackDelayMs ?? POST_SPLASH_FALLBACK_MS;
  let ready = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const markReady = () => {
    if (ready) return;
    ready = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    options?.onReady?.();
    const pendingListeners = [...listeners];
    for (const listener of pendingListeners) listener();
  };

  const armFallback = () => {
    if (ready || fallbackTimer !== null) return;
    fallbackTimer = setTimeout(markReady, fallbackDelayMs);
  };

  const clearFallbackIfIdle = () => {
    if (listeners.size === 0 && fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const subscribe = (listener: () => void) => {
    if (!ready) armFallback();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      clearFallbackIfIdle();
    };
  };

  const onReady = (listener: () => void) => {
    if (ready) {
      listener();
      return () => {};
    }
    armFallback();
    const runOnce = () => {
      listeners.delete(runOnce);
      listener();
    };
    listeners.add(runOnce);
    return () => {
      listeners.delete(runOnce);
      clearFallbackIfIdle();
    };
  };

  return {
    isReady: () => ready,
    markReady,
    subscribe,
    onReady,
    dispose: () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      listeners.clear();
    },
  };
}

const homeRows = createLaunchSplashHomeRows();

export const holdLaunchSplashForHomeRows = homeRows.hold;
export const settleLaunchSplashHomeRows = homeRows.settle;
export const launchSplashHomeRowsPending = homeRows.pending;

export function useLaunchSplashHomeRowsPending(): boolean {
  return useSyncExternalStore(homeRows.subscribe, homeRows.pending);
}

/** A one-way launch fact the splash coordinator subscribes to. */
function createLaunchFlag() {
  let set = false;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    mark: () => {
      if (set) return;
      set = true;
      for (const listener of listeners) listener();
    },
    use: () => useSyncExternalStore(subscribe, () => set),
  };
}

const nonHomeRoutePainted = createLaunchFlag();

/** Marks that launch navigated directly to a non-Home route. */
export const markLaunchNonHomeRoutePainted = nonHomeRoutePainted.mark;
export const useLaunchNonHomeRoutePainted = nonHomeRoutePainted.use;

const homeRoutePainted = createLaunchFlag();

/**
 * Marks that the Home route committed its first frame. Navigation reports ready before the
 * route's screen renders, so until then Home has not had a chance to hold the splash for rows.
 */
export const markLaunchHomeRoutePainted = homeRoutePainted.mark;
export const useLaunchHomeRoutePainted = homeRoutePainted.use;

const homeBootSnapshotRowsRendered = createLaunchFlag();

/**
 * Marks that HomeScreen actually committed rows hydrated from `bootSnapshot.homeFirstScreen`,
 * so the splash coordinator knows Frame-1 Home rows exist (not merely an unread snapshot).
 */
export const markLaunchSplashHomeBootSnapshotRowsRendered = homeBootSnapshotRowsRendered.mark;
export const useLaunchSplashHomeBootSnapshotRowsRendered = homeBootSnapshotRowsRendered.use;

/** Flips true once the native launch splash has hidden (or after the short safety fallback). */
export const postSplashReadyAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:post-splash-ready"),
);

const postSplashGate = createPostSplashGate({
  onReady: () => appAtomRegistry.set(postSplashReadyAtom, true),
});

export const markPostSplashReady = postSplashGate.markReady;
export const onPostSplashReady = postSplashGate.onReady;

export function usePostSplashReady(): boolean {
  return useSyncExternalStore(postSplashGate.subscribe, postSplashGate.isReady);
}

/**
 * Flips true once launch has reached live idle (or after a short fallback), keeping non-UI
 * background coordinators off the WebSocket handshake and initial sync path.
 */
export const postLaunchIdleReadyAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:post-launch-idle-ready"),
);

const postLaunchIdleGate = createPostSplashGate({
  fallbackDelayMs: POST_LAUNCH_IDLE_FALLBACK_MS,
  onReady: () => appAtomRegistry.set(postLaunchIdleReadyAtom, true),
});

export const isPostLaunchIdleReady = postLaunchIdleGate.isReady;
export const markPostLaunchIdleReady = postLaunchIdleGate.markReady;
export const onPostLaunchIdleReady = postLaunchIdleGate.onReady;
export const subscribePostLaunchIdleReady = postLaunchIdleGate.subscribe;

export function usePostLaunchIdleReady(): boolean {
  return useSyncExternalStore(postLaunchIdleGate.subscribe, postLaunchIdleGate.isReady);
}

/**
 * Whether the native splash can hide: after preferences settle and the landed route has
 * committed, and either rendered boot-snapshot rows / a landed non-Home route or cached
 * shells are ready with no Home rows still awaiting layout.
 */
export function splashCanHide(input: {
  readonly preferencesReady: boolean;
  readonly navigationReady?: boolean;
  readonly routePainted?: boolean;
  readonly shellCachesRead: boolean;
  readonly homeRowsPending: boolean;
  readonly waitEnded: boolean;
  readonly bootSnapshotReady?: boolean;
}): boolean {
  if (!input.preferencesReady) return false;
  if (input.waitEnded) return true;
  if (input.navigationReady === false || input.routePainted === false) return false;
  return (input.shellCachesRead || input.bootSnapshotReady === true) && !input.homeRowsPending;
}
