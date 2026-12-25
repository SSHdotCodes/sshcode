// @vitest-environment jsdom
import { DeviceHostId, EnvironmentId, type DeviceServiceState } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { list, Shell } = vi.hoisted(() => ({
  list: vi.fn<() => Promise<{ _tag: "Success" | "Failure" }>>(),
  Shell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("~/state/device", () => ({ deviceEnvironment: { list: "list", configure: "configure" } }));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "list" ? list : vi.fn()),
}));
vi.mock("~/state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/components/ui/wizard", () => ({
  WizardHeader: Shell,
  WizardPanel: Shell,
  WizardFooter: Shell,
  WizardSteps: () => null,
}));
vi.mock("~/components/ui/dialog", () => ({ DialogClose: Shell }));
vi.mock("./DeviceHostUpdates", () => ({ DeviceHostUpdates: () => null }));

import { DeviceSetup } from "./DeviceSetup";

const hostId = DeviceHostId.make("local");
const state: DeviceServiceState = {
  hosts: [
    {
      id: hostId,
      label: "This computer",
      kind: "local",
      platforms: [{ platform: "ios", available: false, reason: "Install Xcode." }],
      hubInstalled: true,
      agentDeviceInstalled: false,
    },
  ],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: false,
  agentAccessEnabled: false,
  hubBasePath: "/hub",
  revision: 1,
};

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

it("says when Check again could not ask the computer, until a check gets through", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const check = () =>
    act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Check again")!
        .click(),
    );
  try {
    await act(async () =>
      root.render(<DeviceSetup environmentId={EnvironmentId.make("mac")} state={state} />),
    );
    expect(container.querySelector("[role=alert]")).toBeNull();

    list.mockResolvedValue({ _tag: "Failure" });
    await check();
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Could not check");

    list.mockResolvedValue({ _tag: "Success" });
    await check();
    expect(container.querySelector("[role=alert]")).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});
