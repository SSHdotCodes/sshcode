// @vitest-environment jsdom
import type { DeviceSummary } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { DeviceToolsPanel } from "./DeviceToolsPanel";
import type { DeviceControls } from "./useDeviceControls";

const device: DeviceSummary = {
  hostId: "mac",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS",
  booted: true,
  physical: false,
};

it("keeps a typed link the device refused and clears one it opened", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const run = vi.fn<DeviceControls["act"]>();
  const controls: DeviceControls = {
    detail: {
      hostId: "mac",
      deviceId: "phone",
      settings: {},
      foregroundApp: null,
      readAt: "2026-12-24T00:00:00Z",
    },
    pending: false,
    error: null,
    act: run,
    disabled: false,
    foregroundApp: null,
  };
  await act(() =>
    root.render(
      <DeviceToolsPanel
        controls={controls}
        hostDiagnostics={undefined}
        device={device}
        access={null}
        axOverlay={false}
        onAxOverlayChange={() => undefined}
        onClose={() => undefined}
      />,
    ),
  );
  const input = container.querySelector<HTMLInputElement>('[placeholder^="https://"]')!;
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "myapp://order/1234",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const open = () =>
    act(async () => {
      input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

  run.mockResolvedValueOnce(false);
  await open();
  expect(run).toHaveBeenLastCalledWith({ type: "openUrl", url: "myapp://order/1234" });
  expect(input.value).toBe("myapp://order/1234");

  run.mockResolvedValueOnce(true);
  await open();
  expect(input.value).toBe("");
  await act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
