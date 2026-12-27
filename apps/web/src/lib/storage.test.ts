import "../test/keepContracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it("keeps the app usable when storage is full", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const localStorage = createMemoryStorage();
  localStorage.setItem = () => {
    throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
  };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  const { useSplitChatStore } = await import("../splitChatStore");
  const { useRecoveredQueuedEdits } = await import("../components/chat/recoveredQueuedEdits");

  const ratio = useSplitChatStore.getState().setRatio;
  expect(() => ratio(0.4)).not.toThrow();
  const put = useRecoveredQueuedEdits.getState().put;
  expect(() => put({ draftId: "draft" } as Parameters<typeof put>[0])).not.toThrow();
  expect(useRecoveredQueuedEdits.getState().entries).toHaveProperty("draft");
});

it("has the desktop app write typed text to disk soon, but not at every pause", async () => {
  vi.useFakeTimers();
  try {
    const localStorage = createMemoryStorage();
    const writeLocalStorage = vi.fn(async () => {});
    vi.stubGlobal("localStorage", localStorage);
    vi.stubGlobal(
      "window",
      Object.assign(new EventTarget(), { localStorage, desktopBridge: { writeLocalStorage } }),
    );
    const { DraftId, useComposerDraftStore } = await import("../composerDraftStore");
    const type = (text: string) =>
      useComposerDraftStore.getState().setPrompt(DraftId.make("typing"), text);
    type("first");
    await vi.advanceTimersByTimeAsync(300);
    expect(writeLocalStorage).toHaveBeenCalledTimes(1);
    for (const text of ["second", "third", "fourth"]) {
      type(text);
      await vi.advanceTimersByTimeAsync(400);
    }
    expect(writeLocalStorage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writeLocalStorage).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the panels of a chat that another browser tab opened", async () => {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  const openTab = async () => {
    vi.resetModules();
    const { useRightPanelStore } = await import("../rightPanelStore");
    const { useDiffPanelStore } = await import("../diffPanelStore");
    const { useTerminalUiStateStore } = await import("../terminalUiStateStore");
    return {
      panels: useRightPanelStore,
      diffs: useDiffPanelStore,
      terminals: useTerminalUiStateStore,
    };
  };
  const chat = (id: string) => scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make(id));
  const arrange = (tab: Awaited<ReturnType<typeof openTab>>, id: string) => {
    tab.panels.getState().open(chat(id), "files");
    tab.diffs.getState().selectBranchBaseRef(chat(id), "main");
    tab.terminals.getState().setTerminalHeight(chat(id), 444);
  };
  const saved = async () => {
    const tab = await openTab();
    return [
      tab.panels.getState().byThreadKey,
      tab.diffs.getState().branchBaseRefByThreadKey,
      tab.terminals.getState().terminalUiStateByThreadKey,
    ].map((records) => Object.keys(records).toSorted());
  };
  const keys = (...ids: string[]) => ids.map((id) => scopedThreadKey(chat(id)));

  const one = await openTab();
  const two = await openTab();
  arrange(one, "first");
  arrange(two, "second");
  arrange(one, "third");
  expect(await saved()).toEqual(Array(3).fill(keys("first", "second", "third")));

  // What this tab takes away stays away, and what the other one saved stays.
  one.diffs.setState({ branchBaseRefByThreadKey: {} });
  expect((await saved())[1]).toEqual(keys("second"));
});

it("keeps answers and reviews from other tabs and leaves submitted ones cleared", async () => {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorage);
  const openTab = async () => {
    const target = new EventTarget();
    vi.stubGlobal("window", Object.assign(target, { localStorage }));
    vi.resetModules();
    const { usePendingUserInputDraftStore: cards } = await import("../pendingUserInputDraftStore");
    const { usePullRequestReviewStore: reviews } =
      await import("../components/pullRequest/pullRequestReviewStore");
    const flush = () => target.dispatchEvent(new Event("t3code:flush-pending-storage"));
    return {
      write: (key: string) => {
        cards.getState().setAnswersByRequestKey((before) => ({
          ...before,
          [key]: { q: { customAnswer: key } },
        }));
        reviews.getState().setSummary(key, key);
        flush();
      },
      submit: (key: string) => {
        cards.getState().clearRequest(key);
        reviews.getState().clearSummary(key, key);
        flush();
      },
      keys: () => [
        Object.keys(cards.getState().answersByRequestKey).sort(),
        Object.keys(reviews.getState().summaries).sort(),
      ],
    };
  };
  const first = await openTab();
  first.write("done");
  const second = await openTab();
  first.submit("done");
  first.write("one");
  second.write("two");
  first.write("three");
  expect((await openTab()).keys()).toEqual([
    ["one", "three", "two"],
    ["one", "three", "two"],
  ]);
});

