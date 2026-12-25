// @vitest-environment jsdom
import { pendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  shells: [] as ReadonlyArray<object>,
  configs: new Map<string, object>(),
  thread: null as object | null,
  remote: vi.fn(async (_value: { environmentId: string; input: object }) => ({
    _tag: "Success" as const,
    value: { linkId: "link-1", matchCode: "4821" } as { linkId: string; matchCode?: string },
  })),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("react-native", () => ({
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children }: { children?: ReactNode }) => <button>{children}</button>,
  Share: { share: vi.fn() },
}));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null, Rect: () => null }));
vi.mock("../../components/AppSheet", () => ({
  AppSheet: ({ title, children }: { title: string; children?: ReactNode }) => (
    <div>
      <h1>{title}</h1>
      {children}
    </div>
  ),
}));
vi.mock("../../components/AppText", () => ({ AppText: "span", AppTextInput: "input" }));
vi.mock("../../components/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    description,
    selected,
    onPress,
  }: {
    label: string;
    description?: string;
    selected: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} onClick={onPress}>
      {label}
      {description ? <small>{description}</small> : null}
    </button>
  ),
}));
vi.mock("../../components/ListRowLayout", () => ({
  ListRowLayout: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../../components/ListSection", () => ({
  ListSection: ({ children, title }: { children?: ReactNode; title?: string }) => (
    <section>
      {title ? <h2>{title}</h2> : null}
      {children}
    </section>
  ),
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "command-id" }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useServerConfigs: () => harness.configs,
  useThreadShells: () => harness.shells,
  useThreadShell: () => harness.thread,
}));
vi.mock("../../state/environment-labels", () => ({
  useEnvironmentDisplayLabels: () => new Map([["mac", "Studio Mac"]]),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { threadLinksRemote: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.remote }));
vi.mock("../../state/use-privacy-mode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("./RequestActionButton", () => ({
  RequestActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

import { RemoteLinkInviteSheetHost } from "./RemoteLinkInviteSheet";

const INVITE = "sshcode://link/peer.example.ts.net#v=1&s=SECRET123";
const mac = EnvironmentId.make("mac");

const computer = (label: string, settings: object) => ({
  settings,
  environment: { label, capabilities: { threadLinksWrite: false } },
});
const chat = (id: string, environmentId: string, extra: object = {}) => ({
  id: ThreadId.make(id),
  environmentId: EnvironmentId.make(environmentId),
  title: id,
  updatedAt: "2026-12-03T00:00:00Z",
  archivedAt: null,
  deletedAt: null,
  lineage: { relationshipToParent: null },
  source: {},
  ...extra,
});

let host: HTMLDivElement;
let root: Root;
const onOpen = vi.fn();
const buttons = () => [...host.querySelectorAll("button")];
const button = (text: string) => buttons().find((entry) => entry.textContent === text);
const render = () => act(() => root.render(<RemoteLinkInviteSheetHost onOpen={onOpen} />));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
  harness.configs = new Map<string, object>([
    ["mac", computer("Mac", { remoteLinks: false })],
    ["old", computer("Old Mac", {})],
  ]);
  harness.shells = [
    chat("Alpha", "mac"),
    chat("Subagent work", "mac", { lineage: { relationshipToParent: "subagent" } }),
    chat("On the old Mac", "old"),
  ];
  act(() => void pendingRemoteLinkInviteStore.receiveDeepLink(INVITE));
});
afterEach(() => {
  act(() => root.unmount());
  pendingRemoteLinkInviteStore.clear();
  harness.thread = null;
  harness.remote.mockClear();
  onOpen.mockClear();
  vi.unstubAllGlobals();
});

it("offers linkable chats with none picked, then links the picked one and shows the code", async () => {
  render();
  expect(host.querySelector("h1")?.textContent).toBe("Link with another computer");
  expect(host.textContent).toContain(
    "Invite from peer.example.ts.net. Pick a chat here to link with theirs. Once they approve, their agent can message that chat and read files in its folder. Only link with people you trust.",
  );
  expect(host.textContent).not.toContain("SECRET123");
  const chatRows = [
    ...([...host.querySelectorAll("section")]
      .find((section) => section.querySelector("h2")?.textContent === "Chat to link")
      ?.querySelectorAll('[role="radio"]') ?? []),
  ];
  const rows = chatRows.map((row) => row.textContent);
  // Subagents and computers that can't link are left out; two computers name each row's.
  expect(rows).toEqual(["AlphaStudio Mac"]);
  expect(chatRows.filter((row) => row.getAttribute("aria-checked") === "true")).toHaveLength(0);
  expect(button("Link")?.disabled).toBe(true);
  expect(host.textContent).toContain(
    "This also turns on linking with other computers here. You can turn it off in Settings › Connections.",
  );

  act(() => button("AlphaStudio Mac")?.click());
  expect(button("Link")?.disabled).toBe(false);
  await act(async () => button("Link")?.click());

  expect(harness.remote).toHaveBeenCalledExactlyOnceWith({
    environmentId: mac,
    input: {
      action: "paste-invite",
      commandId: "command-id",
      threadId: "Alpha",
      inviteUrl: "https://peer.example.ts.net/link#v=1&s=SECRET123",
      audience: "other",
      enableRemoteLinks: true,
    },
  });
  expect(pendingRemoteLinkInviteStore.get()).toBeNull();
  expect(host.querySelector("h1")?.textContent).toBe("Waiting for approval");
  expect(host.textContent).toContain(
    "peer.example.ts.net sees the same code and presses Approve. Tell them the code if you're not sure it's them.",
  );
  expect(host.textContent).toContain("4821");

  act(() => button("Open chat")?.click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ environmentId: mac, threadId: "Alpha" });
  expect(host.textContent).toBe("");
});

it("does not ask to turn linking on when it is already on", async () => {
  harness.configs = new Map([["mac", computer("Mac", { remoteLinks: true })]]);
  render();
  expect(host.textContent).not.toContain("This also turns on linking");
  // One computer: rows don't name it.
  act(() => button("Alpha")?.click());
  await act(async () => button("Link")?.click());
  expect(harness.remote.mock.calls[0]?.[0].input).not.toHaveProperty("enableRemoteLinks");
});

it("shows the code once an older host sends it on the link", async () => {
  harness.remote.mockResolvedValueOnce({ _tag: "Success", value: { linkId: "link-1" } });
  render();
  act(() => button("AlphaStudio Mac")?.click());
  await act(async () => button("Link")?.click());
  expect(host.textContent).toContain("Match code…");
  harness.thread = {
    id: "Alpha",
    threadLinks: [
      {
        id: "link-1",
        memberIds: ["Alpha"],
        remote: { state: "pending", role: "dialer", peerName: "", matchCode: "7319" },
      },
    ],
  };
  render();
  expect(host.textContent).toContain("Match code7319");
  // The other side pressed Approve.
  harness.thread = {
    id: "Alpha",
    threadLinks: [
      {
        id: "link-1",
        memberIds: ["Alpha"],
        remote: { state: "active", role: "dialer", peerName: "Studio" },
      },
    ],
  };
  render();
  expect(host.textContent).not.toContain("Match code");
});

it("cancel drops the invite and closes", () => {
  render();
  act(() => button("Cancel")?.click());
  expect(pendingRemoteLinkInviteStore.get()).toBeNull();
  expect(host.textContent).toBe("");
});

it("says so when no connected computer can link", () => {
  harness.configs = new Map([["old", computer("Old Mac", {})]]);
  render();
  expect(host.textContent).toContain("This computer can't link chats with other computers.");
  expect(button("Link")).toBeUndefined();
});
