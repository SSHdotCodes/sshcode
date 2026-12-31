// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { CommandId, EnvironmentId, ThreadId, type ThreadLinkRemoteShell } from "@t3tools/contracts";

const state = vi.hoisted(() => ({
  command: vi.fn<(input: unknown) => Promise<unknown>>(),
  thread: null as object | null,
  configs: new Map<string, unknown>(),
  connected: ["mac"],
  namesHidden: false,
}));

vi.mock("~/hooks/usePrivacyMode", async (original) => {
  const { privacyLabel } = await import("@t3tools/client-runtime/privacy");
  return {
    ...(await original<object>()),
    ...(await import("~/test/namesShown")),
    usePrivacyLabel:
      () =>
      (...name: [Parameters<typeof privacyLabel>[1], string, string]) =>
        privacyLabel(state.namesHidden, ...name),
  };
});
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.command }));
vi.mock("~/state/entities", () => ({
  useThreadShell: () => state.thread,
  useServerConfigs: () => state.configs,
}));
vi.mock("~/state/environments", async (original) => ({
  ...(await original<object>()),
  useConnectedEnvironmentIds: () => state.connected,
}));
vi.mock("../ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: ReactNode;
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <select value={value} onChange={(event) => onValueChange(event.currentTarget.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectPopup: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => (
    <option value={value}>{children}</option>
  ),
}));

import {
  RemoteLinkHeldMessageCard,
  RemoteLinkRequestCard,
  RemoteLinkComposerCards,
} from "./RemoteLinkCards";
import { RemoteLinkSettingsDialog } from "./RemoteLinkSettingsDialog";

const environmentId = EnvironmentId.make("mac");
const threadId = ThreadId.make("chat");
const linkId = CommandId.make("remote-link");
const remote = (overrides: Partial<ThreadLinkRemoteShell> = {}): ThreadLinkRemoteShell => ({
  role: "host",
  audience: "other",
  peerName: "Studio",
  peerModel: "GPT-5",
  peerWorking: false,
  peerFolder: { label: "paper-plans", access: "read" },
  policy: { incoming: "hold", folder: "read", showModel: false },
  state: "pending",
  matchCode: "4821",
  ...overrides,
});

function shellLink(id: string, value: ThreadLinkRemoteShell) {
  return {
    id: CommandId.make(id),
    anchorThreadId: threadId,
    memberIds: [threadId],
    remote: value,
  };
}

function listHeldResult(held: ReadonlyArray<{ heldId: string; text: string; receivedAt: string }>) {
  return Promise.resolve(AsyncResult.success({ held }));
}

let container: HTMLDivElement;
let root: Root;

function button(parent: ParentNode, name: string) {
  const result = [...parent.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === name,
  );
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.command.mockReset();
  state.thread = null;
  state.connected = ["mac"];
  state.namesHidden = false;
  state.configs = new Map([
    [
      environmentId,
      { environment: { capabilities: { threadLinks: true, threadLinksRemote: true } } },
    ],
  ]);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("shows the approval warning and match code exactly before approval", () => {
  // Attack covered: the host must compare the code and understand Cloudflare can read stage-1 traffic.
  act(() =>
    root.render(
      <RemoteLinkRequestCard
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        remote={remote()}
      />,
    ),
  );
  expect(container.textContent).toContain("Link request");
  expect(container.textContent).toContain("Studio · GPT-5");
  expect(container.textContent).toContain("Their folder: “paper-plans” (Read)");
  expect(container.textContent).toContain("4 8 2 1");
  expect(container.textContent).toContain(
    "Compare this code with the other person by phone or message. Links to other computers go through Cloudflare and are not end-to-end encrypted; the code shows the right person pasted your invite, not that nobody can read the traffic.",
  );
});

it("keeps a stale approve refusal visible instead of reviving the request", async () => {
  // Bug covered: approve after decline is stale; the server refusal must be shown without dispatching
  // or clearing the card.
  state.command.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Approval is stale."))));
  act(() =>
    root.render(
      <RemoteLinkRequestCard
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        remote={remote()}
      />,
    ),
  );
  await act(async () => button(container, "Approve").click());
  expect(state.command).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: expect.objectContaining({ action: "approve", threadId, linkId }),
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Approval is stale.");
  expect(container.querySelector("[data-remote-link-request]")).not.toBeNull();
});

it("shows the write warning before approval and acknowledges the grant", async () => {
  state.command.mockResolvedValue(AsyncResult.success({}));
  const request = remote();
  act(() =>
    root.render(
      <RemoteLinkRequestCard
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        remote={{ ...request, policy: { ...request.policy, folderWrite: true } }}
      />,
    ),
  );
  expect(container.textContent).toContain(
    "blocks hidden files, agent settings, secrets, and ignored files",
  );
  expect(container.textContent).toContain("Source and build files can be changed");
  await act(async () => button(container, "Approve").click());
  expect(state.command).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({ action: "approve", folderWrite: true }),
    }),
  );
});

