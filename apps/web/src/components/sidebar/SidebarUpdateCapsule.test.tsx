// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../ServerUpdateAction", () => ({ useServerUpdate: () => vi.fn() }));

import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";

it("asks for one restart when Restart to update is double clicked", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onRestart = vi.fn(() => new Promise<void>(() => {}));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const click = (label: string) =>
    act(async () => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
      );
      button!.click();
    });
  try {
    await act(async () =>
      root.render(
        <SidebarUpdateCapsule
          run={{ localVersion: null, phase: "servers", restartAt: null, machines: [] }}
          local={null}
          icon={null}
          onRestart={onRestart}
        />,
      ),
    );
    await click("0 of 0 updated");
    await click("Restart to update");
    await click("Restart to update");
    expect(onRestart).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
