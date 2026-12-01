// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId, type ThreadLinkRemoteShell } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";

const harness = vi.hoisted(() => ({
  thread: null as object | null,
}));

vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
  usePrivacyMode: () => false,
}));
vi.mock("~/hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: () => ({ openMenu: () => {}, closeMenu: () => {} }),
}));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => vi.fn(),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => {} }));
vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironment: () => null,
}));
vi.mock("../../state/entities", () => ({
  useThreadShell: () => harness.thread,
  useLinkSourceShell: () => null,
  useLinkedThreadShell: () => null,
  useServerConfigs: () =>
    new Map([
      ["local", { environment: { capabilities: { threadLinks: true, threadLinksRemote: true } } }],
    ]),
}));
vi.mock("../../hooks/useOpenChatBeside", () => ({ useOpenChatBeside: () => async () => {} }));
vi.mock("../../hooks/useTheme", () => ({ useUiMode: () => ["default"] }));
vi.mock("../../hooks/useLocalStorage", () => ({ useLocalStorage: () => [false, () => {}] }));
vi.mock("../../hooks/useMediaQuery", () => ({ useMediaQuery: () => false }));
vi.mock("../../hooks/useSettings", () => ({ useClientSettings: () => undefined }));
vi.mock("../discord/DiscordMemberList", () => ({ DiscordMemberList: () => null }));
vi.mock("../discord/CasualVoiceControl", () => ({ CasualVoiceControl: () => null }));
vi.mock("../computer-use/ComputerUseStatus", () => ({ ComputerUseStatus: () => null }));
vi.mock("../workflows/WorkflowRunCrumb", () => ({ WorkflowRunCrumb: () => null }));
vi.mock("./PinnedMessagesControl", () => ({ PinnedMessagesControl: () => null }));
vi.mock("./RemoteLinkSettingsDialog", () => ({ RemoteLinkSettingsDialog: () => null }));

import { ChatHeader } from "./ChatHeader";

const environmentId = EnvironmentId.make("local");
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
  return makeThreadFixture({
    environmentId,
    id: threadId,
    threadLink: link,
    threadLinks: [link],
  });
};

let host: HTMLDivElement;
let root: Root;

const render = () =>
  act(() =>
    root.render(
      <ChatHeader
        activeThreadEnvironmentId={environmentId}
        activeThreadId={threadId}
        activeThreadTitle="Chat"
        isServerThread
        activeProject={null}
        parentThreadLink={null}
        onOpenThread={() => {}}
        onNewThreadInProject={() => {}}
        rightPanelOpen={false}
        sideChatControlShown={false}
      />,
    ),
  );

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  harness.thread = null;
  vi.unstubAllGlobals();
});

it("labels the chat's pasted remote link as waiting before approval and linked after approval", () => {
  harness.thread = threadWith("pending");
  render();
  expect(host.textContent).toContain("Waiting for approval on the other computer");
  expect(host.textContent).not.toContain("Linked with “The other computer” · another computer");

  harness.thread = threadWith("active");
  render();
  expect(host.textContent).toContain("Linked with “Workstation” · another computer");
});
