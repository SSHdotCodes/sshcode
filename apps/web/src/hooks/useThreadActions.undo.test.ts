import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useSplitChatStore } from "../splitChatStore";
import { useThreadActions } from "./useThreadActions";
import { threadEnvironment } from "../state/threads";
import { toastManager } from "../components/ui/toast";
import { useThreadUndoNotice } from "./showThreadUndoNotice";

const commands = vi.hoisted(() => ({
  pin: vi.fn(),
  unpin: vi.fn(),
  archive: vi.fn(),
  unarchive: vi.fn(),
  settle: vi.fn(),
  unsettle: vi.fn(),
  snooze: vi.fn(),
  unsnooze: vi.fn(),
  watch: vi.fn(),
  metadata: vi.fn(),
  reorderActive: vi.fn(),
}));
const router = vi.hoisted(() => ({
  navigate: vi.fn(async () => {}),
  state: {
    matches: [{ params: {} as Record<string, string> }],
    location: { state: {} as Record<string, unknown> },
  },
}));
vi.mock("../state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => vi.fn() }));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useRef: (value: unknown) => ({ current: value }),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => router }));
vi.mock("./useSettings", () => ({
  useClientSettings: () => false,
  useClientSettingsHydrated: () => true,
}));
const newChat = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./useHandleNewThread", () => ({ useNewThreadHandler: () => newChat }));
vi.mock("../composerDraftStore", () => ({ useComposerDraftStore: () => vi.fn() }));
vi.mock("../lib/forgetUnsentTexts", () => ({ forgetUnsentTextsOfChat: vi.fn() }));
vi.mock("../terminalUiStateStore", () => ({ useTerminalUiStateStore: () => vi.fn() }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../lib/archivedThreadsState", () => ({ refreshArchivedThreadsForEnvironment: vi.fn() }));
const threadShell = vi.hoisted(() => ({
  title: "Thread",
  pinOrderKey: "a0",
  activeOrderKey: null as string | null,
  pinnedAt: null as string | null,
  archivedAt: null as string | null,
  unsettledAt: null as string | null,
  snoozedUntil: null as string | null,
  projectId: "project",
  environmentId: "undo-env",
  session: null,
  pullRequests: [] as object[],
  limitRecovery: null as object | null,
}));
const threadShellListeners = vi.hoisted(() => new Set<() => void>());
const setThreadShellArchivedAt = (archivedAt: string | null) => {
  threadShell.archivedAt = archivedAt;
  for (const listener of threadShellListeners) listener();
};
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentSupportsPinning: () => true,
  readEnvironmentSupportsPinReorder: () => true,
  readEnvironmentSupportsActiveReorder: () => true,
  readEnvironmentSupportsSettlement: () => true,
  readEnvironmentSupportsSnooze: () => true,
  readThreadShell: () => threadShell,
  waitForThreadShell: async (
    _ref: unknown,
    timeoutMs = 5_000,
    predicate: (thread: typeof threadShell | null) => boolean = (thread) => thread !== null,
  ) => {
    if (predicate(threadShell)) return true;
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        threadShellListeners.delete(check);
        resolve(false);
      }, timeoutMs);
      const check = () => {
        if (!predicate(threadShell)) return;
        clearTimeout(timer);
        threadShellListeners.delete(check);
        resolve(true);
      };
      threadShellListeners.add(check);
    });
  },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    switch (command) {
      case threadEnvironment.pin:
        return commands.pin;
      case threadEnvironment.unpin:
        return commands.unpin;
      case threadEnvironment.archive:
        return commands.archive;
      case threadEnvironment.unarchive:
        return commands.unarchive;
      case threadEnvironment.settle:
        return commands.settle;
      case threadEnvironment.unsettle:
        return commands.unsettle;
      case threadEnvironment.snooze:
        return commands.snooze;
      case threadEnvironment.unsnooze:
        return commands.unsnooze;
      case threadEnvironment.watchPullRequest:
        return commands.watch;
      case threadEnvironment.updateMetadata:
        return commands.metadata;
      case threadEnvironment.reorderActive:
        return commands.reorderActive;
      default:
        return vi.fn();
    }
  },
}));

