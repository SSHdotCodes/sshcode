// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  guestSharing: true as boolean | undefined,
  invites: "ok" as "ok" | "no-guest-address" | "encryption-required" | undefined,
  remote: vi.fn(async (value: { input: { action: string } }) => ({
    _tag: "Success" as const,
    value:
      value.input.action === "create-invite"
        ? {
            linkId: "remote-link",
            inviteUrl: "sshcode-link://invite/secret",
            inviteExpiresAt: "2026-11-30T20:00:00Z",
          }
        : value.input.action === "paste-invite"
          ? { matchCode: "4821" }
          : {},
  })),
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: "success" },
}));
vi.mock("react-native", () => ({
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
  useEnvironmentServerConfig: () => ({
    environment: {
      capabilities: {
        ...(harness.guestSharing === undefined ? {} : { guestSharing: harness.guestSharing }),
        threadLinksRemote: true,
        ...(harness.invites === undefined ? {} : { threadLinksRemoteInvites: harness.invites }),
      },
    },
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    threadLinksRemote: { permissionAtom: () => ({}), tag: "remote" },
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

const source = {
  environmentId: EnvironmentId.make("mac"),
  id: ThreadId.make("chat"),
} as never;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  harness.guestSharing = true;
  harness.invites = "ok";
  harness.remote.mockClear();
  vi.unstubAllGlobals();
});

it("hides invite creation without a guest address and explains what to do", () => {
  harness.invites = "no-guest-address";
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain(
    "This computer has no guest address, so it cannot create invites. Create the invite on the other computer and paste it here, or set up a guest address in Settings › Connections.",
  );
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Create invite"),
  ).toBe(false);
});

it("shows the public-address line without Create invite on a dialer-only server and keeps paste", () => {
  harness.guestSharing = undefined;
  harness.invites = "no-guest-address";
  act(() => root.render(<RemoteLinkPane source={source} />));
  expect(host.textContent).toContain("To invite someone, use a computer with a public address.");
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
    'Turn off "require end-to-end encryption" to link with another computer.',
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