it("keeps the peer folder private in link settings", () => {
  state.namesHidden = true;
  state.configs.set(environmentId, { environment: { capabilities: { threadLinksWrite: true } } });
  state.thread = { id: threadId, threadLinks: [shellLink(linkId, remote({ state: "active" }))] };
  state.command.mockResolvedValue(AsyncResult.success({}));
  act(() =>
    root.render(
      <RemoteLinkSettingsDialog
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        open
        onOpenChange={() => {}}
      />,
    ),
  );
  expect(document.body.textContent).not.toContain("paper-plans");
  expect(document.body.textContent).toMatch(/Folder \w+/);
});

it("requires a separate confirmation when settings raises a link to Read and write", async () => {
  state.configs.set(environmentId, { environment: { capabilities: { threadLinksWrite: true } } });
  state.thread = { id: threadId, threadLinks: [shellLink(linkId, remote({ state: "active" }))] };
  state.command.mockResolvedValue(AsyncResult.success({}));
  act(() =>
    root.render(
      <RemoteLinkSettingsDialog
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        open
        onOpenChange={() => {}}
      />,
    ),
  );
  const folder = [...document.querySelectorAll("select")].find((select) =>
    select.textContent?.includes("Read and write"),
  )!;
  const selectWrite = () =>
    act(() => {
      folder.value = "write";
      folder.dispatchEvent(new Event("change", { bubbles: true }));
    });
  selectWrite();
  expect(document.body.textContent).toContain("trust as collaborators");
  expect(state.command).not.toHaveBeenCalled();
  act(() => button(document, "Cancel").click());
  expect(state.command).not.toHaveBeenCalled();
  selectWrite();
  await act(async () => button(document, "Allow writing").click());
  expect(state.command).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({ action: "set-policy", folder: "read", folderWrite: true }),
    }),
  );
});

it("keeps a vanished pending request visible in its disabled ended state", () => {
  // Bug covered: unlinking removes the live shell entry before the owner can read the ended card;
  // the last pending request must remain visible but cannot be approved.
  const remoteLink = shellLink("remote-link", remote());
  state.thread = { id: threadId, threadLink: remoteLink, threadLinks: [remoteLink] };
  act(() => root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} />));
  expect(container.querySelector("[data-remote-link-request]")).not.toBeNull();

  state.thread = {};
  act(() => root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} />));
  expect(container.querySelector("[data-remote-link-request]")).not.toBeNull();
  expect(container.textContent).toContain("This link has ended");
  expect((button(container, "Approve") as HTMLButtonElement).disabled).toBe(true);
  expect((button(container, "Decline") as HTMLButtonElement).disabled).toBe(true);
});

it("takes a request's card away once it was declined here", async () => {
  const remoteLink = shellLink("remote-link", remote());
  state.thread = { id: threadId, threadLink: remoteLink, threadLinks: [remoteLink] };
  state.command.mockResolvedValue(AsyncResult.success({}));
  const render = () =>
    root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} />);
  act(render);
  await act(async () => button(container, "Decline").click());
  state.thread = {};
  act(render);
  expect(container.querySelector("[data-remote-link-request]")).toBeNull();
});

it("keeps the last card's buttons clear of the message box", () => {
  // Bug covered: the strip already tucks its last piece under the composer. The cards tucked
  // themselves in a second time, so the lower part of Approve and Decline could not be clicked.
  const remoteLink = shellLink("remote-link", remote());
  state.thread = { id: threadId, threadLink: remoteLink, threadLinks: [remoteLink] };
  act(() => root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} />));
  expect(container.querySelector("[data-remote-link-composer-stack]")?.className).toContain(
    "last:mb-0",
  );
});

