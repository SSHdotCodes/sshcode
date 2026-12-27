import { act, Activity } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useOpenFileReread } from "./useOpenFileReread";

const attention = vi.hoisted(() => ({ focused: true, listeners: new Set<() => void>() }));
vi.mock("../../appAttention", () => ({
  appHasAttention: () => attention.focused,
  appWindowHasFocus: () => attention.focused,
  subscribeAppAttention: (listener: () => void) => {
    attention.listeners.add(listener);
    return () => attention.listeners.delete(listener);
  },
}));

type Input = Omit<Parameters<typeof useOpenFileReread>[0], "refresh">;

const refresh = vi.fn();
let renderer: ReactTestRenderer | null = null;

function Panel(props: Input) {
  useOpenFileReread({ ...props, refresh });
  return null;
}

const show = (input: Partial<Input> = {}) =>
  act(() => {
    const panel = <Panel enabled busy={false} byteLength={100} {...input} />;
    if (renderer) renderer.update(panel);
    else renderer = create(panel);
  });

const setFocused = (focused: boolean) => {
  attention.focused = focused;
  for (const listener of attention.listeners) listener();
};

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
  attention.focused = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads the open file again every few seconds, a long one less often", async () => {
  await show();
  vi.advanceTimersByTime(30_000);
  expect(refresh).toHaveBeenCalledTimes(6);

  refresh.mockReset();
  await show({ byteLength: 1_000_000 });
  vi.advanceTimersByTime(30_000);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("rests while another window is in front and reads as this one comes back", async () => {
  await show();
  setFocused(false);
  vi.advanceTimersByTime(60_000);
  expect(refresh).not.toHaveBeenCalled();

  setFocused(true);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("lets a slow read finish and keeps away from an unsaved edit", async () => {
  await show({ busy: true });
  vi.advanceTimersByTime(20_000);
  await show({ enabled: false });
  vi.advanceTimersByTime(20_000);
  setFocused(true);
  expect(refresh).not.toHaveBeenCalled();
});

it("stops with the panel", async () => {
  await show();
  await act(() => renderer?.unmount());
  renderer = null;
  vi.advanceTimersByTime(20_000);
  expect(refresh).not.toHaveBeenCalled();
  expect(attention.listeners.size).toBe(0);
});

it("checks an open file on each kept chat return, once and only in front", async () => {
  const panel = <Panel enabled busy={false} byteLength={100} />;
  const display = (mode: "visible" | "hidden") =>
    act(() => {
      const chat = <Activity mode={mode}>{panel}</Activity>;
      if (renderer) renderer.update(chat);
      else renderer = create(chat);
    });
  await display("visible");
  await display("hidden");
  vi.advanceTimersByTime(30_000);
  expect(refresh).not.toHaveBeenCalled();
  await display("visible");
  expect(refresh).toHaveBeenCalledTimes(1);
  await display("hidden");
  setFocused(false);
  await display("visible");
  expect(refresh).toHaveBeenCalledTimes(1);
  setFocused(true);
  expect(refresh).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(5_000);
  expect(refresh).toHaveBeenCalledTimes(3);
});
