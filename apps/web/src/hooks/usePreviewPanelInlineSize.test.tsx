// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

vi.mock("../lib/observeResize", () => ({ observeResize: () => () => {} }));

import { usePreviewPanelInlineSize } from "./usePreviewPanelInlineSize";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("opens a second chat at the measured panel width, without drawing it at another one first", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1_512);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1_256);
  localStorage.setItem("t3code:preview-panel-width", "1400");
  const widths: Record<string, number[]> = { first: [], second: [] };
  function Chat({ name }: { name: string }) {
    const [row, setRow] = useState<HTMLElement | null>(null);
    widths[name]!.push(usePreviewPanelInlineSize(undefined, { container: row }).width);
    return <div ref={setRow} />;
  }
  const root = createRoot(document.createElement("div"));
  await act(() => root.render(<Chat key="first" name="first" />));
  expect(widths.first!.at(-1)).toBe(896);
  await act(() => root.render(<Chat key="second" name="second" />));
  // Drawn once, and once more for the row that attached.
  expect(widths.second).toEqual([896, 896]);
  await act(() => root.unmount());
});
