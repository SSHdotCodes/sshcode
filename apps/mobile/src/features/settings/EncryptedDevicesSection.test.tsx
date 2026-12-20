// @vitest-environment jsdom
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type E2eDeviceRecord,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  devices: [] as E2eDeviceRecord[] | null,
  queryError: null as string | null,
  queryFailure: null as unknown,
  isPending: false,
  canRead: true,
  canRemove: true,
  refresh: vi.fn(),
  remove: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (value: unknown) => value,
}));

vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => state.canRead,
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    e2eDevices: ({ environmentId }: { environmentId: string }) => environmentId,
    removeE2eDevice: {
      permissionAtom: () => state.canRemove,
    },
  },
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: unknown) =>
    atom === null
      ? { data: null, error: null, failure: null, isPending: false, refresh: state.refresh }
      : {
          data: state.devices === null ? null : { devices: state.devices },
          error: state.queryError,
          failure: state.queryFailure,
          isPending: state.isPending,
          refresh: state.refresh,
        },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => state.remove,
}));

vi.mock("react-native", () => ({
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  Platform: { OS: "ios" },
  Pressable: ({
    onPress,
    children,
    disabled,
    accessibilityLabel,
  }: {
    onPress: () => void;
    children: ReactNode;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} onClick={onPress} disabled={disabled}>
      {children}
    </button>
  ),
  View: "div",
}));

vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title?: string; children: ReactNode }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {children}
    </section>
  ),
}));

import { EncryptedDevicesSection } from "./EncryptedDevicesSection";
import { formatSettingsStatusDate } from "./lib/settingsStatusDate";

let root: Root;
let host: HTMLDivElement;

const render = (connected = true) =>
  act(() =>
    root.render(
      <EncryptedDevicesSection environmentId={EnvironmentId.make("mac")} connected={connected} />,
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.devices = [];
  state.queryError = null;
  state.queryFailure = null;
  state.isPending = false;
  state.canRead = true;
  state.canRemove = true;
  state.refresh.mockReset();
  state.remove.mockReset();
  state.alert.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("EncryptedDevicesSection (mobile)", () => {
  it("renders nothing when no encrypted devices are enrolled", () => {
    render();
    expect(host.innerHTML).toBe("");
  });

  it("shows an error line in the section when loading encrypted devices fails", () => {
    state.devices = null;
    state.queryError = "End-to-end settings could not be read.";
    state.queryFailure = new Error("End-to-end settings could not be read.");

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Encrypted devices");
    expect(host.textContent).toContain("Couldn't load encrypted devices.");
  });

  it("renders nothing when the caller lacks access", () => {
    state.devices = [
      {
        id: "AAAAAAAAAAAAAAAAAAAAA0",
        label: "Alex's iPhone",
        kind: "ios",
        enrolledAt: "2026-11-01T05:30:00Z",
        enrolledVia: "qr",
      },
    ];
    state.canRead = false;
    render();
    expect(host.innerHTML).toBe("");

    state.canRead = true;
    state.queryError = "Use a direct owner connection for this action.";
    state.queryFailure = new EnvironmentAuthorizationError({
      message: "Use a direct owner connection for this action.",
      requiredScope: AuthAccessReadScope,
    });
    render();
    expect(host.innerHTML).toBe("");
  });

  it("renders enrolled devices with matching copy and hides Remove on the current device", () => {
    const enrolledAt = "2026-11-01T05:30:00Z";
    const expectedDate = formatSettingsStatusDate(enrolledAt);
    state.devices = [
      {
        id: "AAAAAAAAAAAAAAAAAAAAA0",
        label: "Alex's iPhone",
        kind: "ios",
        enrolledAt,
        enrolledVia: "qr",
        current: true,
      },
      {
        id: "BBBBBBBBBBBBBBBBBBBBB0",
        label: "Studio Mac",
        kind: "desktop",
        enrolledAt,
        enrolledVia: "key",
        current: false,
      },
      {
        id: "CCCCCCCCCCCCCCCCCCCCC0",
        label: "Work Safari",
        kind: "web",
        enrolledAt,
        enrolledVia: "typed",
      },
    ];

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Encrypted devices");
    expect(host.textContent).toContain("This device");
    expect(host.textContent).toContain(`iPhone · Added ${expectedDate} · by QR code`);
    expect(host.textContent).toContain(`Mac · Added ${expectedDate} · by key`);
    expect(host.textContent).toContain(`Browser · Added ${expectedDate} · by typed code`);
    expect(host.textContent).not.toMatch(/Require encryption|Reset/i);

    const removeButtons = [...host.querySelectorAll("button")];
    expect(removeButtons).toHaveLength(2);
    expect(removeButtons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Remove Studio Mac",
      "Remove Work Safari",
    ]);
  });

  it("confirms with a native Alert and removes the device when confirmed", async () => {
    state.devices = [
      {
        id: "AAAAAAAAAAAAAAAAAAAAA0",
        label: "Lost iPhone",
        kind: "ios",
        enrolledAt: "2026-11-01T05:30:00Z",
        enrolledVia: "qr",
      },
    ];
    state.remove.mockResolvedValue({ _tag: "Success", value: { removed: true } });

    render();

    const removeButton = host.querySelector("button")!;
    act(() => removeButton.click());

    expect(state.alert).toHaveBeenCalledTimes(1);
    const [title, message, alertButtons] = state.alert.mock.calls[0] as [
      string,
      string,
      Array<{ text: string; style?: string; onPress?: () => void }>,
    ];
    expect(title).toBe("Remove Lost iPhone?");
    expect(message).toBe(
      "It can't connect with encryption anymore. To use it again, pair it again.",
    );
    expect(alertButtons.map((b) => ({ text: b.text, style: b.style }))).toEqual([
      { text: "Cancel", style: "cancel" },
      { text: "Remove", style: "destructive" },
    ]);

    await act(async () => {
      alertButtons[1]?.onPress?.();
    });

    expect(state.remove).toHaveBeenCalledWith({
      environmentId: "mac",
      input: { id: "AAAAAAAAAAAAAAAAAAAAA0" },
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });
});
