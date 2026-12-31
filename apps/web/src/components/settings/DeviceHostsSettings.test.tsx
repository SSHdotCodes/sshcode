// @vitest-environment jsdom
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { receiveWindowMessage } from "~/chatWindow/windowMessages";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const h = vi.hoisted(() => ({
  computers: [] as ReadonlyArray<{ environmentId: string; label: string }>,
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  update: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("../../confirmDialog", () => ({ requestConfirmDialog: h.confirm }));
vi.mock("../ui/toast", () => ({ toastManager: { add: h.toast } }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: "update" } }));
vi.mock("../../state/device", () => ({
  deviceEnvironment: { list: "list" },
  useDeviceState: () => ({ state: { hosts: [], hostStatuses: {} } }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "update" ? h.update : vi.fn()),
}));
vi.mock("./useHostConnectionChecks", () => ({
  useHostConnectionChecks: () => ({ checks: {}, testConnection: vi.fn() }),
}));
vi.mock("./settingsLayout", () => ({
  SettingsRow: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./SettingsScopeContext", () => ({
  useSettingsScope: () => ({
    scope: { kind: "all" },
    environments: h.computers,
    connectedEnvironments: h.computers,
  }),
}));

import { DeviceHostsSettings } from "./DeviceHostsSettings";

const mini = { id: "mini", label: "Mac mini", target: "dev@mini" };
const computer = (id: string, label: string, deviceHosts = [mini]) => ({
  environmentId: id,
  label,
  connection: { phase: "connected" },
  serverConfig: { settings: { deviceHosts } },
});

let root: Root;
beforeEach(async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Element.prototype.getAnimations = () => [];
  h.computers = [computer("mac", "MacBook"), computer("tower", "Tower")];
  h.update.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  h.confirm.mockReset();
  h.toast.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.unstubAllGlobals();
});

const show = () =>
  act(async () => root.render(<DeviceHostsSettings environmentId={EnvironmentId.make("mac")} />));
async function remove() {
  await act(async () =>
    document.querySelector<HTMLElement>('[aria-label="Mac mini options"]')!.click(),
  );
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === "Remove")!
      .click(),
  );
}

it("asks before a device host is removed, and names every computer that loses it", async () => {
  h.confirm.mockResolvedValueOnce(false);
  await show();
  await remove();
  expect(h.confirm.mock.lastCall?.[0]).toContain("Remove Mac mini?");
  expect(h.confirm.mock.lastCall?.[0]).toContain("MacBook, Tower");
  expect(h.update).not.toHaveBeenCalled();

  h.confirm.mockResolvedValueOnce(true);
  await remove();
  expect(h.update.mock.calls.map(([request]) => request.environmentId)).toEqual(["mac", "tower"]);
});

it("says why a computer kept its device host", async () => {
  const twin = (id: string) => ({ ...mini, id });
  h.computers = [
    computer("mac", "MacBook"),
    computer("tower", "Tower", [twin("one"), twin("two")]),
    computer("pi", "Pi"),
  ];
  h.update.mockImplementation(async ({ environmentId }: { environmentId: string }) =>
    environmentId === "pi"
      ? AsyncResult.failure(Cause.fail(new Error("Disk full")))
      : AsyncResult.success(undefined),
  );
  h.confirm.mockResolvedValueOnce(true);
  await show();
  await remove();
  expect(h.toast.mock.lastCall?.[0].description).toBe(
    "Tower: Multiple hosts match this SSH destination. Select the computer to edit its hosts.\nPi: Disk full",
  );
});

it("hides a device host across an open editor and a removal question but sends the actual host", async () => {
  const host = {
    id: "qa",
    label: "Zuqdevice",
    target: "zuqdev@zuqhost",
    identityFile: "/home/zuq/key",
  };
  h.computers = [computer("one", "Zuqcomputer", [host])];
  await show();
  const choose = async (action: string) => {
    await act(async () => document.querySelector<HTMLElement>('[aria-label$=" options"]')!.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent === action)!
        .click(),
    );
  };
  await choose("Edit");
  const values = () => [...document.querySelectorAll("input")].map((input) => input.value);
  expect(values()).toEqual(expect.arrayContaining([host.label, host.target, host.identityFile]));
  await act(async () =>
    receiveWindowMessage({ type: "settings", patch: { screenRecordingPrivacy: true } }),
  );
  expect(document.body.textContent).not.toMatch(/zuq/i);
  expect(values().join(" ")).not.toMatch(/zuq/i);
  expect(document.querySelector<HTMLInputElement>("input")!.readOnly).toBe(true);
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Save host"))!
      .click(),
  );
  expect(h.update.mock.lastCall?.[0].input.patch.deviceHosts).toEqual([host]);
  h.confirm.mockResolvedValueOnce(true);
  await choose("Remove");
  expect(h.confirm.mock.lastCall?.[0]).not.toMatch(/zuq/i);
  expect(h.update.mock.lastCall?.[0].input.patch).toMatchObject({
    expectedDeviceHosts: [host],
    deviceHosts: [],
  });
});