it("orders held cards oldest first and expands only the newest two", async () => {
  // Design covered: review cards accumulate above the composer without turning into an unbounded stack.
  const heldLink = shellLink(
    "held-link",
    remote({ state: "active", matchCode: undefined, heldCount: 3 }),
  );
  state.thread = { id: threadId, threadLinks: [heldLink] };
  state.command.mockImplementation((input) => {
    const action = (input as { input?: { action?: string } }).input?.action;
    if (action !== "list-held") return Promise.resolve(AsyncResult.success({}));
    return listHeldResult([
      { heldId: "newest", text: "third message", receivedAt: "2026-11-29T12:02:00.000Z" },
      { heldId: "oldest", text: "first message", receivedAt: "2026-11-29T12:00:00.000Z" },
      { heldId: "middle", text: "second message", receivedAt: "2026-11-29T12:01:00.000Z" },
    ]);
  });
  await act(async () =>
    root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} />),
  );
  await act(async () => {});

  const cards = [...container.querySelectorAll("[data-remote-link-composer-card]")];
  expect(cards).toHaveLength(3);
  expect(cards.map((card) => card.textContent)).toEqual([
    expect.stringContaining("Message from “Studio” to review"),
    expect.stringContaining("second message"),
    expect.stringContaining("third message"),
  ]);
  expect(cards[0]?.querySelector("section")).toBeNull();
  expect(cards[1]?.querySelector("section")).not.toBeNull();
  expect(cards[2]?.querySelector("section")).not.toBeNull();
  expect(container.querySelector("[data-remote-link-composer-stack]")?.className).toContain(
    "max-h-[50vh]",
  );
  expect(container.querySelector("[data-remote-link-composer-stack]")?.className).toContain(
    "gap-2",
  );
  expect(
    [...container.querySelectorAll("[data-remote-link-composer-card]")].every(
      (card) => card.querySelector("[data-composer-banner-surface]") !== null,
    ),
  ).toBe(true);
  expect(cards[0]?.querySelector("[data-composer-banner-surface=floating]")).not.toBeNull();
  expect(cards[2]?.querySelector("[data-composer-banner-surface=attached]")).not.toBeNull();
  expect(cards[0]?.querySelector("svg")).not.toBeNull();

  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Expand Message from “Studio” to review"]',
      )
      ?.click(),
  );
  expect(container.textContent).toContain("first message");
});

it("marks hidden control characters in a held message and sends only its held id", async () => {
  // Attack covered: bidi/control characters in peer text must be visible for review and must not be
  // rewritten before delivery.
  state.command.mockResolvedValue(AsyncResult.success({ linkId }));
  act(() =>
    root.render(
      <RemoteLinkHeldMessageCard
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        remote={remote({ state: "active" })}
        held={{
          heldId: "held-1",
          text: "please check \u202Ethis file",
          receivedAt: "2026-11-29T12:00:00.000Z",
        }}
      />,
    ),
  );
  expect(container.textContent).toContain(
    "Message from “Studio” (another computer) is waiting for your review",
  );
  expect(container.textContent).toContain("please check ⟦U+202E⟧this file");
  await act(async () => button(container, "Deliver").click());
  expect(state.command).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: expect.objectContaining({ action: "deliver-held", heldId: "held-1", linkId }),
  });
});

it("disables a held card with the ended copy once the link has ended", () => {
  // Bug covered: unlinking makes the card stale; the owner cannot accidentally deliver text afterward.
  act(() =>
    root.render(
      <RemoteLinkHeldMessageCard
        environmentId={environmentId}
        threadId={threadId}
        linkId={linkId}
        remote={remote({ state: "ended", endedReason: "peer-unlinked" })}
        held={{ heldId: "held-1", text: "hello", receivedAt: "2026-11-29T12:00:00.000Z" }}
      />,
    ),
  );
  expect(container.textContent).toContain("This link has ended");
  expect((button(container, "Deliver") as HTMLButtonElement).disabled).toBe(true);
  expect((button(container, "Discard") as HTMLButtonElement).disabled).toBe(true);
});

const heldThread = (heldCount: number, updatedAt: string) => ({
  id: threadId,
  updatedAt,
  threadLinks: [
    shellLink("held-link", remote({ state: "active", matchCode: undefined, heldCount })),
  ],
});
const showCards = () =>
  act(async () =>
    root.render(<RemoteLinkComposerCards threadRef={{ environmentId, threadId }} key="cards" />),
  );
const waitingMessage = {
  heldId: "one",
  text: "please look at this",
  receivedAt: "2026-11-29T12:00:00.000Z",
};

it("shows a held message although the chat changes faster than its computer answers", async () => {
  const answers: Array<() => void> = [];
  state.command.mockImplementation(
    (input) =>
      new Promise((resolve) => {
        const held = (input as { input: { action?: string } }).input.action === "list-held";
        answers.push(() =>
          resolve(AsyncResult.success(held ? { held: [waitingMessage] } : { offers: [] })),
        );
      }),
  );
  // An agent at work: each change reaches the window before the last answer does.
  for (let second = 0; second < 6; second++) {
    state.thread = heldThread(1, `2026-11-29T12:00:0${second}.000Z`);
    await showCards();
    if (second > 1) await act(async () => answers.shift()?.());
  }
  expect(container.textContent).toContain("please look at this");
});

