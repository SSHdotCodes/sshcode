// @vitest-environment jsdom
import {
  AuthAccessReadScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  OwnerPhoneError,
  type EncryptedOnlyStatusResult,
  type OwnerPhoneRecord,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface PhonesQueryState {
  data: {
    readonly phones: ReadonlyArray<OwnerPhoneRecord>;
    readonly pairing?: { readonly code: string; readonly expiresAt: string };
    readonly managedByMac?: boolean;
  } | null;
  error: string | null;
  failure: unknown;
  isPending?: boolean;
}

interface EncryptedOnlyQueryState {
  data: EncryptedOnlyStatusResult | null;
  error: string | null;
  failure: unknown;
  isPending?: boolean;
}

const state = vi.hoisted(() => ({
  data: null as PhonesQueryState["data"],
  queryError: null as string | null,
  queryFailure: null as unknown,
  isPending: false,
  byEnvironment: new Map<string, PhonesQueryState>(),
  encryptedOnly: null as EncryptedOnlyStatusResult | null,
  encryptedOnlyError: null as string | null,
  encryptedOnlyFailure: null as unknown,
  unreadable: new Set<string>(),
  canChange: true,
  canChangeEncryptedOnly: true,
  refresh: vi.fn(),
  encryptedOnlyRefresh: vi.fn(),
  startPairing: vi.fn(),
  removePhone: vi.fn(),
  setEncryptedOnly: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => atom,
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: {
    ownerPhones: ({ environmentId }: { environmentId: string }) => `phones:${environmentId}`,
    encryptedOnly: ({ environmentId }: { environmentId: string }) => `encrypted:${environmentId}`,
    startOwnerPhonePairing: { tag: "startOwnerPhonePairing" },
    removeOwnerPhone: {
      tag: "removeOwnerPhone",
      permissionAtom: () => state.canChange,
    },
    setEncryptedOnly: {
      tag: "setEncryptedOnly",
      permissionAtom: () => state.canChangeEncryptedOnly,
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
    if (atom.startsWith("encrypted:")) {
      const query: EncryptedOnlyQueryState = {
        data: state.encryptedOnly,
        error: state.encryptedOnlyError,
        failure: state.encryptedOnlyFailure,
        isPending: false,
      };
      return { ...query, refresh: state.encryptedOnlyRefresh };
    }
    const envId = atom.replace(/^phones:/, "");
    const query = state.byEnvironment.get(envId) ?? {
      data: state.data,
      error: state.queryError,
      failure: state.queryFailure,
      isPending: state.isPending,
    };
    return {
      data: query.data,
      error: query.error,
      failure: query.failure,
      isPending: query.isPending ?? state.isPending,
      refresh: state.refresh,
    };
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { readonly tag?: string }) =>
    command.tag === "startOwnerPhonePairing"
      ? state.startPairing
      : command.tag === "setEncryptedOnly"
        ? state.setEncryptedOnly
        : state.removePhone,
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
  const { createContext, useCallback, useContext } = await import("react");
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
      return open ? (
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

import { OwnerPhonesSections } from "./OwnerPhonesSection";

let root: Root;
let host: HTMLDivElement;

const computer = (
  id: string,
  label: string,
  phase: "connected" | "offline" | "reconnecting" = "connected",
) => ({ environmentId: EnvironmentId.make(id), label, connection: { phase } });

const phone = (id: string, label: string): OwnerPhoneRecord => ({
  id,
  label,
  trustedAt: "2026-12-19T15:30:00Z",
});

const emptyImpact = {
  otherSessions: 0,
  pairingLinks: 0,
  guestLinks: 0,
  remoteLinks: 0,
  unsignedWebhooks: 0,
  outsideAgents: false,
  cloudSessions: 0,
};

const render = (canReadAccess = true) => {
  if (!canReadAccess) state.unreadable.add("mac");
  else state.unreadable.delete("mac");
  return act(() =>
    root.render(
      <OwnerPhonesSections
        primaryEnvironment={computer("mac", "Studio Mac")}
        savedEnvironments={[]}
      />,
    ),
  );
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.data = null;
  state.queryError = null;
  state.queryFailure = null;
  state.isPending = false;
  state.byEnvironment.clear();
  state.encryptedOnly = null;
  state.encryptedOnlyError = null;
  state.encryptedOnlyFailure = null;
  state.unreadable.clear();
  state.canChange = true;
  state.canChangeEncryptedOnly = true;
  state.refresh.mockReset();
  state.encryptedOnlyRefresh.mockReset();
  state.startPairing.mockReset();
  state.removePhone.mockReset();
  state.setEncryptedOnly.mockReset();
  state.toast.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe("OwnerPhonesSection (web)", () => {
  it("renders nothing while loading so non-direct sessions never flash Add a phone", () => {
    state.data = null;
    state.isPending = true;

    render();

    expect(host.innerHTML).toBe("");
  });

  it("hides itself when the session lacks access or cannot manage phones", () => {
    render(false);
    expect(host.innerHTML).toBe("");

    state.queryError = "Authorization required.";
    state.queryFailure = new EnvironmentAuthorizationError({
      requiredScope: AuthAccessReadScope,
      message: "Connect directly as the owner.",
    });
    render(true);
    expect(host.innerHTML).toBe("");

    state.queryError = "Manage phones from the Mac app.";
    state.queryFailure = new OwnerPhoneError({ message: "Manage phones from the Mac app." });
    render(true);
    expect(host.innerHTML).toBe("");
  });

  it("shows a short error line on a real load failure instead of hiding silently", () => {
    state.data = null;
    state.queryError = "The environment request failed.";
    state.queryFailure = new Error("The environment request failed.");

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Your phones · Studio Mac");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't load your phones.");
    expect(host.textContent).not.toContain("Add a phone");
  });

  it("renders phones, pairing code, and removes a phone after confirmation", async () => {
    state.data = {
      phones: [phone("thumbprint-1", "Phone AAAA-BBBB-CCCC-DDDD")],
      pairing: { code: "ABCD-EFGH-JKMN-PQRS", expiresAt: "2026-12-20T09:40:00Z" },
    };
    state.removePhone.mockResolvedValue({ _tag: "Success", value: { removed: true } });

    render();

    expect(host.querySelector("h2")?.textContent).toBe("Your phones · Studio Mac");
    expect(host.textContent).toContain("ABCD-EFGH-JKMN-PQRS");
    expect(host.textContent).toContain("Phone AAAA-BBBB-CCCC-DDDD");

    const removeButton = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Remove",
    );
    expect(removeButton).toBeDefined();
    await act(async () => removeButton!.click());

    const dialog = host.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Remove Phone AAAA-BBBB-CCCC-DDDD?");
    const confirmButton = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent === "Remove",
    );
    await act(async () => confirmButton!.click());

    expect(state.removePhone).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("mac"),
      input: { id: "thumbprint-1" },
    });
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps showing the load error above existing rows when a refresh fails", () => {
    state.data = {
      phones: [phone("thumbprint-1", "Phone AAAA-BBBB-CCCC-DDDD")],
    };
    state.queryError = "The environment request failed.";
    state.queryFailure = new Error("The environment request failed.");

    render();

    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Couldn't load your phones.");
    expect(host.textContent).toContain("Phone AAAA-BBBB-CCCC-DDDD");
    expect(host.textContent).toContain("Showing the last list");
    act(() =>
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click(),
    );
    expect(state.refresh).toHaveBeenCalledOnce();
    expect(state.startPairing).not.toHaveBeenCalled();
  });

  it("names the phone a new one replaces", () => {
    state.data = {
      phones: [phone("thumbprint-2", "Phone 1111-2222-3333-4444")],
      pairing: { code: "WXYZ-1234-5678-ABCD", expiresAt: "2026-12-20T09:40:00Z" },
    };
    render();
    expect(host.textContent).toContain("This replaces Phone 1111-2222-3333-4444.");
  });

  it("offers no code and no Remove where the Mac decides", () => {
    state.data = {
      phones: [phone("thumbprint-2", "Phone 1111-2222-3333-4444")],
      managedByMac: true,
    };
    render();
    expect(host.textContent).toContain("Phone 1111-2222-3333-4444");
    expect(host.textContent).toContain("gets your phone from your Mac");
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows no encrypted-only switch on older servers where the query returns null", () => {
    state.data = { phones: [phone("thumbprint-1", "Phone AAAA-BBBB-CCCC-DDDD")] };
    state.encryptedOnly = null;
    state.encryptedOnlyFailure = new Error("Method not found");

    render();

    expect(host.textContent).not.toContain("Only allow encrypted connections from away");
  });

  it("renders all four encrypted-only row states with plain wording", () => {
    state.data = { phones: [phone("thumbprint-1", "Phone AAAA-BBBB-CCCC-DDDD")] };

    // 1. Can't be turned on yet
    state.encryptedOnly = {
      state: "off",
      canEnable: false,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    render();
    expect(host.textContent).toContain("Only allow encrypted connections from away");
    expect(host.textContent).toContain(
      "Open this computer on your phone once, then you can turn this on.",
    );
    const disabledSwitch = host.querySelector<HTMLElement>('[role="switch"]');
    expect(disabledSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(disabledSwitch?.getAttribute("aria-disabled")).toBe("true");

    // 2. Off and eligible
    state.encryptedOnly = {
      state: "off",
      canEnable: true,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    render();
    expect(host.textContent).toContain(
      "Turn on to refuse anyone who reaches this computer through T3's relay without your phone's encryption.",
    );
    const offSwitch = host.querySelector<HTMLElement>('[role="switch"]');
    expect(offSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(offSwitch?.getAttribute("aria-disabled")).not.toBe("true");

    // 3. On
    state.encryptedOnly = {
      state: "on",
      canEnable: true,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    render();
    expect(host.textContent).toContain(
      "On. Your phone keeps working. Unencrypted connections through T3's relay are refused.",
    );
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");

    // 4. Locked
    state.encryptedOnly = {
      state: "locked",
      canEnable: false,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    render();
    expect(host.textContent).toContain(
      "This computer can't read its encryption keys, so it refuses connections from away. Restart SSHCode on it. If that doesn't help, use Reset to make new keys.",
    );
    expect(host.querySelector('[role="switch"]')).toBeNull();
    const resetButton = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Reset…",
    );
    expect(resetButton).toBeDefined();

    // Never uses internal jargon in visible UI
    expect(host.textContent).not.toMatch(/\bE2E\b|plaintext|require mode/i);
  });

  it("asks confirmation with only non-zero impact counts before turning on, and turns off without asking", async () => {
    state.data = { phones: [phone("thumbprint-1", "Phone AAAA-BBBB-CCCC-DDDD")] };
    state.encryptedOnly = {
      state: "off",
      canEnable: true,
      canManage: true,
      available: true,
      impact: {
        otherSessions: 2,
        pairingLinks: 0,
        guestLinks: 1,
        remoteLinks: 0,
        unsignedWebhooks: 2,
        outsideAgents: true,
        cloudSessions: 0,
      },
    };
    state.setEncryptedOnly.mockResolvedValue({
      _tag: "Success",
      value: { state: "on", canEnable: true },
    });

    render();

    const toggle = host.querySelector<HTMLElement>('[role="switch"]');
    await act(async () => toggle!.click());

    const dialog = host.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Only allow encrypted connections to Studio Mac?");
    expect(dialog?.textContent).toContain("Your phone keeps working.");
    expect(dialog?.textContent).toContain("2 browsers will be signed out");
    expect(dialog?.textContent).toContain("1 guest link will stop");
    expect(dialog?.textContent).toContain("2 unsigned webhooks will stop");
    expect(dialog?.textContent).toContain("Outside agents will stop");
    expect(dialog?.textContent).not.toContain("pairing link");
    expect(dialog?.textContent).not.toContain("linked chat");
    expect(dialog?.textContent).not.toContain("cloud session");
    expect(dialog?.textContent).not.toMatch(/\bE2E\b|plaintext|require mode/i);
    expect(state.setEncryptedOnly).not.toHaveBeenCalled();

    const turnOnButton = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent === "Turn on",
    );
    await act(async () => turnOnButton!.click());

    expect(state.setEncryptedOnly).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("mac"),
      input: { action: "on" },
    });

    // Turning OFF does not open a dialog.
    state.setEncryptedOnly.mockReset();
    state.setEncryptedOnly.mockResolvedValue({
      _tag: "Success",
      value: { state: "off", canEnable: true },
    });
    state.encryptedOnly = {
      state: "on",
      canEnable: true,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    render();

    await act(async () => host.querySelector<HTMLElement>('[role="switch"]')!.click());
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(state.setEncryptedOnly).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("mac"),
      input: { action: "off" },
    });
  });

  it("resets from locked state after confirmation and shows toast on error", async () => {
    state.data = { phones: [] };
    state.encryptedOnly = {
      state: "locked",
      canEnable: false,
      canManage: true,
      available: true,
      impact: emptyImpact,
    };
    state.setEncryptedOnly.mockResolvedValue({
      _tag: "Failure",
      cause: Cause.fail(new OwnerPhoneError({ message: "Disk full" })),
    });

    render();

    const resetButton = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Reset…",
    );
    await act(async () => resetButton!.click());

    const dialog = host.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Reset encryption keys on Studio Mac?");
    expect(dialog?.textContent).not.toMatch(/\bE2E\b|plaintext|require mode/i);

    const confirmButton = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent === "Reset",
    );
    await act(async () => confirmButton!.click());

    expect(state.setEncryptedOnly).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("mac"),
      input: { action: "reset" },
    });
    expect(state.toast).toHaveBeenCalledTimes(1);
  });
});