it("keeps migrated answers at the store's version when another tab saves during typing", async () => {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  const open = async () => {
    vi.resetModules();
    return (await import("../pendingUserInputDraftStore")).usePendingUserInputDraftStore;
  };
  const flush = () => window.dispatchEvent(new Event("t3code:flush-pending-storage"));
  const cards = await open();
  const name = "t3code:question-drafts:v1";
  const write = (key: string) =>
    cards.getState().setAnswersByRequestKey((before) => ({
      ...before,
      [key]: { q: { customAnswer: key } },
    }));
  write("today");
  flush();
  const saved = () => JSON.parse(localStorage.getItem(name)!);
  // Build 3925 reads this version of the question draft store.
  expect(saved().version).toBe(0);
  expect((await open()).getState().answersByRequestKey.today?.q?.customAnswer).toBe("today");

  cards.persist.setOptions({
    version: 1,
    migrate: (state) => state as ReturnType<typeof cards.getState>,
  });
  await cards.persist.rehydrate();
  flush();
  const other = saved();
  expect(other.version).toBe(1);
  write("typing");
  other.state.answersByRequestKey.second = { q: { customAnswer: "second" } };
  localStorage.setItem(name, JSON.stringify(other));
  await cards.persist.rehydrate();
  flush();
  expect(saved().version).toBe(1);
  expect(Object.keys(saved().state.answersByRequestKey).sort()).toEqual([
    "second",
    "today",
    "typing",
  ]);
});

it("keeps queued edits from two tabs available after a restart", async () => {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorage);
  const openTab = async () => {
    vi.resetModules();
    return (
      await import("../components/chat/recoveredQueuedEdits")
    ).useRecoveredQueuedEdits.getState();
  };
  const first = await openTab();
  const second = await openTab();
  const edit = (draftId: string) => ({ draftId }) as Parameters<typeof first.put>[0];
  first.put(edit("first"));
  second.put(edit("second"));
  expect(Object.keys((await openTab()).entries).sort()).toEqual(["first", "second"]);
  first.remove(edit("first").draftId);
  expect(Object.keys((await openTab()).entries)).toEqual(["second"]);
});

function terminalTabs() {
  const localStorage = createMemoryStorage();
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage }));
  const openTab = async () => {
    vi.resetModules();
    return (await import("../terminalUiStateStore")).useTerminalUiStateStore;
  };
  const chat = scopeThreadRef(EnvironmentId.make("environment"), ThreadId.make("chat"));
  const key = scopedThreadKey(chat);
  const saved = async () => (await openTab()).getState().terminalUiStateByThreadKey[key];
  return { openTab, chat, key, saved };
}

it("keeps the drawer open for a pane that the window closing its own last one never saw", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  first.getState().setTerminalHeight(chat, 400);
  const second = await openTab();
  first.getState().splitTerminal(chat, "right");
  second.getState().closeTerminal(chat, "left");
  expect(await saved()).toMatchObject({
    terminalIds: ["right"],
    terminalOpen: true,
    terminalHeight: 400,
  });
});

it("never saves an open drawer without a terminal", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  first.getState().splitTerminal(chat, "right");
  const second = await openTab();
  first.getState().closeTerminal(chat, "right");
  second.getState().closeTerminal(chat, "left");
  expect(await saved()).toBeUndefined();

  first.getState().newTerminal(chat, "next");
  first.getState().setTerminalHeight(chat, 400);
  const third = await openTab();
  first.getState().closeTerminal(chat, "next");
  third.getState().setTerminalHeight(chat, 450);
  expect(await saved()).toMatchObject({
    terminalIds: [],
    terminalOpen: false,
    terminalHeight: 450,
  });
});

it("saves no open drawer when its last terminal closed in another window", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  first.getState().setTerminalHeight(chat, 400);
  first.getState().setTerminalOpen(chat, false);
  const second = await openTab();
  first.getState().closeTerminal(chat, "left");
  second.getState().setTerminalOpen(chat, true);
  expect(await saved()).toMatchObject({
    terminalIds: [],
    terminalOpen: false,
    terminalHeight: 400,
  });
});