it("keeps a held message on screen when reading the held ones again fails", async () => {
  let fails = false;
  state.command.mockImplementation((input) => {
    if ((input as { input: { action?: string } }).input.action !== "list-held")
      return Promise.resolve(AsyncResult.success({ offers: [] }));
    return fails
      ? Promise.resolve(AsyncResult.failure(Cause.fail(new Error("Not connected."))))
      : listHeldResult([waitingMessage]);
  });
  state.thread = heldThread(1, "2026-11-29T12:00:00.000Z");
  await showCards();
  expect(container.textContent).toContain("please look at this");
  fails = true;
  state.thread = heldThread(1, "2026-11-29T12:00:01.000Z");
  await showCards();
  expect(container.textContent).toContain("please look at this");
});

it("does not bring a delivered message back while the next one is still being read", async () => {
  const held = [waitingMessage];
  state.command.mockImplementation((input) =>
    (input as { input: { action?: string } }).input.action === "list-held"
      ? listHeldResult(held)
      : Promise.resolve(AsyncResult.success({ offers: [] })),
  );
  state.thread = heldThread(1, "2026-11-29T12:00:00.000Z");
  await showCards();
  expect(container.textContent).toContain("please look at this");
  // Delivered: none waits. Then the next one comes over a slow line.
  state.thread = heldThread(0, "2026-11-29T12:00:01.000Z");
  await showCards();
  expect(container.textContent).toBe("");
  const next = { ...waitingMessage, heldId: "two", text: "a second one" };
  let answer = () => {};
  state.command.mockImplementation((input) =>
    (input as { input: { action?: string } }).input.action === "list-held"
      ? new Promise((resolve) => (answer = () => resolve(AsyncResult.success({ held: [next] }))))
      : Promise.resolve(AsyncResult.success({ offers: [] })),
  );
  state.thread = heldThread(1, "2026-11-29T12:00:02.000Z");
  await showCards();
  expect(container.textContent).not.toContain("please look at this");
  await act(async () => answer());
  expect(container.textContent).toContain("a second one");
});

it("reads the held messages once their computer is back, in a chat where nothing else happens", async () => {
  state.command.mockResolvedValue(AsyncResult.failure(Cause.fail(new Error("Not connected."))));
  state.connected = [];
  state.thread = heldThread(1, "2026-11-29T12:00:00.000Z");
  await showCards();
  expect(container.textContent).toBe("");
  state.command.mockImplementation(() => listHeldResult([waitingMessage]));
  state.connected = ["mac"];
  await showCards();
  expect(container.textContent).toContain("please look at this");
});

it("shows who asks on cards that need an answer during screen recording privacy", async () => {
  state.command.mockImplementation(() => listHeldResult([waitingMessage]));
  state.thread = {
    ...heldThread(1, "2026-11-29T12:00:00.000Z"),
    threadLinks: [
      ...heldThread(1, "").threadLinks,
      shellLink("request-link", remote({ policy: { ...remote().policy, folderWrite: true } })),
    ],
  };
  const said = () =>
    container.innerHTML +
    [...container.querySelectorAll("button")].map((each) => each.ariaLabel).join();
  const names = ["Studio", "paper-plans"];
  await showCards();
  const expand = () =>
    act(async () => container.querySelector<HTMLElement>('[aria-label^="Expand"]')?.click());
  let shown = said();
  await expand();
  shown += said();
  expect(names.filter((name) => !shown.includes(name))).toEqual([]);

  state.namesHidden = true;
  await showCards();
  shown = said();
  await expand();
  shown += said();
  expect(names.filter((name) => !shown.includes(name))).toEqual([]);
  expect(shown).toContain("4 8 2 1");
  expect(shown).toContain("please look at this");
});

it.each(["Deliver", "Discard"])(
  "takes a card away once %s was pressed, before the line has read what still waits",
  async (answer) => {
    let answered = false;
    state.command.mockImplementation((input) => {
      const { action } = (input as { input: { action?: string } }).input;
      if (action === "deliver-held" || action === "discard-held") {
        answered = true;
        return Promise.resolve(AsyncResult.success({}));
      }
      if (answered) return new Promise(() => {});
      return listHeldResult([
        waitingMessage,
        { ...waitingMessage, heldId: "two", text: "and this" },
      ]);
    });
    state.thread = heldThread(2, "2026-11-29T12:00:00.000Z");
    await showCards();
    const card = [...container.querySelectorAll("[data-remote-link-composer-card]")].find((each) =>
      each.textContent?.includes("please look at this"),
    )!;
    await act(async () => card.querySelector<HTMLElement>("[aria-label^=Expand]")?.click());
    await act(async () => button(card, answer).click());
    expect(container.textContent).not.toContain("please look at this");
    expect(container.textContent).toContain("and this");
  },
);
