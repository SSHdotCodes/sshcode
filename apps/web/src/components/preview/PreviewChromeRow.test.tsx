// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PreviewChromeRow } from "./PreviewChromeRow";

afterEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function focusAddress(onSubmit: (url: string) => boolean, inputDisabled = false) {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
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
        inputDisabled={inputDisabled}
        onBack={vi.fn()}
        onForward={vi.fn()}
        onRefresh={vi.fn()}
        onSubmit={onSubmit}
      />,
    ),
  );
  const field = container.querySelector<HTMLInputElement>("[data-preview-url-input]")!;
  await act(() => field.focus());
  return { root, field };
}

it("lets a viewer select and copy the address without submitting it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSubmit = vi.fn(() => true);
  const { root, field } = await focusAddress(onSubmit, true);
  expect(document.activeElement).toBe(field);
  expect(field.readOnly).toBe(true);
  expect(field.value.slice(field.selectionStart!, field.selectionEnd!)).toBe(
    "https://example.com/",
  );
  await act(() => {
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    field.form!.dispatchEvent(new Event("submit", { bubbles: true }));
  });
  expect(onSubmit).not.toHaveBeenCalled();
  await act(() => root.unmount());
});

it("opens the address once Enter no longer only picks a word in an input method", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSubmit = vi.fn(() => true);
  const { root, field } = await focusAddress(onSubmit);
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

it("keeps a rejected address focused for correction until the browser accepts it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onSubmit = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const { root, field } = await focusAddress(onSubmit);
  const enter = async (address: string) => {
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        address,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(() => {
      field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });
  };
  await enter("htps://river.example/data");
  expect(field.value).toBe("htps://river.example/data");
  expect(document.activeElement).toBe(field);
  await enter("https://river.example/data");
  expect(onSubmit).toHaveBeenLastCalledWith("https://river.example/data");
  expect(document.activeElement).not.toBe(field);
  await act(() => root.unmount());
});

it.each([true, false])(
  "switches an already focused address to a private display and copies the real site (viewer %s)",
  async (viewer) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const onSubmit = vi.fn(() => true);
    const { root, field } = await focusAddress(onSubmit, viewer);
    try {
      await act(async () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
      );
      expect(field.value + field.placeholder).not.toContain("example.com");
      expect(field.value + field.placeholder).toContain("Site ");
      const copy = new Event("copy", { bubbles: true, cancelable: true });
      const setData = vi.fn();
      Object.defineProperty(copy, "clipboardData", { value: { setData } });
      field.dispatchEvent(copy);
      expect(setData).toHaveBeenCalledWith("text/plain", "https://example.com/");
      await act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
      });
      if (viewer) expect(onSubmit).not.toHaveBeenCalled();
      else expect(onSubmit).toHaveBeenCalledWith("https://example.com/");
      await act(async () =>
        receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: false } }),
      );
      expect(field.value).toBe("https://example.com/");
    } finally {
      await act(async () => root.unmount());
    }
  },
);
