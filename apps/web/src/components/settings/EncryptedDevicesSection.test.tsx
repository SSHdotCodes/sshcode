// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  type E2eDeviceRecord,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface DevicesQueryState {
  devices: E2eDeviceRecord[] | null;
  error: string | null;
  failure: unknown;
}

const state = vi.hoisted(() => ({
  devices: [] as E2eDeviceRecord[] | null,
  queryError: null as string | null,
  queryFailure: null as unknown,
  // Per-computer query results; computers not listed use the defaults above.
  byEnvironment: new Map<string, DevicesQueryState>(),
  unreadable: new Set<string>(),
  isPending: false,
  canRemove: true,
  refresh: vi.fn(),
  remove: vi.fn(),
  toast: vi.fn(),
  // A closed dialog stays on screen for a moment while it fades out.
  fading: false,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => atom,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    e2eDevices: ({ environmentId }: { environmentId: string }) => environmentId,
    removeE2eDevice: {
      permissionAtom: () => state.canRemove,
    },
  },
}));

vi.mock("~/state/session", () => ({
  useEnvironmentScope: (environmentId: string) => !state.unreadable.has(environmentId),
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: string | null) => {
    if (atom === null) {
      return { data: null, error: null, failure: null, isPending: false, refresh: state.refresh };
    }
    const query = state.byEnvironment.get(atom) ?? {
      devices: state.devices,
      error: state.queryError,
      failure: state.queryFailure,
    };
    return {
      data: query.devices === null ? null : { devices: query.devices },
      error: query.error,
      failure: query.failure,
      isPending: state.isPending,
      refresh: state.refresh,
    };
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: () => state.remove,
}));

vi.mock("../ui/toast", () => ({
  stackedThreadToast: (input: unknown) => input,
  toastManager: { add: (...args: unknown[]) => state.toast(...args) },
}));

vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock("../ui/alert-dialog", async () => {
  const { createContext, useCallback, useContext, useState } = await import("react");
  const CloseContext = createContext<() => void>(() => undefined);
  return {
    AlertDialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (open: boolean) => void;
      children: ReactNode;
    }) => {
      const close = useCallback(() => onOpenChange?.(false), [onOpenChange]);
      const [opened, setOpened] = useState(open);
      if (open && !opened) setOpened(true);
      return open || (opened && state.fading) ? (
        <CloseContext value={close}>
          <div role="alertdialog">{children}</div>
        </CloseContext>
      ) : null;
    },
    AlertDialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogTitle: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
    AlertDialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    AlertDialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogClose: ({ children, disabled }: { children: ReactNode; disabled?: boolean }) => {
      const close = useContext(CloseContext);
      return (
        <button type="button" disabled={disabled} onClick={close}>
          {children}
        </button>
      );
    },
  };
});

import { EncryptedDevicesSections } from "./EncryptedDevicesSection";
import { formatSettingsTime } from "./settingsTime";

let root: Root;
let host: HTMLDivElement;

const computer = (
  id: string,
  label: string,
  phase: "connected" | "offline" | "reconnecting" = "connected",
) => ({ environmentId: EnvironmentId.make(id), label, connection: { phase } });

const device = (id: string, label: string): E2eDeviceRecord => ({
  id,
  label,
  kind: "ios",
  enrolledAt: "2026-11-01T05:30:00Z",
  enrolledVia: "qr",
});

const render = (canReadAccess = true) => {
  if (!canReadAccess) state.unreadable.add("mac");
  else state.unreadable.delete("mac");
  return act(() =>
    root.render(
      <EncryptedDevicesSections
        primaryEnvironment={computer("mac", "Studio Mac")}
        savedEnvironments={[]}
      />,
    ),
  );
};

