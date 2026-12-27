import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { prepareOnHover } from "./prepareOnHover";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("prepares once the pointer rests, and not when it only passes over", () => {
  const passed = vi.fn();
  const rested = vi.fn();
  // Leaving is not always reported: entering the next control must cancel the first one too.
  prepareOnHover(passed).onPointerEnter();
  vi.advanceTimersByTime(20);
  const control = prepareOnHover(rested);
  control.onPointerEnter();
  vi.advanceTimersByTime(20);
  control.onPointerLeave();
  vi.advanceTimersByTime(500);
  expect(rested).not.toHaveBeenCalled();
  control.onPointerEnter();
  vi.advanceTimersByTime(100);
  expect(rested).toHaveBeenCalledTimes(1);
  expect(passed).not.toHaveBeenCalled();
});

it("prepares at once when the keyboard reaches the control", () => {
  const prepare = vi.fn();
  prepareOnHover(prepare).onFocus();
  expect(prepare).toHaveBeenCalledTimes(1);
});

it("a finger resting on a control during a scroll never starts its workers", () => {
  const prepare = vi.fn();
  const control = prepareOnHover(prepare);
  control.onPointerEnter({ pointerType: "touch" });
  vi.advanceTimersByTime(120);
  control.onPointerLeave();
  expect(prepare).not.toHaveBeenCalled();
});

it("keyboard focus during a pending hover only prepares the panel once", () => {
  const prepare = vi.fn();
  const control = prepareOnHover(prepare);
  control.onPointerEnter();
  control.onFocus();
  vi.advanceTimersByTime(120);
  expect(prepare).toHaveBeenCalledTimes(1);
});
