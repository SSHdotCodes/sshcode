// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { receiveWindowMessage } from "../../chatWindow/windowMessages";
import { EntryNameDialog } from "./EntryNameDialog";

it("creates in the selected folder even when its name starts with a space", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const create = vi.fn(async () => null);
  try {
    await act(async () =>
      root.render(
        <EntryNameDialog
          request={{ kind: "create", entryKind: "file", folder: " docs/" }}
          onSubmit={create}
          onClose={() => {}}
        />,
      ),
    );
    const field = document.querySelector<HTMLInputElement>(
      'input[aria-label="Path in the project"]',
    )!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(field, field.value + "plan.txt ");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.form!.requestSubmit());
    expect(create).toHaveBeenCalledWith({
      kind: "create",
      entryKind: "file",
      path: " docs/plan.txt ",
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("hides the original path while renaming and still moves the original file", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations ??= () => [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const submit = vi.fn(async () => null);
  const path = "garden/primrose.txt";
  try {
    await act(async () =>
      root.render(
        <EntryNameDialog
          request={{ kind: "move", entryKind: "file", path }}
          onSubmit={submit}
          onClose={() => {}}
        />,
      ),
    );
    const field = document.querySelector<HTMLInputElement>(
      'input[aria-label="Path in the project"]',
    )!;
    expect(field.value).toBe(path);
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(field.value).not.toMatch(/garden|primrose/);
    expect(document.body.textContent).not.toMatch(/garden|primrose/);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "next.txt",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field.form!.requestSubmit());
    expect(submit).toHaveBeenCalledWith({ kind: "move", path, to: "next.txt" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
