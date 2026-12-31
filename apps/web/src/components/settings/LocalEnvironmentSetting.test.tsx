// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { LocalEnvironmentSetting } from "./LocalEnvironmentSetting";

vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ control }: { control: ReactNode }) => <div>{control}</div>,
}));

it("closes the question and frees the switch when the restart is called off", async () => {
  let keepWorking = () => {};
  const setLocalEnvironmentEnabled = vi.fn(
    () => new Promise<void>((resolve) => (keepWorking = resolve)),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => true,
    setLocalEnvironmentEnabled,
  });
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  const button = (name: string) =>
    [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find((candidate) =>
      candidate.textContent.includes(name),
    );
  const toggle = () => document.querySelector<HTMLElement>("[role=switch]")!;
  try {
    await act(async () => root.render(<LocalEnvironmentSetting />));
    for (const _ of [1, 2]) {
      await act(async () => toggle().click());
      await act(async () => button("Restart and turn off")!.click());
      expect(button("Restarting…")).toBeDefined();
      await act(async () => keepWorking());
      await vi.waitFor(() => expect(button("Restart")).toBeUndefined());
      expect(toggle().getAttribute("aria-checked")).toBe("true");
      expect(toggle().hasAttribute("data-disabled")).toBe(false);
    }
    expect(setLocalEnvironmentEnabled).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  }
});