it("keeps the drawer as another window left it when this one only opens a terminal", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  const second = await openTab();
  first.getState().setTerminalHeight(chat, 500);
  second.getState().newTerminal(chat, "second");
  expect(await saved()).toMatchObject({
    terminalIds: ["left", "second"],
    terminalOpen: true,
    terminalHeight: 500,
  });
  // Hiding the drawer in one window is no reason to forget its panes, nor the other's height.
  first.getState().setTerminalOpen(chat, false);
  second.getState().setTerminalHeight(chat, 320);
  expect(await saved()).toMatchObject({ terminalOpen: false, terminalHeight: 320 });
});

it("keeps a split on reload when another tab hears about its second terminal", async () => {
  const { openTab, chat, key } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  const second = await openTab();
  first.getState().splitTerminalVertical(chat, "right");
  // The server names both terminals but only the first window knows how they fit.
  second.getState().reconcileTerminalIds(chat, ["left", "right"]);
  expect(second.getState().terminalUiStateByThreadKey[key]?.activeTerminalId).toBe("left");
  const reloaded = await openTab();
  expect(reloaded.getState().terminalUiStateByThreadKey[key]).toEqual(
    first.getState().terminalUiStateByThreadKey[key],
  );

  // The other device sends only session lists, so even when this tab hears first,
  // adding and later closing a third terminal must leave the split together.
  second.getState().reconcileTerminalIds(chat, ["left", "right", "third"]);
  expect((await openTab()).getState().terminalUiStateByThreadKey[key]?.terminalIds).toEqual([
    "left",
    "right",
    "third",
  ]);
  expect((await openTab()).getState().terminalUiStateByThreadKey[key]?.terminalGroups[0]).toEqual(
    first.getState().terminalUiStateByThreadKey[key]?.terminalGroups[0],
  );
  first.getState().reconcileTerminalIds(chat, ["left", "right", "third"]);
  first.getState().closeTerminal(chat, "third");
  second.getState().removeEndedTerminalIds(chat, ["third"]);
  expect((await openTab()).getState().terminalUiStateByThreadKey[key]).toEqual(
    first.getState().terminalUiStateByThreadKey[key],
  );
});

it("keeps a split when another window uses the drawer and opens a third shell", async () => {
  const { openTab, chat, key, saved } = terminalTabs();
  const first = await openTab();
  const second = await openTab();
  first.getState().newTerminal(chat, "top");
  first.getState().splitTerminalVertical(chat, "bottom");
  const split = first.getState().terminalUiStateByThreadKey[key]!.terminalGroups[0]!;
  second.getState().reconcileTerminalIds(chat, ["top", "bottom"]);
  second.getState().setTerminalOpen(chat, true);
  second.getState().newTerminal(chat, "third");
  expect((await saved())?.terminalGroups.map((group) => group.terminalIds)).toEqual([
    ["top", "bottom"],
    ["third"],
  ]);
  second.getState().setActiveTerminal(chat, "bottom");
  second.getState().setTerminalHeight(chat, 400);
  second.getState().closeTerminal(chat, "third");
  expect(await saved()).toMatchObject({
    terminalGroups: [split],
    activeTerminalId: "bottom",
    activeTerminalGroupId: split.id,
    terminalHeight: 400,
  });

  // A deliberate split in this window takes precedence for the pane it uses.
  second.getState().splitTerminal(chat, "side");
  expect((await saved())?.terminalGroups.map((group) => group.terminalIds)).toEqual([
    ["top"],
    ["bottom", "side"],
  ]);
});

it("keeps a split even when the other window is still waiting for the session list", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  const second = await openTab();
  first.getState().splitTerminalVertical(chat, "right");
  second.getState().setTerminalHeight(chat, 420);
  second.getState().newTerminal(chat, "third");
  second.getState().reconcileTerminalIds(chat, ["left", "right", "third"]);
  expect(await saved()).toMatchObject({
    terminalHeight: 420,
    terminalGroups: [
      { terminalIds: ["left", "right"], splitDirection: "vertical" },
      { terminalIds: ["third"] },
    ],
    activeTerminalId: "third",
  });
  first.getState().closeTerminal(chat, "right");
  second.getState().setTerminalHeight(chat, 430);
  expect((await saved())?.terminalIds).toEqual(["left", "third"]);
});

it("closing this window's last pane keeps a session it has not heard about yet", async () => {
  const { openTab, chat, saved } = terminalTabs();
  const first = await openTab();
  first.getState().newTerminal(chat, "left");
  const second = await openTab();
  first.getState().splitTerminal(chat, "right");
  second.getState().closeTerminal(chat, "left");
  expect((await saved())?.terminalIds).toEqual(["right"]);
});
