// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BuildExpiryReminder } from "./BuildExpiryReminder";

const device = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<string>>(),
  request: vi.fn(async () => ({ granted: true })),
  settings: vi.fn(async () => {}),
  active: (_state: string) => {},
  remove: vi.fn(),
  platform: { OS: "ios" },
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ refreshBuildExpiryWarning: device.refresh }),
}));
vi.mock("expo-notifications", () => ({ requestPermissionsAsync: device.request }));
vi.mock("react-native", () => ({
  AppState: {
    addEventListener: (_name: string, listener: (state: string) => void) => {
      device.active = listener;
      return { remove: device.remove };
    },
  },
  Linking: { openSettings: device.settings },
  Platform: device.platform,
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock("./components/SettingsActionRow", () => ({
  SettingsActionRow: (row: { label: string; onPress: () => void; disabled: boolean }) => (
    <button type="button" onClick={row.onPress} disabled={row.disabled}>
      {row.label}
    </button>
  ),
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  device.platform.OS = "ios";
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  device.refresh.mockReset();
});

async function show() {
  await act(async () => root.render(<BuildExpiryReminder />));
}

it("checks on open without prompting, then waits for a real pending reminder after a tap", async () => {
  device.refresh
    .mockResolvedValueOnce("needsPermission")
    .mockResolvedValueOnce("failed")
    .mockResolvedValue("scheduled");
  await show();
  expect(device.request).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Enable expiry reminder");
  await act(async () => {
    host.querySelector("button")!.click();
    host.querySelector("button")!.click();
  });
  expect(device.request).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Try again");
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("iOS has scheduled");
  expect(host.querySelector("button")).toBeNull();
  expect(device.request).toHaveBeenCalledTimes(1);
});

it("never re-prompts after denial and refreshes when the owner returns", async () => {
  device.refresh.mockResolvedValueOnce("denied").mockResolvedValue("scheduled");
  await show();
  expect(host.textContent).toContain("Open iOS Settings");
  expect(device.settings).not.toHaveBeenCalled();
  await act(async () => host.querySelector("button")!.click());
  expect(device.settings).toHaveBeenCalledTimes(1);
  await act(async () => device.active("active"));
  expect(host.textContent).toContain("iOS has scheduled");
  expect(device.request).not.toHaveBeenCalled();
});

it("stays hidden on installs without a development profile", async () => {
  device.refresh.mockResolvedValue("noProfile");
  await show();
  expect(host.childElementCount).toBe(0);
  expect(device.request).not.toHaveBeenCalled();
});

it("never touches notification settings on Android", async () => {
  device.platform.OS = "android";
  await show();
  expect(host.childElementCount).toBe(0);
  expect(device.refresh).not.toHaveBeenCalled();
});