const buttons = () => [...host.querySelectorAll("button")];
const sectionTitled = (title: string) =>
  [...host.querySelectorAll("section")].find(
    (section) => section.querySelector("h2")?.textContent === title,
  );

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.devices = [];
  state.queryError = null;
  state.queryFailure = null;
  state.byEnvironment.clear();
  state.unreadable.clear();
  state.isPending = false;
  state.canRemove = true;
  state.fading = false;
  state.refresh.mockReset();
  state.remove.mockReset();
  state.toast.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("EncryptedDevicesSection (web)", () => {
  it("redraws a device name in the open removal question without changing the target", async () => {
    const id = "AAAAAAAAAAAAAAAAAAAAA0";
    state.devices = [device(id, "Marble phone")];
    state.remove.mockResolvedValue({ _tag: "Success", value: { removed: true } });
    render();
    act(() =>
      buttons()
        .find((b) => b.textContent === "Remove")!
        .click(),
    );
    expect(host.textContent).toContain("Remove Marble phone?");
    try {
      await act(async () =>
        persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
      );
      expect(host.textContent).not.toContain("Marble phone");
      const label = host.querySelector("h3")!.textContent;
      expect(label).toMatch(/^Computer \w+$/);
      expect(host.textContent).toContain(`Remove ${label}?`);
      await act(async () => {
        Array.from(host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'))
          .find((b) => b.textContent === "Remove")!
          .click();
      });
      expect(state.remove).toHaveBeenCalledWith({ environmentId: "mac", input: { id } });
    } finally {
      await act(async () =>
        persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
      );
    }
  });

  it("renders nothing when there are no enrolled devices", () => {
    render();
    expect(host.innerHTML).toBe("");
  });

  it("shows an error line in the section when loading encrypted devices fails", () => {
    state.devices = null;
    state.queryError = "End-to-end settings could not be read.";
    state.queryFailure = new Error("End-to-end settings could not be read.");

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Encrypted devices · Studio Mac");
    expect(host.textContent).toContain("Couldn't load encrypted devices.");
    expect(host.textContent).not.toContain("Showing the last list");
    expect(host.textContent).toContain("Try again");
    act(() => host.querySelector("button")!.click());
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("shows a section per connected computer, this Mac first, each with its own load error", async () => {
    state.byEnvironment.set("mac", {
      devices: [device("AAAAAAAAAAAAAAAAAAAAA0", "Alex's iPhone")],
      error: null,
      failure: null,
    });
    state.byEnvironment.set("workstation", {
      devices: [device("BBBBBBBBBBBBBBBBBBBBB0", "Lost iPad")],
      error: null,
      failure: null,
    });
    for (const id of ["cloud", "build"]) {
      state.byEnvironment.set(id, {
        devices: null,
        error: "The environment request failed.",
        failure: new Error("The environment request failed."),
      });
    }
    state.byEnvironment.set("relay", {
      devices: [device("CCCCCCCCCCCCCCCCCCCCC0", "Hidden")],
      error: null,
      failure: null,
    });
    state.byEnvironment.set("asleep", {
      devices: [device("DDDDDDDDDDDDDDDDDDDDD0", "Hidden too")],
      error: null,
      failure: null,
    });
    state.unreadable.add("relay");
    state.remove.mockResolvedValue({ _tag: "Success", value: { removed: true } });

    await act(async () =>
      root.render(
        <EncryptedDevicesSections
          primaryEnvironment={computer("mac", "Studio Mac")}
          savedEnvironments={[
            computer("cloud", "Cloud box"),
            computer("relay", "Relay only"),
            computer("workstation", "Workstation"),
            computer("asleep", "Old laptop", "offline"),
            computer("build", "Build box"),
          ]}
        />,
      ),
    );

    expect([...host.querySelectorAll("h2")].map((title) => title.textContent)).toEqual([
      "Encrypted devices · Studio Mac",
      "Encrypted devices · Cloud box",
      "Encrypted devices · Workstation",
      "Encrypted devices · Build box",
    ]);
    expect(host.textContent).not.toContain("Hidden");
    for (const title of ["Encrypted devices · Cloud box", "Encrypted devices · Build box"]) {
      expect(sectionTitled(title)?.querySelector('[role="alert"]')?.textContent).toBe(
        "Couldn't load encrypted devices.",
      );
    }
    for (const title of ["Encrypted devices · Studio Mac", "Encrypted devices · Workstation"]) {
      expect(sectionTitled(title)?.querySelector('[role="alert"]')).toBeNull();
    }

    const workstationRemove = [
      ...sectionTitled("Encrypted devices · Workstation")!.querySelectorAll("button"),
    ].find((b) => b.textContent === "Remove")!;
    act(() => workstationRemove.click());
    const confirmButton = [
      ...host.querySelector('[role="alertdialog"]')!.querySelectorAll("button"),
    ].find((b) => b.textContent === "Remove")!;
    await act(async () => {
      confirmButton.click();
    });
    expect(state.remove).toHaveBeenCalledWith({
      environmentId: "workstation",
      input: { id: "BBBBBBBBBBBBBBBBBBBBB0" },
    });
  });

  it("keeps naming the device while the question fades out", () => {
    state.fading = true;
    state.devices = [device("AAAAAAAAAAAAAAAAAAAAA0", "Old iPhone")];
    render();
    act(() =>
      buttons()
        .find((button) => button.textContent === "Remove")!
        .click(),
    );
    act(() =>
      buttons()
        .find((button) => button.textContent === "Cancel")!
        .click(),
    );

    expect(host.querySelector('[role="alertdialog"] h3')?.textContent).toBe("Remove Old iPhone?");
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
    render(false);
    expect(host.innerHTML).toBe("");

    state.queryError =
      "This only works in SSHCode on the computer itself, or on a phone you added.";
    state.queryFailure = new EnvironmentAuthorizationError({
      message: "This only works in SSHCode on the computer itself, or on a phone you added.",
      requiredScope: AuthAccessReadScope,
    });
    render(true);
    expect(host.innerHTML).toBe("");
  });

  it("renders device rows with formatted kinds, dates, enrollment methods, and hides Remove on the current device", () => {
    const enrolledAt = "2026-11-01T05:30:00Z";
    const expectedDate = formatSettingsTime(enrolledAt);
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
        label: "Pixel 9",
        kind: "android",
        enrolledAt,
        enrolledVia: "typed",
        current: false,
      },
      {
        id: "CCCCCCCCCCCCCCCCCCCCC0",
        label: "Studio Mac",
        kind: "desktop",
        enrolledAt,
        enrolledVia: "key",
      },
      {
        id: "DDDDDDDDDDDDDDDDDDDDD0",
        label: "Work Safari",
        kind: "web",
        enrolledAt,
        enrolledVia: "typed",
      },
      {
        id: "EEEEEEEEEEEEEEEEEEEEE0",
        label: "Workstation",
        kind: "server",
        enrolledAt,
        enrolledVia: "key",
      },
    ];

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Encrypted devices · Studio Mac");
    expect(host.textContent).toContain("This device");
    expect(host.textContent).toContain(`iPhone · Added ${expectedDate} · by QR code`);
    expect(host.textContent).toContain(`Android · Added ${expectedDate} · by typed code`);
    expect(host.textContent).toContain(`Mac · Added ${expectedDate} · by key`);
    expect(host.textContent).toContain(`Browser · Added ${expectedDate} · by typed code`);
    expect(host.textContent).toContain(`Server · Added ${expectedDate} · by key`);
    // No require-encryption toggle or reset button in UI.
    expect(host.textContent).not.toMatch(/Require encryption|Reset/i);
    // 4 Remove buttons: hidden on the current device.
    expect(buttons().filter((b) => b.textContent === "Remove")).toHaveLength(4);
  });

  it("opens the confirmation dialog and removes the device on confirm", async () => {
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

    const rowRemoveButton = buttons().find((b) => b.textContent === "Remove")!;
    act(() => rowRemoveButton.click());

    const dialog = host.querySelector('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Remove Lost iPhone?");
    expect(dialog?.textContent).toContain(
      "It can't connect with encryption anymore. To use it again, pair it again.",
    );
    expect(dialog?.textContent).toContain("Cancel");

    const confirmButton = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent === "Remove",
    )!;
    await act(async () => {
      confirmButton.click();
    });

    expect(state.remove).toHaveBeenCalledWith({
      environmentId: "mac",
      input: { id: "AAAAAAAAAAAAAAAAAAAAA0" },
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("dismisses the confirmation dialog on Cancel without removing the device", () => {
    state.devices = [
      {
        id: "AAAAAAAAAAAAAAAAAAAAA0",
        label: "Lost iPhone",
        kind: "ios",
        enrolledAt: "2026-11-01T05:30:00Z",
        enrolledVia: "qr",
      },
    ];

    render();

    const rowRemoveButton = buttons().find((b) => b.textContent === "Remove")!;
    act(() => rowRemoveButton.click());
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();

    const cancelButton = [
      ...host.querySelector('[role="alertdialog"]')!.querySelectorAll("button"),
    ].find((b) => b.textContent === "Cancel")!;
    act(() => cancelButton.click());

    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("disables Remove when the session lacks write permission", () => {
    state.canRemove = false;
    state.devices = [
      {
        id: "AAAAAAAAAAAAAAAAAAAAA0",
        label: "Lost iPhone",
        kind: "ios",
        enrolledAt: "2026-11-01T05:30:00Z",
        enrolledVia: "qr",
      },
    ];

    render();

    const rowRemoveButton = buttons().find((b) => b.textContent === "Remove")!;
    expect(rowRemoveButton.disabled).toBe(true);
  });
});
