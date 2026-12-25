// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PreviewChromeRow } from "./PreviewChromeRow";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("opens the address once Enter no longer only picks a word in an input method", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSubmit = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(() =>
    root.render(
      <PreviewChromeRow
        url="https://example.com/"
        loading={false}
        canGoBack={false}
        canGoForward={false}
        refreshDisabled={false}
        onBack={vi.fn()}
        onForward={vi.fn()}
        onRefresh={vi.fn()}
        onSubmit={onSubmit}
      />,
    ),
  );
  const field = container.querySelector<HTMLInputElement>("[data-preview-url-input]")!;
  await act(() => field.focus());
  const press = (init: KeyboardEventInit) =>
    act(() => field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })));

  await press({ key: "Enter", isComposing: true });
  await press({ key: "Escape", isComposing: true });
  expect(onSubmit).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(field);

  await press({ key: "Enter" });
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith("https://example.com/");
  await act(() => root.unmount());
});
