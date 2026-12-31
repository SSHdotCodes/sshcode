// @vitest-environment jsdom
import { __setClientSettingsForTests, persistClientSettingsPatch } from "../../hooks/useSettings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

const state = vi.hoisted(() => ({
  invites: undefined as "ok" | "no-guest-address" | "encryption-required" | undefined,
  writing: false,
  command: vi.fn<(input: unknown) => Promise<unknown>>(),
}));

vi.mock("~/state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      [
        "mac",
        {
          environment: {
            capabilities: {
              threadLinksRemoteInvites: state.invites,
              threadLinksWrite: state.writing,
            },
          },
        },
      ],
    ]),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.command }));
vi.mock("~/hooks/useCopyToClipboard", () => ({ writeTextToClipboard: vi.fn() }));

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { RemoteLinkPane } from "./RemoteLinkPane";

const source = {
  id: ThreadId.make("source"),
  environmentId: EnvironmentId.make("mac"),
} as unknown as EnvironmentThreadShell;

let container: HTMLDivElement;
let root: Root;

function render(chat = source) {
  act(() => root.render(<RemoteLinkPane source={chat} />));
}
function button(name: string) {
  const result = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.invites = "ok";
  state.writing = false;
  state.command.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each([
  [
    "no-guest-address",
    "Sign in to T3 Connect in Settings › Connections to create invites here. Or paste their invite below.",
  ],
  [
    "encryption-required",
    "Turn off “Only allow encrypted connections from away” on this computer to link with another one.",
  ],
] as const)(
  "offers no invite while the server says %s, says why, and keeps paste",
  (invites, line) => {
    state.invites = invites;
    render();
    expect(container.textContent).toContain("Invite the other computer");
    expect(container.textContent).not.toContain("Create invite");
    expect(container.textContent).toContain(line);
    expect(button("Link")).toBeDefined();
  },
);

it("shows the public-address line without Create invite on a dialer-only server and keeps paste", () => {
  state.invites = "no-guest-address";
  render();
  expect(container.textContent).toContain("Invite the other computer");
  expect(container.textContent).not.toContain("Create invite");
  expect(container.textContent).toContain(
    "Sign in to T3 Connect in Settings › Connections to create invites here. Or paste their invite below.",
  );
  expect(button("Link")).toBeDefined();
});

it("withdraws an open QR and masks a live invitation while Copy still uses its real link", async () => {
  const inviteUrl = "https://share.example.test/link#secret";
  state.command.mockResolvedValue(
    AsyncResult.success({ linkId: CommandId.make("invitation"), inviteUrl }),
  );
  render();
  await act(async () => button("Create invite").click());
  const link = () => container.querySelector<HTMLInputElement>("input[readonly]")!;
  expect(link().value).toBe(inviteUrl);
  act(() => button("Show QR").click());
  expect(container.querySelector("svg")).not.toBeNull();
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(link().value).toMatch(/^Site \w+$/);
  expect(container.querySelector("svg")).toBeNull();
  await act(async () => button("Copy").click());
  expect(writeTextToClipboard).toHaveBeenCalledWith(inviteUrl, "invite link");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );
  expect(link().value).toBe(inviteUrl);
});

it("creates an invite, keeps the one-time link only while mounted, and loses it when closed", async () => {
  state.command.mockResolvedValue(
    AsyncResult.success({
      linkId: CommandId.make("link-1"),
      inviteUrl: "https://share.example.test/link#secret",
      inviteExpiresAt: "2026-11-30T12:00:00.000Z",
    }),
  );
  render();
  await act(async () => button("Create invite").click());
  expect(state.command).toHaveBeenCalledExactlyOnceWith({
    environmentId: source.environmentId,
    input: expect.objectContaining({
      action: "create-invite",
      threadId: source.id,
      audience: "own",
    }),
  });
  expect(
    (container.querySelector('input[aria-label="Invite link"]') as HTMLInputElement).value,
  ).toBe("https://share.example.test/link#secret");
  expect(container.textContent).toContain("Expires in 24 hours. Works once.");

  act(() => root.unmount());
  container.remove();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  render();
  expect(container.textContent).not.toContain("https://share.example.test/link#secret");
  expect(button("Create invite")).toBeDefined();
});

it("stops waiting once the other side approved a pasted invite, or used the one made here", async () => {
  const chatWith = (state: "pending" | "active", role: "host" | "dialer") =>
    ({
      ...source,
      threadLinks: [
        { id: "link-1", memberIds: [source.id], remote: { state, role, peerName: "Studio" } },
      ],
    }) as unknown as EnvironmentThreadShell;
  state.command.mockResolvedValue(
    AsyncResult.success({
      linkId: CommandId.make("link-1"),
      inviteUrl: "https://share.example.test/link#secret",
      matchCode: "4821",
    }),
  );
  render();
  const input = container.querySelector<HTMLInputElement>('input[placeholder="Invite link"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "x");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Link").click());
  render(chatWith("pending", "dialer"));
  expect(container.textContent).toContain("Waiting for approval. Match code 4821");
  render(chatWith("active", "dialer"));
  expect(container.textContent).not.toContain("Waiting for approval");
  expect(container.textContent).toContain("Linked with “Studio”");
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: true }, async () => {}),
  );
  expect(container.textContent).not.toContain("Studio");
  expect(container.textContent).toMatch(/Linked with “Chat \w+”/);
  await act(async () =>
    persistClientSettingsPatch({ screenRecordingPrivacy: false }, async () => {}),
  );

  await act(async () => button("Create invite").click());
  render(chatWith("pending", "host"));
  expect(container.querySelector("input[readonly]")).toBeNull();
  expect(container.textContent).toContain("Approve the request in this chat");
});

it("shows the write warning before creating an invite in the shared Mac and web renderer", async () => {
  state.writing = true;
  state.command.mockResolvedValue(AsyncResult.success({}));
  render();
  expect(container.textContent).toContain("your folder can be read and changed");
  expect(container.textContent).toContain("Source and build files can be changed");
  expect(container.textContent).toContain("you or your agent install, build, test, or commit");
  expect(container.textContent).toContain("trust as collaborators");
  await act(async () => button("Create invite").click());
  expect(state.command).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ action: "create-invite", folderWrite: true }),
    }),
  );
});

it.each([
  [
    "no-guest-address",
    "To create invites here, sign in to T3 Connect in Settings › Connections. Or paste their invite.",
  ],
  [
    "encryption-required",
    "Turn off “Only allow encrypted connections from away” on this computer to link with another one.",
  ],
  ["invite-invalid", "This is not a valid SSHCode link invite, or it has expired."],
  ["peer-too-old", "The other SSHCode is too old for linking."],
  ["link-limit", "This chat already has four links."],
] as const)("shows the exact error copy for %s", async (reason, text) => {
  const failure = Object.assign(new Error("server words"), { reason });
  state.command.mockResolvedValue(AsyncResult.failure(Cause.fail(failure)));
  render();
  const input = container.querySelector('input[placeholder="Invite link"]') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "https://share.example.test/link#bad",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button("Link").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(text);
});