const target = {
  environmentId: EnvironmentId.make("undo-env"),
  threadId: ThreadId.make("thread"),
};
function currentUndo() {
  const notice = useThreadUndoNotice.getState().notice;
  expect(notice).not.toBeNull();
  return notice!.undo;
}

const changedAt = "2026-12-24T12:00:00.000Z";
const archived = { _tag: "Success", value: { sequence: 1, archivedAt: changedAt } };

beforeEach(() => {
  vi.useFakeTimers();
  for (const command of Object.values(commands)) {
    command.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  }
  commands.archive.mockResolvedValue(archived);
  commands.settle.mockResolvedValue({
    _tag: "Success",
    value: { sequence: 1, settledAt: changedAt },
  });
  router.navigate.mockClear();
  newChat.mockClear();
  useSplitChatStore.setState({ split: null });
  router.state.matches[0]!.params = {};
  router.state.location.state = {};
  threadShell.pinnedAt = null;
  threadShell.archivedAt = null;
  threadShell.unsettledAt = null;
  threadShell.snoozedUntil = null;
  threadShell.pullRequests = [];
  threadShell.limitRecovery = null;
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("unpin Undo", () => {
  it("ignores an old notice across hook instances and still restores the latest unpin", async () => {
    const sidebar = useThreadActions();
    const header = useThreadActions();
    await sidebar.unpinThread(target);
    const staleUndo = currentUndo();
    await header.pinThread(target, { orderKey: "a1" });
    await header.unpinThread(target);
    const latestUndo = currentUndo();
    await staleUndo();
    expect(commands.pin).toHaveBeenCalledTimes(1);
    await latestUndo();
    expect(commands.pin).toHaveBeenCalledTimes(2);
    expect(commands.pin).toHaveBeenLastCalledWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    await latestUndo();
    expect(commands.pin).toHaveBeenCalledTimes(2);
  });

  it("lets a pinned chat sleep on, though the server wakes what it pins", async () => {
    const snoozedUntil = new Date(Date.now() + 86_400_000).toISOString();
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    commands.pin.mockImplementation(async () => {
      threadShell.snoozedUntil = null;
      return { _tag: "Success", value: undefined };
    });
    await useThreadActions().unpinThread(target);
    await currentUndo()();
    expect(commands.pin).toHaveBeenCalledOnce();
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });
});

describe("where archiving the open chat leads", () => {
  const beside = { ...target, threadId: ThreadId.make("beside") };
  const open = (ref: { environmentId: string; threadId: string }) => {
    router.state.matches[0]!.params = { ...ref };
  };

  it("leads to a new chat", async () => {
    open(target);
    await useThreadActions().archiveThread(target);
    expect(newChat).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("tells the server which monitors the person agreed to stop, if any", async () => {
    await useThreadActions().archiveThread(target, { stopsMonitors: ["monitor:1"] });
    await useThreadActions().archiveThread(target, { stopsMonitors: [] });
    expect(commands.archive.mock.calls.map(([call]) => call.input)).toEqual([
      { threadId: target.threadId, stopsMonitors: ["monitor:1"] },
      { threadId: target.threadId },
    ]);
  });

  it("leads to the chat beside it in split view", async () => {
    open(target);
    useSplitChatStore.getState().openBeside(target, beside);
    await useThreadActions().archiveThread(target);
    expect(newChat).not.toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: "/$environmentId/$threadId", params: beside }),
    );
  });

  it("leads nowhere when another chat was opened meanwhile, and Undo still returns", async () => {
    open(target);
    commands.archive.mockImplementation(async () => {
      open(beside);
      return archived;
    });
    await useThreadActions().archiveThread(target);
    expect(newChat).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();
    await currentUndo()();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ params: target }),
    );
  });
});

it.each(["archive", "settle"] as const)(
  "keeps an accepted %s but refuses an unchecked Undo when the older computer supplied no time",
  async (kind) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    commands[kind].mockResolvedValueOnce({ _tag: "Success", value: { sequence: 10 } });
    threadShell.pinnedAt = "2026-12-24T11:00:00.000Z";
    const actions = useThreadActions();
    const result = await (kind === "archive"
      ? actions.archiveThread(target)
      : actions.settleThread(target));
    expect(result._tag).toBe("Success");
    await currentUndo()();
    expect(commands.unarchive).not.toHaveBeenCalled();
    expect(commands.unsettle).not.toHaveBeenCalled();
    expect(commands.pin).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ title: `Could not undo ${kind}` }));
  },
);

