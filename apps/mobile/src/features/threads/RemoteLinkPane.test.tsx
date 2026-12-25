// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  writing: false,
  thread: null as object | null,
  alert:
    vi.fn<
      (
        title: string,
        warning: string,
        choices?: ReadonlyArray<{ text: string; onPress?: () => void }>,
      ) => void
    >(),
  invites: "ok" as "ok" | "no-guest-address" | "encryption-required" | undefined,
  remote: vi.fn(async (value: { input: { action: string } }) => ({
    _tag: "Success" as const,
    value: (value.input.action === "create-invite"
      ? {
          linkId: "remote-link",
          inviteUrl: "sshcode-link://invite/secret",
          inviteExpiresAt: "2026-11-30T20:00:00Z",
        }
      : value.input.action === "paste-invite"
        ? { matchCode: "4821" }
        : {}) as {
      linkId?: string;
      inviteUrl?: string;
      inviteExpiresAt?: string;
      matchCode?: string;
    },
  })),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("react-native", () => ({
  Alert: { alert: harness.alert },
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Switch: () => null,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    disabled,
    onPress,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  Share: { share: vi.fn(async () => ({})) },
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ goBack: vi.fn() }) }));
vi.mock("../bots/BotSheetFrame", () => ({
  BotSheetFrame: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../../components/ListRowLayout", () => ({
  ListRowLayout: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Path: () => null,
  Rect: () => null,
}));
vi.mock("../../components/AppText", () => ({
  AppText: "span",
  AppTextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value?: string;
    placeholder?: string;
    onChangeText?: (value: string) => void;
  }) => (
    <input
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ListChoiceRow", () => ({
  ListChoiceRow: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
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
  useThreadShell: () => harness.thread,
  useEnvironmentServerConfig: () => ({
    environment: {
      capabilities: {
        threadLinksRemote: true,
        ...(harness.invites === undefined ? {} : { threadLinksRemoteInvites: harness.invites }),
        threadLinks: true,
        threadLinksWrite: harness.writing,
      },
    },
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    threadLinksRemote: { permissionAtom: () => ({}), tag: "remote" },
    threadLinksCommand: { permissionAtom: () => ({}), tag: "link" },
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.remote }));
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

import { RemoteLinkPane } from "./RemoteLinkPane";
import { LinkSettingsSheet } from "./LinkSettingsSheet";

const source = {
  environmentId: EnvironmentId.make("mac"),
  id: ThreadId.make("chat"),
} as unknown as EnvironmentThreadShell;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  harness.writing = false;
  harness.thread = null;
  harness.alert.mockClear();
  harness.invites = "ok";
  harness.remote.mockClear();
  vi.unstubAllGlobals();
});

it("hides invite creation without a guest address and explains what to do", () => {
  harness.invites = "no-guest-address";
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain(
    "Sign in to T3 Connect in Settings › Connections to create invites here. Or paste their invite below.",
  );
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Create invite"),
  ).toBe(false);
});

it("shows the write warning before creating an invite on phone", async () => {
  harness.writing = true;
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain("Source and build files can be changed");
  expect(host.textContent).toContain("trust as collaborators");
  const create = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Create invite",
  )!;
  await act(async () => create.click());
  expect(harness.remote).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ action: "create-invite", folderWrite: true }),
    }),
  );
});

it("waits for the phone confirmation before enabling writing in link settings", async () => {
  harness.writing = true;
  const linkId = CommandId.make("remote-link");
  harness.thread = {
    ...source,
    worktreePath: null,
    threadLinks: [
      {
        id: linkId,
        anchorThreadId: source.id,
        memberIds: [source.id],
        remote: {
          role: "host",
          audience: "other",
          peerName: "Studio",
          peerWorking: false,
          state: "active",
          policy: { folder: "read", incoming: "deliver", showModel: true },
        },
      },
    ],
  };
  act(() =>
    root.render(
      <LinkSettingsSheet
        route={{
          params: {
            environmentId: source.environmentId,
            threadId: source.id,
            linkId,
          },
        }}
      />,
    ),
  );
  const write = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Read and write",
  )!;
  act(() => write.click());
  expect(harness.alert.mock.calls[0]?.[1]).toContain("trust as collaborators");
  expect(harness.remote).not.toHaveBeenCalled();
  await act(async () =>
    harness.alert.mock.calls[0]?.[2]?.find(({ text }) => text === "Allow writing")?.onPress?.(),
  );
  expect(harness.remote).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({ action: "set-policy", folder: "read", folderWrite: true }),
    }),
  );
});

