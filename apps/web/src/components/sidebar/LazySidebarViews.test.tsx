// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { SettingsSidebarNav } from "./LazySidebarViews";

vi.mock("../settings/SettingsSidebarNav", () => ({
  SettingsSidebarNav: () => <input type="search" />,
}));

it("lets the user search as soon as the settings sidebar arrives", async () => {
  // act skips the time React otherwise holds a Suspense fallback on screen.
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<SettingsSidebarNav pathname="/settings/general" />));
    expect(container.querySelector("input")).toBeNull();
    await vi.dynamicImportSettled();
    // Let React draw it: far shorter than the 300 ms it holds a Suspense fallback.
    for (let turn = 0; turn < 20 && !container.querySelector("input"); turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    const input = container.querySelector("input");
    expect(input).not.toBeNull();
    input?.focus();
    expect(document.activeElement).toBe(input);
  } finally {
    flushSync(() => root.unmount());
    container.remove();
  }
});