describe("archive Undo", () => {
  it("does not reopen a chat another window restored and archived again", async () => {
    const first = "2026-12-24T12:00:00.000Z";
    const second = "2026-12-24T12:00:01.000Z";
    commands.archive.mockResolvedValueOnce({
      _tag: "Success",
      value: { sequence: 1, archivedAt: first },
    });
    commands.unarchive.mockImplementationOnce(async ({ input }) => {
      if (input.expectedArchivedAt && input.expectedArchivedAt !== threadShell.archivedAt)
        return { _tag: "Failure", cause: Cause.fail(new Error("The archive changed.")) };
      setThreadShellArchivedAt(null);
      return { _tag: "Success", value: undefined };
    });
    router.state.matches[0]!.params = { ...target };
    await useThreadActions().archiveThread(target);
    setThreadShellArchivedAt(second);
    router.navigate.mockClear();
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, expectedArchivedAt: first },
    });
    expect(threadShell.archivedAt).toBe(second);
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("stays offered after a double press, which archives once", async () => {
    let arrive = () => {};
    commands.archive.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          arrive = () => resolve(archived);
        }),
    );
    // What the computer answers to the second one.
    commands.archive.mockResolvedValue({ _tag: "Failure", cause: new Error("already archived") });
    const first = useThreadActions().archiveThread(target);
    const second = useThreadActions().archiveThread(target);
    expect((await second)._tag).toBe("Success");
    arrive();
    await first;
    expect(commands.archive).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
    // Archived again after an Undo, it is sent again.
    await currentUndo()();
    await useThreadActions().archiveThread(target);
    expect(commands.archive).toHaveBeenCalledTimes(2);
  });

  it("returns to the same result list on Undo after advancing", async () => {
    const next = { ...target, threadId: ThreadId.make("next") };
    const lead = { ...target, threadId: ThreadId.make("lead") };
    const walk = { subagentResults: [target, next], subagentLead: lead };
    router.state.matches[0]!.params = { ...target };
    router.state.location.state = walk;
    await useThreadActions().archiveThread(target);
    expect(router.navigate).toHaveBeenCalledWith(expect.objectContaining({ params: next }));
    router.state.matches[0]!.params = { ...next };
    router.state.location.state = {};
    await currentUndo()();
    expect(router.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: target, state: expect.objectContaining(walk) }),
    );
  });

  it("unarchives and returns to the thread when archiving left it", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    router.state.matches[0]!.params = {
      environmentId: target.environmentId,
      threadId: target.threadId,
    };
    const actions = useThreadActions();
    await actions.archiveThread(target);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Archived", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, expectedArchivedAt: changedAt },
    });
    expect(router.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      }),
    );
  });

  it("puts the thread back beside the other one in split view, unless another split is open", async () => {
    const beside = { ...target, threadId: ThreadId.make("beside") };
    const other = { ...target, threadId: ThreadId.make("other") };
    const store = useSplitChatStore;
    store.getState().openBeside(target, beside);
    store.getState().setRatio(0.4);
    const { split } = store.getState();
    // Split view lets go of an archived chat.
    commands.archive.mockImplementation(async () => {
      store.getState().close();
      return archived;
    });
    await useThreadActions().archiveThread(target);
    await currentUndo()();
    expect(store.getState().split).toEqual(split);

    // Still archived in the list when unarchive returns, then unarchived once the server catches up.
    await useThreadActions().archiveThread(target);
    setThreadShellArchivedAt("2026-12-24T12:00:00.000Z");
    commands.unarchive.mockImplementationOnce(async () => {
      setTimeout(() => setThreadShellArchivedAt(null), 10);
      return { _tag: "Success", value: undefined };
    });
    const undoWait = currentUndo()();
    await vi.advanceTimersByTimeAsync(10);
    await undoWait;
    expect(store.getState().split).toEqual(split);

    // Still archived in the list when the wait times out, so split view would only let go of it again.
    await useThreadActions().archiveThread(target);
    setThreadShellArchivedAt("2026-12-24T12:00:00.000Z");
    const timedOut = currentUndo()();
    await vi.advanceTimersByTimeAsync(5_000);
    await timedOut;
    expect(store.getState().split).toBeNull();
    setThreadShellArchivedAt(null);

    store.setState({ split });
    await useThreadActions().archiveThread(target);
    store.getState().openBeside(beside, other);
    await currentUndo()();
    expect(store.getState().split?.panes).toEqual([beside, other]);
  });

  it("stays put when the archived thread was not open", async () => {
    const actions = useThreadActions();
    await actions.archiveThread(target);
    await currentUndo()();
    expect(commands.unarchive).toHaveBeenCalledOnce();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it("shows no Undo when the archive failed", async () => {
    commands.archive.mockResolvedValue({ _tag: "Failure", cause: new Error("nope") });
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    await useThreadActions().archiveThread(target);
    expect(add).not.toHaveBeenCalled();
  });
});