it("says a linked computer is offline in link settings instead of idle", () => {
  const linkId = CommandId.make("remote-link");
  harness.thread = {
    ...source,
    worktreePath: null,
    threadLinks: [
      {
        id: linkId,
        anchorThreadId: source.id,
        memberIds: [source.id],
        remote: {
          role: "host",
          audience: "other",
          peerName: "Studio",
          peerWorking: false,
          offlineSince: "2025-03-04T17:05:00.000Z",
          state: "active",
          policy: { folder: "read", incoming: "deliver", showModel: true },
        },
      },
    ],
  };
  act(() =>
    root.render(
      <LinkSettingsSheet
        route={{
          params: { environmentId: source.environmentId, threadId: source.id, linkId },
        }}
      />,
    ),
  );
  expect(host.textContent).toContain("Offline since Mar 4, 2025");
  expect(host.textContent).not.toContain("Idle");
});

it("shows the T3 Connect line without Create invite on a dialer-only server and keeps paste", () => {
  harness.invites = "no-guest-address";
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain(
    "Sign in to T3 Connect in Settings › Connections to create invites here.",
  );
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Create invite"),
  ).toBe(false);
  expect([...host.querySelectorAll("button")].some((button) => button.textContent === "Link")).toBe(
    true,
  );
});

it("hides invite creation when encryption is required", () => {
  harness.invites = "encryption-required";
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain(
    "Turn off “Only allow encrypted connections from away” on this computer to link with another one.",
  );
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Create invite"),
  ).toBe(false);
});

it("keeps the returned invite only while the sheet is open", async () => {
  act(() => root.render(<RemoteLinkPane source={source} />));
  const create = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Create invite",
  );
  await act(async () => create?.click());
  const inputValues = () => [...host.querySelectorAll("input")].map((input) => input.value);
  expect(inputValues()).toContain("sshcode-link://invite/secret");
  expect(host.textContent).toContain("Expires in 24 hours. Works once.");
  act(() => root.unmount());
  host = document.createElement("div");
  root = createRoot(host);
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(inputValues()).not.toContain("sshcode-link://invite/secret");
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Create invite"),
  ).toBe(true);
});

it("shows the exact paste-success match-code state", async () => {
  act(() => root.render(<RemoteLinkPane source={source} />));
  const input = host.querySelector("input") as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setValue?.call(input, "sshcode-link://invite/other");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const link = [...host.querySelectorAll("button")].find((button) => button.textContent === "Link");
  expect(link?.disabled).toBe(false);
  await act(async () => link?.click());
  expect(harness.remote).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        action: "paste-invite",
        inviteUrl: "sshcode-link://invite/other",
      }),
    }),
  );
  expect(host.textContent).toContain("Waiting for approval. Match code 4821");
  expect(host.textContent).toContain("Tell the other person this code.");
});

it("shows the match code once an older host sends it on the link", async () => {
  harness.remote.mockResolvedValueOnce({ _tag: "Success", value: { linkId: "remote-link" } });
  act(() => root.render(<RemoteLinkPane source={source} />));
  const input = host.querySelector("input") as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setValue?.call(input, "sshcode-link://invite/other");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const link = [...host.querySelectorAll("button")].find((button) => button.textContent === "Link");
  await act(async () => link?.click());
  expect(host.textContent).toContain("Waiting for approval. Match code …");
  const live = {
    ...source,
    threadLinks: [
      {
        id: "remote-link",
        memberIds: [source.id],
        remote: { state: "pending", role: "dialer", peerName: "", matchCode: "7319" },
      },
    ],
  } as unknown as EnvironmentThreadShell;
  act(() => root.render(<RemoteLinkPane source={live} />));
  expect(host.textContent).toContain("Waiting for approval. Match code 7319");
});
