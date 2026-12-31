// @vitest-environment jsdom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vite-plus/test";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { DevicePanel } from "./DevicePanel";

const h = vi.hoisted(() => ({
  state: {
    hosts: [
      { id: "desk", label: "Zuqdesk", platforms: [] },
      { id: "other", label: "Zuqother", platforms: [] },
    ],
    hostStatus: "ready",
    hostStatusDetail: "/zuqdetail",
    hostStatuses: { desk: { status: "ready" }, other: { status: "failed", detail: "/zuqfailed" } },
    devices: [
      { id: "test", hostId: "desk", platform: "ios", version: "1", name: "Zuqphone", booted: true },
    ],
    sessions: [],
    onboardingCompleted: true,
  },
  open: vi.fn(),
  show: vi.fn(),
}));
vi.mock("~/state/device", () => ({
  deviceEnvironment: { list: "list", open: "open", close: "close" },
  useDeviceState: () => ({ state: h.state, loaded: true }),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (method: string) => (method === "open" ? h.open : vi.fn()),
}));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: { getState: () => ({ openDevice: h.show }) },
}));
vi.mock("./DeviceWorkspace", () => ({ DeviceWorkspace: () => null }));
vi.mock("./DeviceSetup", () => ({ DeviceSetup: () => null }));
vi.mock("../preview/PreviewPanelShell", () => ({
  PreviewPanelShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

it("conceals the device, host and failed host details while opening the actual device", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  const threadRef = { environmentId: EnvironmentId.make("one"), threadId: ThreadId.make("qa") };
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <DevicePanel
          mode="inline"
          threadRef={threadRef}
          surface={{ kind: "device", id: "device" }}
          visible
          onDismissSetup={vi.fn()}
        />,
      ),
    );
    expect(node.textContent).toContain("Zuqdesk");
    expect(node.textContent).toContain("Zuqphone");
    expect(node.textContent).toContain("zuqfailed");
    await act(async () =>
      receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
    );
    expect(node.textContent).not.toMatch(/zuq/i);
    expect(node.querySelector('[aria-label*="zuq" i]')).toBeNull();
    const target = { hostId: "desk", deviceId: "test", platform: "ios" };
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    h.open.mockReturnValueOnce(ready.then(() => ({ _tag: "Success", value: target })));
    await act(async () => node.querySelector<HTMLButtonElement>('[aria-label^="Open "]')!.click());
    expect(node.textContent).not.toMatch(/zuq/i);
    expect(h.open.mock.lastCall?.[0].input).toMatchObject(target);
    await act(async () => finish());
    expect(h.show).toHaveBeenCalledWith(threadRef, { ...target, name: "Zuqphone" });
  } finally {
    await act(async () => root.unmount());
    node.remove();
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    vi.unstubAllGlobals();
  }
});
