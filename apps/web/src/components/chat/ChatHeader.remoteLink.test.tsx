// @vitest-environment jsdom
import { CommandId, EnvironmentId, ThreadId, type ThreadLinkRemoteShell } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";

const harness = vi.hoisted(() => ({
  thread: null as ReturnType<typeof import("../../test-fixtures").makeThreadFixture> | null,
  openMenu: vi.fn(),
}));

vi.mock("~/hooks/usePrivacyMode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
  usePrivacyMode: () => false,
}));
vi.mock("~/hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: () => ({ openMenu: harness.openMenu, closeMenu: () => {} }),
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
vi.mock("./RemoteLinkSettingsDialog", () => ({
  RemoteLinkSettingsDialog: (props: { readonly linkId: string | null; readonly open: boolean }) =>
    props.open ? <p>{`Settings of ${props.linkId}`}</p> : null,
}));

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

it("says since which day a linked computer is away, and that an ended link is over", () => {
  const show = (state: ThreadLinkRemoteShell["state"], change: Partial<ThreadLinkRemoteShell>) => {
    const link = {
      id: linkId,
      anchorThreadId: threadId,
      memberIds: [threadId],
      remote: { ...remote(state), peerName: "Workstation", ...change },
    };
    harness.thread = makeThreadFixture({
      environmentId,
      id: threadId,
      threadLink: link,
      threadLinks: [link],
    });
    render();
  };
  show("active", { offlineSince: "2025-03-04T17:05:00.000Z" });
  expect(host.textContent).toMatch(/“Workstation” · offline since \d+\/\d+\/\d+ /u);

  show("ended", { endedReason: "peer-unlinked" });
  expect(host.textContent).toContain("Link with “Workstation” ended");
  expect(host.textContent).not.toContain("Linked with");
});

it("names the new link of a chat whose earlier link ended", () => {
  // Bug covered: linking again after a link ended or an invite expired said "2 linked chats" from
  // then on, hid that the computer was offline, and did nothing when clicked.
  const link = (id: string, change: Partial<ThreadLinkRemoteShell>) => ({
    id: CommandId.make(id),
    anchorThreadId: threadId,
    memberIds: [threadId],
    remote: { ...remote("active"), ...change },
  });
  const links = [
    link("over", { state: "ended", endedReason: "expired" }),
    link("new", { peerName: "Studio" }),
  ];
  harness.thread = makeThreadFixture({
    environmentId,
    id: threadId,
    threadLink: links[0]!,
    threadLinks: links,
  });
  render();
  expect(host.textContent).toContain("Linked with “Studio” · another computer");
  expect(host.textContent).not.toContain("2 linked chats");
});

it("opens the link's settings from the header", () => {
  // Bug covered: only the Discord look placed the dialog, so in the normal one the header's link
  // line and the title menu's "Link settings…" did nothing.
  harness.thread = threadWith("active");
  render();
  const line = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Linked with “Workstation”"),
  );
  act(() => line!.click());
  expect(host.textContent).toContain("Settings of remote-link");

  // With several links the line opens the chat's menu, which lists them.
  const [link] = harness.thread.threadLinks!;
  harness.thread = {
    ...harness.thread,
    threadLinks: [link!, { ...link!, id: CommandId.make("other") }],
  };
  render();
  const several = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "2 linked chats",
  );
  act(() => several!.click());
  expect(harness.openMenu).toHaveBeenCalledOnce();
});

it("never names a linked chat “null” while its row has not come yet", () => {
  const links = ["first", "second"].map((peer) => ({
    id: CommandId.make(`link-${peer}`),
    anchorThreadId: threadId,
    memberIds: [threadId, ThreadId.make(peer)],
  }));
  harness.thread = makeThreadFixture({
    environmentId,
    id: threadId,
    threadLink: links[0]!,
    threadLinks: links,
  });
  render();
  const line = [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "2 linked chats",
  );
  expect(line?.getAttribute("aria-label")).toBe("2 linked chats");
});