describe("settle and snooze Undo", () => {
  it("does not bring back a pin when another window settled the chat again", async () => {
    const settledAt = "2026-12-24T12:00:00.000Z";
    threadShell.pinnedAt = "2026-12-24T11:00:00.000Z";
    commands.settle.mockResolvedValueOnce({ _tag: "Success", value: { sequence: 8, settledAt } });
    commands.unsettle.mockImplementationOnce(async ({ input }) =>
      input.expectedSettledAt === settledAt
        ? { _tag: "Failure", cause: Cause.fail(new Error("Chat changed.")) }
        : { _tag: "Success", value: undefined },
    );
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).not.toHaveBeenCalled();
  });

  it("un-settles from the notice and expires the Undo after a manual un-settle", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.settleThread(target);
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Settled", count: 1 });
    expect(add).not.toHaveBeenCalled();
    const undo = currentUndo();
    await actions.unsettleThread(target);
    await undo();
    expect(commands.unsettle).toHaveBeenCalledOnce();
  });

  it.each([null, "2026-01-02T00:00:00.000Z"])(
    "gives the chat back the time it had before, not now (%s)",
    async (unsettledAt) => {
      threadShell.unsettledAt = unsettledAt;
      const actions = useThreadActions();
      await actions.settleThread(target);
      threadShell.unsettledAt = null;
      await currentUndo()();
      expect(commands.unsettle).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          reason: "user",
          unsettledAt,
          expectedSettledAt: changedAt,
        },
      });
    },
  );

  it("re-pins and re-snoozes a thread that settling had cleared", async () => {
    const snoozedUntil = "2030-01-01T09:00:00.000Z";
    threadShell.pinnedAt = "2026-01-01T00:00:00.000Z";
    threadShell.snoozedUntil = snoozedUntil;
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.pin).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, orderKey: "a0" },
    });
    expect(commands.snooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, snoozedUntil },
    });
  });

  it("leaves out a wake time that has passed, which the server would refuse", async () => {
    threadShell.snoozedUntil = new Date(Date.now() - 60_000).toISOString();
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.unsettle).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  it("leaves the snooze of a chat that waits for its limit to that wait", async () => {
    const resetAt = "2030-01-01T09:00:00.000Z";
    threadShell.snoozedUntil = resetAt;
    threadShell.limitRecovery = { runId: "run", resetAt, autoResume: true, snooze: true };
    await useThreadActions().settleThread(target);
    await currentUndo()();
    expect(commands.metadata).toHaveBeenCalledOnce();
    expect(commands.snooze).not.toHaveBeenCalled();
  });

  it.each(["settle", "archive"] as const)(
    "goes on with the pull request watches that %s ended",
    async (kind) => {
      const watch = { startedAt: "2026-12-24T09:00:00.000Z", failedChecks: ["lint"] };
      const pullRequest = { host: "github.com", repository: "team/app" };
      threadShell.pullRequests = [
        { ...pullRequest, number: 7, watch },
        { ...pullRequest, number: 8 },
      ];
      const actions = useThreadActions();
      await (kind === "settle" ? actions.settleThread(target) : actions.archiveThread(target));
      // The list has the chat without its watch by the time Undo is clicked.
      threadShell.pullRequests = [];
      await currentUndo()();
      expect(commands.watch).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: {
          threadId: target.threadId,
          ...pullRequest,
          number: 7,
          watching: true,
          resume: watch,
        },
      });
    },
  );

  it("turns going on after a usage limit back on, once the chat is un-settled", async () => {
    const limit = { runId: "run", resetAt: "2030-01-01T09:00:00.000Z" };
    threadShell.limitRecovery = { ...limit, autoResume: true, requestId: "earlier" };
    const actions = useThreadActions();
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.metadata).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: {
        threadId: target.threadId,
        limitRecovery: { ...limit, autoResume: true, snooze: false },
      },
    });
    expect(commands.unsettle.mock.invocationCallOrder[0]).toBeLessThan(
      commands.metadata.mock.invocationCallOrder[0]!,
    );
    // One that was off stays off.
    commands.metadata.mockClear();
    threadShell.limitRecovery = { ...limit, autoResume: false };
    await actions.settleThread(target);
    await currentUndo()();
    expect(commands.metadata).not.toHaveBeenCalled();
  });

  it("expires an older unpin Undo when the thread is settled", async () => {
    const actions = useThreadActions();
    await actions.unpinThread(target);
    const staleUnpinUndo = currentUndo();
    await actions.settleThread(target);
    await staleUnpinUndo();
    expect(commands.pin).not.toHaveBeenCalled();
  });

  it("puts a chat back in the place it was dragged to, which settling clears", async () => {
    threadShell.activeOrderKey = "m5";
    try {
      await useThreadActions().settleThread(target);
      await currentUndo()();
      expect(commands.reorderActive).toHaveBeenCalledExactlyOnceWith({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, orderKey: "m5" },
      });
      expect(commands.unsettle.mock.invocationCallOrder[0]).toBeLessThan(
        commands.reorderActive.mock.invocationCallOrder[0]!,
      );
    } finally {
      threadShell.activeOrderKey = null;
    }
  });

  it("puts back the wait for a usage limit, which can end before its time", async () => {
    const resetAt = "2030-01-01T09:00:00.000Z";
    threadShell.snoozedUntil = resetAt;
    threadShell.limitRecovery = { runId: "run", resetAt, autoResume: true, snooze: true };
    await useThreadActions().snoozeThread(target, "2030-02-01T09:00:00.000Z");
    await currentUndo()();
    expect(commands.snooze).toHaveBeenCalledOnce();
    expect(commands.metadata).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, limitRecovery: { runId: "run", resetAt, snooze: true } },
    });
  });

  it("puts back the wake time a chat had before a selection was snoozed over it", async () => {
    vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const monday = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    threadShell.snoozedUntil = monday;
    try {
      await useThreadActions().snoozeThread(target, tomorrow);
      await currentUndo()();
      expect(commands.snooze.mock.calls.map(([call]) => call.input.snoozedUntil)).toEqual([
        tomorrow,
        monday,
      ]);
      expect(commands.unsnooze).not.toHaveBeenCalled();
    } finally {
      threadShell.snoozedUntil = null;
    }
  });

  it("wakes the thread from the snooze notice", async () => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    const actions = useThreadActions();
    await actions.snoozeThread(target, new Date(Date.now() + 60_000).toISOString());
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Snoozed", count: 1 });
    expect(add).not.toHaveBeenCalled();
    await currentUndo()();
    expect(commands.unsnooze).toHaveBeenCalledExactlyOnceWith({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, reason: "user" },
    });
  });
});

