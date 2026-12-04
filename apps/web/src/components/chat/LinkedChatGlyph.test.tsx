// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId, type ThreadLinkRemoteShell } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";

vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("~/state/entities", () => ({
  useLinkedThreadShell: () => null,
  useServerConfig: (environmentId: EnvironmentId | null) =>
    environmentId === "mac"
      ? { environment: { capabilities: { threadLinks: true, threadLinksRemote: true } } }
      : null,
}));

import { LinkedChatGlyph } from "./LinkedChatGlyph";

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("chat");

const remote = (state: ThreadLinkRemoteShell["state"]): ThreadLinkRemoteShell => ({
  role: "dialer",
  audience: "own",
  peerName: state === "active" ? "Workstation" : "",
  peerWorking: false,
  policy: { incoming: "deliver", folder: "read", showModel: true },
  state,
});

const threadWith = (state: ThreadLinkRemoteShell["state"]) => {
  const link = {
    id: CommandId.make("remote-link"),
    anchorThreadId: threadId,
    memberIds: [threadId],
    remote: remote(state),
  };
  return makeThreadFixture({
    environmentId,
    id: threadId,
    threadLink: link,
    threadLinks: [link],
  });
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("labels the linked-chat glyph as waiting before approval and linked after approval", () => {
  act(() => root.render(<LinkedChatGlyph thread={threadWith("pending")} />));
  expect(host.querySelector("[role='img']")?.getAttribute("aria-label")).toBe(
    "Waiting for approval on the other computer",
  );

  act(() => root.render(<LinkedChatGlyph thread={threadWith("active")} />));
  expect(host.querySelector("[role='img']")?.getAttribute("aria-label")).toBe(
    "Linked with “Workstation”",
  );
});
