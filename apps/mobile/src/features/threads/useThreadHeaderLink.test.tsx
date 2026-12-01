// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId, type ThreadLinkRemoteShell } from "@t3tools/contracts";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadShellFixture } from "../../test-fixtures";

const harness = vi.hoisted(() => ({
  shells: [] as object[],
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => null,
  useThreadShells: () => harness.shells,
  useEnvironmentServerConfig: () => ({
    environment: { capabilities: { threadLinks: true, threadLinksRemote: true } },
  }),
}));
vi.mock("./useThreadLinkMenu", () => ({
  useThreadLinkMenu: () => ({ items: [], handle: () => false }),
}));

import { useThreadHeaderLink } from "./useThreadHeaderLink";

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("chat");
const linkId = CommandId.make("remote-link");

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
    id: linkId,
    anchorThreadId: threadId,
    memberIds: [threadId],
    remote: remote(state),
  };
  return makeThreadShellFixture({
    environmentId,
    id: threadId,
    threadLink: link,
    threadLinks: [link],
  });
};

let host: HTMLDivElement;
let root: Root;
let line: string | null = null;

function Probe({ state }: { readonly state: ThreadLinkRemoteShell["state"] }) {
  const linked = useThreadHeaderLink(threadWith(state));
  useEffect(() => {
    line = linked.linkLine;
  }, [linked.linkLine]);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  line = null;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  harness.shells = [];
  vi.unstubAllGlobals();
});

it("labels the phone row as waiting before approval and linked after approval", () => {
  act(() => root.render(<Probe state="pending" />));
  expect(line).toBe("Waiting for approval on the other computer");

  act(() => root.render(<Probe state="active" />));
  expect(line).toBe("Linked with “Workstation” · another computer · Their folder: Not shared");
});