it.each(["archive", "settle"] as const)(
  "Undo %s restores the other watches when one pull request is gone",
  async (kind) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.pullRequests = [1, 2, 3].map((number) => ({
      host: "host.invalid",
      repository: "team/app",
      number,
      watch: { startedAt: changedAt },
    }));
    const watching: number[] = [];
    commands.watch.mockImplementation(async ({ input }) => {
      if (input.number === 2)
        return { _tag: "Failure", cause: Cause.fail(new Error("Pull request no longer exists.")) };
      watching.push(input.number);
      return { _tag: "Success" };
    });
    const actions = useThreadActions();
    await (kind === "settle" ? actions.settleThread(target) : actions.archiveThread(target));
    await currentUndo()();
    expect(watching).toEqual([1, 3]);
    expect(add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        title: "Chat restored",
        description: expect.stringContaining("watch for #2"),
      }),
    );
  },
);

it("a pin refusal during Undo leaves the chat snoozed and explains the missing pin", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  threadShell.pinnedAt = changedAt;
  threadShell.snoozedUntil = new Date(Date.now() + 60_000).toISOString();
  commands.pin.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(new Error("Pin refused.")),
  });
  await useThreadActions().settleThread(target);
  await currentUndo()();
  expect(commands.snooze).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      title: "Chat restored",
      description: expect.stringContaining("pin"),
    }),
  );
});

