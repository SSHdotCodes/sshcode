// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  computers: [] as Array<{
    environmentId: string;
    label: string;
    path: string | undefined;
    os?: string;
  }>,
  away: "tower",
  open: vi.fn(async (_request: { input: { signal?: AbortSignal } }): Promise<unknown> => ({
    _tag: "Success",
  })),
  use: null as unknown,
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
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: state.use, error: null }),
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    connectedEnvironments: state.computers.map(({ path, os = "linux", ...computer }) => ({
      ...computer,
      serverConfig: {
        keybindingsConfigPath: path,
        environment: { capabilities: { storageUse: state.use !== null }, platform: { os } },
      },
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

it("says what is free and what SSHCode uses, folders only after a click", async () => {
  const GB = 1024 ** 3;
  state.computers = [
    { environmentId: "tower", label: "Box", path: "/home/someone/.sshcode/userdata/keys.json" },
  ];
  state.use = {
    freeBytes: 212 * GB,
    totalBytes: 1024 * GB,
    parts: [{ name: "Chats", bytes: 4 * GB }],
  };
  await act(async () => root.render(<DataFolderSettings />));
  expect(host.textContent).toContain("212 GB of 1 TB free on this disk. Chats 4 GB");
  state.open.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      ...(state.use as object),
      parts: [
        { name: "Chats", bytes: 4 * GB },
        { name: "Worktrees", bytes: 38 * GB },
        { name: "Files in chats", bytes: 200 },
        { name: "Everything else", bytes: null },
      ],
    },
  });
  await act(async () => host.querySelector("button")!.click());
  expect(state.open).toHaveBeenLastCalledWith({
    environmentId: "tower",
    input: { measure: true, signal: expect.any(AbortSignal) },
  });
  expect(host.textContent).toContain(
    "Chats 4 GB · Worktrees 38 GB · Everything else: not measured",
  );
  expect(host.querySelector("button")).toBeNull();
});

it("shows a Mac's disk in the sizes the Finder shows", async () => {
  state.computers = [
    {
      environmentId: "mac",
      label: "Desk",
      path: "/Users/someone/.sshcode/userdata/keys.json",
      os: "darwin",
    },
  ];
  state.use = {
    freeBytes: 42_010_472_448,
    totalBytes: 494_384_795_648,
    parts: [{ name: "Chats", bytes: 22_992_600 }],
  };
  await act(async () => root.render(<DataFolderSettings />));
  expect(host.textContent).toContain("42 GB of 494 GB free on this disk. Chats 23 MB");
});

it("stops measuring a computer's folders when leaving its page", async () => {
  state.computers = [
    { environmentId: "tower", label: "Box", path: "/home/someone/.sshcode/userdata/keys.json" },
  ];
  state.use = { freeBytes: null, totalBytes: null, parts: [] };
  let finish!: () => void;
  state.open.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve({ _tag: "Failure" });
    }),
  );
  await act(async () => root.render(<DataFolderSettings />));
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("Measuring the folders");
  const signal = state.open.mock.lastCall?.[0].input.signal;
  await act(async () => root.render(null));
  finish();
  expect(signal?.aborted).toBe(true);
});
