// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { pendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

type Computer = {
  environment: { label: string; capabilities: { threadLinksWrite: boolean } };
  settings: { remoteLinks?: boolean };
};

const state = vi.hoisted(() => ({
  configs: new Map<string, Computer>(),
  shells: [] as Array<unknown>,
  command: vi.fn<(input: unknown) => Promise<unknown>>(),
}));

vi.mock("~/state/entities", () => ({
  useServerConfigs: () => state.configs,
  useThreadShells: () => state.shells,
  useLinkedThreadShell: () => null,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.command }));
vi.mock("~/state/server", () => ({ serverEnvironment: { threadLinksRemote: {} } }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

import { RemoteLinkInviteDialogHost } from "./RemoteLinkInviteDialog";

const INVITE = "sshcode://link/peer.example.ts.net#v=1&s=SECRET123";
const desk = EnvironmentId.make("desk");
const tower = EnvironmentId.make("tower");

function computer(label: string, remoteLinks: boolean | undefined): Computer {
  return {
    environment: { label, capabilities: { threadLinksWrite: false } },
    settings: remoteLinks === undefined ? {} : { remoteLinks },
  };
}

function chat(
  id: string,
  environmentId: EnvironmentId,
  updatedAt: string,
  subagent = false,
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    environmentId,
    title: id,
    updatedAt,
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: subagent ? "subagent" : null },
    source: {},
  } as unknown as EnvironmentThreadShell;
}

let container: HTMLDivElement;
let root: Root;

function render() {
  act(() => root.render(<RemoteLinkInviteDialogHost />));
  act(() => void pendingRemoteLinkInviteStore.receiveDeepLink(INVITE));
}
const text = () => document.body.textContent ?? "";
function button(name: string) {
  const result = [...document.body.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.configs = new Map();
  state.shells = [];
  state.command.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => pendingRemoteLinkInviteStore.clear());
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("says it is connecting, not that linking is unsupported, before computers load", () => {
  render();
  expect(text()).toContain("Connecting to your computers…");
  expect(text()).not.toContain("can't link");
  expect(button("Link").disabled).toBe(true);
});

it("does not expose the invitation host when names are hidden", () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: true });
  state.configs = new Map([[desk, computer("Desk", true)]]);
  render();
  expect(text()).not.toContain("peer.example.ts.net");
  expect(text()).toMatch(/Invite from Site \w+/);
});

it("says what approval opens instead of promising nothing is shared", () => {
  state.configs = new Map([[desk, computer("Desk", true)]]);
  render();
  expect(text()).toContain(
    "Invite from peer.example.ts.net. Pick a chat here to link with theirs. Once they approve, their agent can message that chat and read files in its folder. Only link with people you trust.",
  );
  expect(text()).not.toContain("SECRET123");
});

it("offers linkable chats from every computer and links the pick on its own computer", async () => {
  state.configs = new Map([
    [desk, computer("Desk", true)],
    [tower, computer("Tower", false)],
  ]);
  state.shells = [
    chat("desk-chat", desk, "2026-12-01T00:00:00Z"),
    chat("subagent", tower, "2026-12-03T00:00:00Z", true),
    chat("tower-chat", tower, "2026-12-02T00:00:00Z"),
  ];
  state.command.mockResolvedValue({ _tag: "Success", value: { linkId: "l", matchCode: "123" } });
  render();
  const radios = [
    ...(document.body
      .querySelector('[aria-label="Chat to link"]')
      ?.querySelectorAll('[role="radio"]') ?? []),
  ];
  expect(radios.map((radio) => radio.closest("label")?.textContent)).toEqual([
    "tower-chatTower",
    "desk-chatDesk",
  ]);
  expect(text()).not.toContain("subagent");
  expect(button("Link").disabled).toBe(true);
  act(() => (radios[0] as HTMLElement).click());
  expect(text()).toContain("This also turns on linking with other computers here.");
  await act(async () => button("Link").click());
  expect(state.command).toHaveBeenCalledWith({
    environmentId: tower,
    input: expect.objectContaining({
      action: "paste-invite",
      threadId: ThreadId.make("tower-chat"),
      enableRemoteLinks: true,
    }),
  });
  expect(text()).toContain("Waiting for approval");
  expect(text()).toContain("peer.example.ts.net");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(text()).not.toContain("peer.example.ts.net");
  expect(text()).toContain("123");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );
});

it("says none of the computers can link when no server supports it", () => {
  state.configs = new Map([
    [desk, computer("Desk", undefined)],
    [tower, computer("Tower", undefined)],
  ]);
  render();
  expect(text()).toContain("None of your computers can link chats with other computers.");
  expect([...document.body.querySelectorAll("button")].map((b) => b.textContent)).not.toContain(
    "Link",
  );
});
