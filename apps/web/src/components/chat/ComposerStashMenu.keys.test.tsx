// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ComposerStashMenu } from "./ComposerStashMenu";

it("leaves the keys that confirm a half-typed Japanese word to the message", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const onRestore = vi.fn();
  const onClose = vi.fn();
  const entry = {
    id: "stash-1",
    createdAt: "2026-10-01T00:00:00.000Z",
    prompt: "kept words",
    attachments: [],
    droppedImageNames: [],
  };
  await act(() =>
    root.render(
      <ComposerStashMenu
        entries={[entry]}
        stashShortcutLabel={null}
        onRestore={onRestore}
        onDelete={vi.fn()}
        onClose={onClose}
      />,
    ),
  );
  const press = (key: string, isComposing: boolean) =>
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing })));

  await press("Enter", true);
  await press("Escape", true);
  expect(onRestore).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await press("Enter", false);
  expect(onRestore).toHaveBeenCalledExactlyOnceWith(entry);
  await press("Escape", false);
  expect(onClose).toHaveBeenCalledOnce();
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});
