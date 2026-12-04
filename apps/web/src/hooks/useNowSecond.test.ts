import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const subscriptions: Array<{
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => number;
}> = [];

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: <T>(
      subscribe: (onChange: () => void) => () => void,
      getSnapshot: () => T,
    ) => {
      subscriptions.push({
        subscribe,
        getSnapshot: getSnapshot as () => number,
      });
      return getSnapshot();
    },
  };
});

import { __getNowSecondSubscriberCountForTests, useNowSecond } from "./useNowSecond";

beforeEach(() => {
  subscriptions.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useNowSecond", () => {
  it("shares a single 1s interval across many subscribers and stops when all unmount", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const unsubscribes: Array<() => void> = [];
    const notifications = vi.fn();
    for (let i = 0; i < 25; i += 1) {
      useNowSecond(true);
      const sub = subscriptions[i]!;
      unsubscribes.push(sub.subscribe(() => notifications()));
    }

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(__getNowSecondSubscriberCountForTests()).toBe(25);

    vi.advanceTimersByTime(1_000);
    expect(notifications).toHaveBeenCalledTimes(25);
    expect(subscriptions[0]!.getSnapshot()).toBe(Date.parse("2026-12-03T12:00:01.000Z"));

    for (const unsubscribe of unsubscribes) unsubscribe();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(__getNowSecondSubscriberCountForTests()).toBe(0);
  });

  it("does not start a timer when disabled", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    useNowSecond(false);
    const unsub = subscriptions[0]!.subscribe(() => undefined);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(__getNowSecondSubscriberCountForTests()).toBe(0);
    unsub();
  });
});