it("Undo unpin distinguishes a restored pin from an unanswered snooze", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  threadShell.snoozedUntil = new Date(Date.now() + 60_000).toISOString();
  commands.snooze.mockResolvedValueOnce({ _tag: "Failure", cause: Cause.interrupt() });
  await useThreadActions().unpinThread(target);
  await currentUndo()();
  expect(commands.pin).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      title: "Chat pinned again",
      description: expect.stringContaining("confirm"),
    }),
  );
});

it("a failed navigation after unarchiving does not abandon the watches", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  router.state.matches[0]!.params = { ...target };
  threadShell.pullRequests = [
    { host: "host.invalid", repository: "team/app", number: 1, watch: { startedAt: changedAt } },
  ];
  await useThreadActions().archiveThread(target);
  router.navigate.mockRejectedValueOnce(new Error("Page closed."));
  await currentUndo()();
  expect(commands.watch).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      type: "warning",
      title: "Chat restored",
      description: expect.stringContaining("open"),
    }),
  );
});

it("says once what Undo could not put back when the connection drops halfway", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  threadShell.pinnedAt = changedAt;
  threadShell.snoozedUntil = new Date(Date.now() + 60_000).toISOString();
  threadShell.pullRequests = [1, 2].map((number) => ({
    host: "host.invalid",
    repository: "team/app",
    number,
    watch: { startedAt: changedAt },
  }));
  const lost = { _tag: "Failure", cause: Cause.interrupt() };
  commands.pin.mockResolvedValue(lost);
  commands.snooze.mockResolvedValue(lost);
  commands.watch.mockResolvedValue(lost);
  await useThreadActions().settleThread(target);
  await currentUndo()();
  expect(add).toHaveBeenCalledOnce();
  const { description } = add.mock.calls[0]![0] as { description: string };
  for (const part of ["pin", "snooze", "#1", "#2"]) expect(description).toContain(part);
});

it.each(["settle", "archive"] as const)(
  "Undo of %s stops when the chat was put away again meanwhile",
  async (kind) => {
    const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    threadShell.pinnedAt = changedAt;
    threadShell.activeOrderKey = "m5";
    threadShell.pullRequests = [1, 2].map((number) => ({
      host: "host.invalid",
      repository: "team/app",
      number,
      watch: { startedAt: changedAt },
    }));
    const actions = useThreadActions();
    await (kind === "settle" ? actions.settleThread(target) : actions.archiveThread(target));
    const again = async () => {
      // The same chat is put away once more while Undo still waits for this answer.
      await (kind === "settle" ? actions.settleThread(target) : actions.archiveThread(target));
      return { _tag: "Failure", cause: Cause.fail(new Error("Refused.")) };
    };
    if (kind === "settle") commands.reorderActive.mockImplementationOnce(again);
    else commands.watch.mockImplementationOnce(again);
    try {
      await currentUndo()();
    } finally {
      threadShell.activeOrderKey = null;
    }
    // Pinning would bring the settled chat back, and an archived chat follows no pull request.
    expect(commands.pin).not.toHaveBeenCalled();
    expect(commands.watch).toHaveBeenCalledTimes(kind === "settle" ? 0 : 1);
    expect(add).not.toHaveBeenCalledWith(expect.objectContaining({ title: "Chat restored" }));
  },
);
