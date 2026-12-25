// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useAwaitedMenuPick } from "./useAwaitedMenuPick";

let root: Root;
let awaitPick: ReturnType<typeof useAwaitedMenuPick>;
const pick = vi.fn<() => boolean>();
const send = vi.fn<() => void>();

function Menu(props: { searchKey: string | null; isLoading: boolean }) {
  awaitPick = useAwaitedMenuPick({ ...props, pick });
  return null;
}
const show = (searchKey: string | null, isLoading: boolean) =>
  act(() => root.render(<Menu searchKey={searchKey} isLoading={isLoading} />));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pick.mockReset().mockReturnValue(true);
  send.mockReset();
  root = createRoot(document.createElement("div"));
  await show("@pack", true);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("takes the top match once it arrives", async () => {
  expect(awaitPick("@pack", send)).toBe(true);
  expect(pick).not.toHaveBeenCalled();
  await show("@pack", false);
  expect(pick).toHaveBeenCalledOnce();
  vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});

it("goes ahead when nothing matches, when no answer comes, and on a second press", async () => {
  pick.mockReturnValue(false);
  awaitPick("@pack", send);
  await show("@pack", false);
  expect(send).toHaveBeenCalledTimes(1);

  await show("@pack", true);
  awaitPick("@pack", send);
  vi.advanceTimersByTime(1_000);
  expect(send).toHaveBeenCalledTimes(2);

  expect(awaitPick("@pack", send)).toBe(true);
  expect(awaitPick("@pack", send)).toBe(false);
  vi.runAllTimers();
  expect(send).toHaveBeenCalledTimes(2);
});

it("lets go once the word changes or the composer goes away", async () => {
  awaitPick("@pack", send);
  await show("@packages", true);
  await show("@packages", false);
  awaitPick("@packages", send);
  await act(() => root.render(null));
  vi.runAllTimers();
  expect(pick).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("keeps waiting while an earlier search catches up to the word Enter was pressed for", async () => {
  await show("@p", true);
  expect(awaitPick("@pack", send)).toBe(true);
  // The earlier @p search finishes before React commits @pack.
  await show("@p", false);
  await show("@pa", true);
  await show("@pack", true);
  expect(pick).not.toHaveBeenCalled();
  await show("@pack", false);
  expect(pick).toHaveBeenCalledOnce();
  vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});

it("drops a caught-up wait if the user keeps typing past the awaited word", async () => {
  await show("@p", true);
  expect(awaitPick("@pack", send)).toBe(true);
  await show("@package", true);
  vi.runAllTimers();
  expect(pick).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
