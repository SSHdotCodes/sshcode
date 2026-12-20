import { describe, expect, it, vi } from "vite-plus/test";

import {
  createLaunchSplashHomeRows,
  createPostSplashGate,
  splashCanHide,
} from "./home-launch-splash";

describe("home-launch-splash", () => {
  it("holds the splash while Home rows are pending and settles permanently", () => {
    const rows = createLaunchSplashHomeRows();
    const notifications = vi.fn();
    const unsubscribe = rows.subscribe(notifications);

    expect(rows.pending()).toBe(false);
    const release = rows.hold();
    expect(rows.pending()).toBe(true);
    expect(notifications).toHaveBeenCalledTimes(1);

    rows.settle();
    expect(rows.pending()).toBe(false);
    expect(notifications).toHaveBeenCalledTimes(2);

    // Subsequent holds after launch settle never re-arm the splash gate.
    const lateRelease = rows.hold();
    expect(rows.pending()).toBe(false);
    release();
    lateRelease();
    unsubscribe();
  });

  it("fires post-splash gate on markReady or after fallback timeout", () => {
    vi.useFakeTimers();
    try {
      const onReady = vi.fn();
      const gate = createPostSplashGate({ fallbackDelayMs: 500, onReady });
      const listener = vi.fn();
      const cancel = gate.onReady(listener);

      expect(gate.isReady()).toBe(false);
      vi.advanceTimersByTime(499);
      expect(listener).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(gate.isReady()).toBe(true);
      expect(onReady).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(1);
      cancel();
      gate.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("decides splashCanHide across boot-snapshot, cached shells, pending rows, and timeout", () => {
    expect(
      splashCanHide({
        preferencesReady: false,
        shellCachesRead: true,
        homeRowsPending: false,
        waitEnded: true,
      }),
    ).toBe(false);
    expect(
      splashCanHide({
        preferencesReady: true,
        shellCachesRead: false,
        homeRowsPending: true,
        waitEnded: false,
        bootSnapshotReady: true,
      }),
    ).toBe(false);
    expect(
      splashCanHide({
        preferencesReady: true,
        navigationReady: false,
        shellCachesRead: true,
        homeRowsPending: false,
        waitEnded: false,
        bootSnapshotReady: true,
      }),
    ).toBe(false);
    expect(
      splashCanHide({
        preferencesReady: true,
        navigationReady: true,
        shellCachesRead: false,
        homeRowsPending: false,
        waitEnded: false,
        bootSnapshotReady: true,
      }),
    ).toBe(true);
    // Navigation is ready before the landed screen renders; Home cannot hold for rows yet.
    expect(
      splashCanHide({
        preferencesReady: true,
        navigationReady: true,
        routePainted: false,
        shellCachesRead: true,
        homeRowsPending: false,
        waitEnded: false,
      }),
    ).toBe(false);
    expect(
      splashCanHide({
        preferencesReady: true,
        shellCachesRead: false,
        homeRowsPending: true,
        waitEnded: true,
      }),
    ).toBe(true);
  });
});
