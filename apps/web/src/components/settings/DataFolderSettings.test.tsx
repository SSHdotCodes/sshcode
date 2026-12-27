// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  computers: [] as Array<{ environmentId: string; label: string; path: string | undefined }>,
  away: "tower",
  open: vi.fn(async () => ({ _tag: "Success" })),
}));
vi.mock("../../hooks/usePrivacyMode", async (original) => ({
  ...(await original<object>()),
  usePrivateComputers: (computers: unknown) => computers,
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("../../remoteOpen", () => ({
  useRemoteOpenState: (id: string) => ({
    mode: id === state.away ? "remote-unavailable" : "local-exec",
  }),
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<object>()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.open }));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    connectedEnvironments: state.computers.map(({ path, ...computer }) => ({
      ...computer,
      serverConfig: { keybindingsConfigPath: path },
    })),
  }),
}));

import { DataFolderSettings, dataFolder } from "./DataFolderSettings";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("finds the folder above the settings on every system", () => {
  expect(dataFolder("/Users/someone/.sshcode/userdata/keybindings.json")).toBe(
    "/Users/someone/.sshcode",
  );
  expect(dataFolder("C:\\Users\\someone\\.sshcode\\userdata\\keybindings.json")).toBe(
    "C:\\Users\\someone\\.sshcode",
  );
  expect(dataFolder(undefined)).toBeNull();
});

it("names each computer's folder and opens only the one on this computer", async () => {
  state.computers = [
    { environmentId: "mac", label: "Desk", path: "/Users/someone/.sshcode/userdata/keys.json" },
    { environmentId: "tower", label: "Box", path: "/home/someone/.sshcode/userdata/keys.json" },
    { environmentId: "old", label: "Older", path: undefined },
  ];
  await act(async () => root.render(<DataFolderSettings />));
  expect(host.textContent).toContain("/Users/someone/.sshcode");
  expect(host.textContent).toContain("/home/someone/.sshcode");
  expect(host.textContent).not.toContain("Older");
  const targets = host.querySelectorAll("#storage-data-folder");
  expect(targets).toHaveLength(1);
  expect(targets[0]?.textContent).toContain("Desk");
  const buttons = host.querySelectorAll("button");
  expect(buttons).toHaveLength(1);
  await act(async () => buttons[0]!.click());
  expect(state.open).toHaveBeenCalledExactlyOnceWith({
    environmentId: "mac",
    input: { cwd: "/Users/someone/.sshcode", editor: "file-manager" },
  });
});
