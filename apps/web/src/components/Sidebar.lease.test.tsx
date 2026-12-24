// @vitest-environment jsdom

import { act, Activity } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useSidebarRowSubscriptionLease } from "./Sidebar.logic";

afterEach(() => vi.unstubAllGlobals());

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
