// @vitest-environment jsdom
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  remoteLinks: false as boolean | undefined,
  canUpdate: true,
  updateSettings: vi.fn(async (_args: unknown) => ({ _tag: "Success" as const, value: {} })),
}));

const CONFIG_ATOM = Symbol("config");
const PERMISSION_ATOM = Symbol("permission");

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === CONFIG_ATOM) {
      return {
        environment: { capabilities: {} },
        settings: harness.remoteLinks === undefined ? {} : { remoteLinks: harness.remoteLinks },
      };
    }
    if (atom === PERMISSION_ATOM) return harness.canUpdate;
    return null;
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityRole,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityState?: { checked?: boolean; disabled?: boolean };
  }) => (
    <div
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-checked={accessibilityState?.checked}
      aria-disabled={disabled}
      data-row-pressable
      onClick={() => {
        if (!disabled) onPress?.();
      }}
    >
      {children}
    </div>
  ),
}));

vi.mock("../../components/ListRowLayout", () => ({
  ListRowLayout: ({
    label,
    description,
    accessory,
  }: {
    label: string;
    description?: string;
    accessory?: ReactNode;
  }) => (
    <div>
      <span>{label}</span>
      {description ? <span>{description}</span> : null}
      {accessory}
    </div>
  ),
}));

vi.mock("../../components/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    disabled,
    onValueChange,
    accessibilityLabel,
  }: {
    value: boolean;
    disabled?: boolean;
    onValueChange: (next: boolean) => void;
    accessibilityLabel?: string;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      checked={value}
      disabled={disabled}
      onChange={(event) => {
        event.stopPropagation();
        onValueChange(event.currentTarget.checked);
      }}
      onClick={(event) => event.stopPropagation()}
    />
  ),
}));

vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => CONFIG_ATOM,
    updateSettings: {
      permissionAtom: () => PERMISSION_ATOM,
      tag: "server.updateSettings",
    },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => harness.updateSettings,
}));

import { RemoteLinksSwitchRow } from "./RemoteLinksSwitchRow";

const environmentId = EnvironmentId.make("dialer-only");
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.remoteLinks = false;
  harness.canUpdate = true;
  harness.updateSettings.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("renders without guest sharing, makes the whole row tappable, and toggles remoteLinks", async () => {
  act(() => root.render(<RemoteLinksSwitchRow environmentId={environmentId} connected />));
  expect(host.textContent).toContain("Link chats with other computers");
  expect(host.textContent).toContain(
    "Lets a chat here join a chat on another computer by invite. Off until you turn it on.",
  );
  const rows = host.querySelectorAll<HTMLElement>("[data-row-pressable]");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.getAttribute("aria-checked")).toBe("false");

  // Tapping anywhere on the row toggles remoteLinks on.
  await act(async () => {
    rows[0]!.click();
  });
  expect(harness.updateSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { remoteLinks: true } },
  });

  // With remoteLinks on, tapping the row toggles it off.
  harness.remoteLinks = true;
  harness.updateSettings.mockClear();
  act(() => root.render(<RemoteLinksSwitchRow environmentId={environmentId} connected />));
  const rowOn = host.querySelector<HTMLElement>("[data-row-pressable]")!;
  expect(rowOn.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    rowOn.click();
  });
  expect(harness.updateSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { remoteLinks: false } },
  });
});

it("renders nothing when the server does not report remoteLinks", () => {
  harness.remoteLinks = undefined;
  act(() => root.render(<RemoteLinksSwitchRow environmentId={environmentId} connected />));
  expect(host.textContent).toBe("");
});

it("disables toggling without permission or while disconnected", async () => {
  harness.canUpdate = false;
  act(() => root.render(<RemoteLinksSwitchRow environmentId={environmentId} connected />));
  const row = host.querySelector<HTMLElement>("[data-row-pressable]")!;
  expect(row.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    row.click();
  });
  expect(harness.updateSettings).not.toHaveBeenCalled();
});
