// @vitest-environment jsdom

import { act, Activity } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useSidebarRowSubscriptionLease } from "./Sidebar.logic";

afterEach(() => vi.unstubAllGlobals());

it("draws a new row once, and again only when it comes into view or leaves it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let report = (_near: boolean) => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        report = (isIntersecting) => callback([{ isIntersecting }]);
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const seen: boolean[] = [];
  function Row({ active = false }: { active?: boolean }) {
    const { leaseLiveStatus, rowRef } = useSidebarRowSubscriptionLease(active);
    seen.push(leaseLiveStatus);
    return <p ref={rowRef}>chat</p>;
  }
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(() => root.render(<Row />));
  expect(seen).toEqual([false]);
  await act(() => report(true));
  expect(seen).toEqual([false, true]);
  await act(() => report(false));
  expect(seen).toEqual([false, true, false]);
  // The open chat keeps its live status wherever the list is scrolled to.
  await act(() => root.render(<Row active />));
  expect(seen).toEqual([false, true, false, true]);
  await act(() => root.render(<Row />));
  expect(seen).toEqual([false, true, false, true, false]);
  await act(() => root.unmount());
  expect(disconnect).toHaveBeenCalledOnce();
});

it("does not render a row again when Settings hides the list and shows it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let renders = 0;
  function Row() {
    renders += 1;
    const { rowRef } = useSidebarRowSubscriptionLease(false);
    return <p ref={rowRef}>chat</p>;
  }
  const row = <Row />;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (mode: "visible" | "hidden") =>
    act(() => root.render(<Activity mode={mode}>{row}</Activity>));
  await show("visible");
  const before = renders;

  await show("hidden");
  await show("visible");
  expect(renders).toBe(before);
  await act(() => root.unmount());
});
