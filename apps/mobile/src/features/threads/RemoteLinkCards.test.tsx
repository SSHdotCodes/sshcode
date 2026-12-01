// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "command-id" }));
vi.mock("../../state/entities", () => ({ useEnvironmentServerConfig: () => null }));
vi.mock("../../state/server", () => ({
  serverEnvironment: { threadLinksRemote: { permissionAtom: () => ({}) } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/AppText", () => ({ AppText: "span", AppTextInput: "input" }));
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

import { RemoteLinkHeldCard, RemoteLinkRequestCard } from "./RemoteLinkCards";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const remote = {
  role: "host" as const,
  audience: "other" as const,
  peerName: "Studio Mac",
  peerModel: "GPT-5.2",
  peerWorking: false,
  peerFolder: { label: "sshcode", access: "read" as const },
  policy: { incoming: "hold" as const, folder: "read" as const, showModel: false },
  state: "pending" as const,
  matchCode: "4821",
};

it("shows the exact request-card facts, match code and Cloudflare warning", () => {
  act(() =>
    root.render(
      <RemoteLinkRequestCard remote={remote} onApprove={() => {}} onDecline={() => {}} />,
    ),
  );
  expect(host.textContent).toContain("Link request");
  expect(host.textContent).toContain("Studio Mac · GPT-5.2");
  expect(host.textContent).toContain("Their folder: “sshcode” (Read)");
  expect(host.textContent).toContain("4821");
  expect(host.textContent).toContain(
    "Compare this code with the other person by phone or message. Links to other computers go through Cloudflare and are not end-to-end encrypted; the code shows the right person pasted your invite, not that nobody can read the traffic.",
  );
  expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
    "Decline",
    "Approve",
  ]);
});

it("shows the write warning on the phone approval card", () => {
  act(() =>
    root.render(
      <RemoteLinkRequestCard
        remote={{ ...remote, policy: { ...remote.policy, folderWrite: true } }}
        onApprove={() => {}}
        onDecline={() => {}}
      />,
    ),
  );
  expect(host.textContent).toContain(
    "blocks hidden files, agent settings, secrets, and ignored files",
  );
  expect(host.textContent).toContain("Source and build files can be changed");
});

it("marks control characters in held text with visibleGuestPrompt and keeps the exact warning", () => {
  act(() =>
    root.render(
      <RemoteLinkHeldCard
        peerName="Studio Mac"
        held={[{ heldId: "h1", text: "safe\u202Ehidden", receivedAt: "2026-11-29T20:00:00Z" }]}
        ended={false}
        onDeliver={() => {}}
        onDiscard={() => {}}
      />,
    ),
  );
  expect(host.textContent).toContain(
    "Message from “Studio Mac” (another computer) is waiting for your review",
  );
  expect(host.textContent).toContain("safe⟦U+202E⟧hidden");
  expect(host.textContent).toContain(
    "Contains hidden control characters (shown as markers). Deliver sends the original text.",
  );
});

it("disables a held card with the exact ended state", () => {
  act(() =>
    root.render(
      <RemoteLinkHeldCard
        peerName="Studio Mac"
        held={[{ heldId: "h1", text: "hello", receivedAt: "2026-11-29T20:00:00Z" }]}
        ended
        onDeliver={() => {}}
        onDiscard={() => {}}
      />,
    ),
  );
  expect(host.textContent).toContain("This link has ended");
  expect([...host.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);
});

it("shows a stale approval failure cleanly with the server's message", () => {
  act(() =>
    root.render(
      <RemoteLinkRequestCard
        remote={remote}
        error="This link request is no longer waiting."
        onApprove={() => {}}
        onDecline={() => {}}
      />,
    ),
  );
  expect(host.textContent).toContain("This link request is no longer waiting.");
  expect(host.textContent).not.toContain("undefined");
});
