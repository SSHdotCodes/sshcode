import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  showThreadUndoNotice,
  undoLatestThreadAction,
  useThreadUndoNotice,
} from "./showThreadUndoNotice";
import * as ThreadUndo from "./threadUndo";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup() {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
  const undo = vi.fn(async () => AsyncResult.success(undefined));
  const claim = ThreadUndo.begin("pin", "env/thread");
  const options = { action: "Unpinned" as const, failureTitle: "Restore failed", undo, claim };
  return { add, undo, claim, options };
}

function notice() {
  const value = useThreadUndoNotice.getState().notice;
  if (!value) throw new Error("Undo notice is missing");
  return value;
}

describe("thread undo notice", () => {
  it("aggregates consecutive actions without success toasts and restores the group once", async () => {
    const { add, undo, options } = setup();
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/a"),
    });
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      claim: ThreadUndo.begin("settle", "env/b"),
    });
    expect(notice()).toMatchObject({ action: "Settled", count: 2 });
    expect(add).not.toHaveBeenCalled();
    const group = notice();
    await group.undo();
    await group.undo();
    expect(undo).toHaveBeenCalledTimes(2);
    expect(undoLatestThreadAction()).toBe(false);
  });

  it("leaves the previous group alone on a double click, then accepts a fresh Undo", () => {
    const { undo, options } = setup();
    showThreadUndoNotice(options);
    const restoreArchive = vi.fn(async () => AsyncResult.success(undefined));
    showThreadUndoNotice({
      ...options,
      action: "Archived",
      claim: ThreadUndo.begin("archive", "env/other"),
      undo: restoreArchive,
    });
    undoLatestThreadAction({ detail: 1 });
    undoLatestThreadAction({ detail: 2 });
    expect(restoreArchive).toHaveBeenCalledOnce();
    expect(undo).not.toHaveBeenCalled();
    expect(notice().action).toBe("Unpinned");
    expect(undoLatestThreadAction()).toBe(true);
    expect(undo).toHaveBeenCalledOnce();
  });

  it("drops invalidated claims immediately and rejects a captured stale undo", async () => {
    const { undo, options } = setup();
    showThreadUndoNotice(options);
    const stale = notice();
    ThreadUndo.invalidate("pin", "env/thread");
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    showThreadUndoNotice({ ...options, claim: ThreadUndo.begin("pin", "env/thread") });
    await stale.undo();
    expect(undo).not.toHaveBeenCalled();
    await notice().undo();
    expect(undo).toHaveBeenCalledOnce();
  });

  it("does not show a notice for a late completion after a newer action", () => {
    const { add, options } = setup();
    ThreadUndo.invalidate("pin", "env/thread");
    showThreadUndoNotice(options);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(add).not.toHaveBeenCalled();
  });

  it("keeps the group available until five seconds after the latest action", async () => {
    const { undo, claim, options } = setup();
    showThreadUndoNotice(options);
    vi.advanceTimersByTime(4_000);
    const second = ThreadUndo.begin("pin", "env/second");
    showThreadUndoNotice({ ...options, claim: second });
    const group = notice();
    vi.advanceTimersByTime(4_999);
    expect(notice().count).toBe(2);
    vi.advanceTimersByTime(1);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(claim.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(false);
    await group.undo();
    expect(undo).not.toHaveBeenCalled();
  });

  it("reports a failed restore and releases its claim", async () => {
    const { add, claim, options } = setup();
    showThreadUndoNotice({
      ...options,
      undo: async () => AsyncResult.failure(Cause.fail(new Error("offline"))),
    });
    await notice().undo();
    expect(add).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "error", title: "Restore failed", description: "offline" }),
    );
    expect(claim.isCurrent()).toBe(false);
  });

  it("keeps only offline chats for another Undo without repeating the connected computer's work", async () => {
    const { add, undo, options } = setup();
    const farUndo = vi.fn(async () => AsyncResult.success(undefined));
    let offline = true;
    for (const key of ["other/one", "other/two"]) {
      showThreadUndoNotice({
        ...options,
        claim: ThreadUndo.begin("pin", key),
        offlineComputer: () => (offline ? "Studio" : null),
        undo: farUndo,
      });
    }
    showThreadUndoNotice(options);
    vi.advanceTimersByTime(4_900);
    await notice().undo();
    expect(undo).toHaveBeenCalledOnce();
    expect(farUndo).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledOnce();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining("Studio") }),
    );
    vi.advanceTimersByTime(1_000);
    expect(notice().count).toBe(2);
    ThreadUndo.invalidate("pin", "other/two");
    offline = false;
    await notice().undo();
    expect(farUndo).toHaveBeenCalledOnce();
    expect(undo).toHaveBeenCalledOnce();
    expect(undoLatestThreadAction()).toBe(false);
  });

  it("clears the reconnect instruction before Undo can act on a different group", async () => {
    const { add, options, undo } = setup();
    const close = vi.spyOn(toastManager, "close");
    let offline = true;
    showThreadUndoNotice(options);
    showThreadUndoNotice({
      ...options,
      action: "Archived",
      claim: ThreadUndo.begin("archive", "second/chat"),
      offlineComputer: () => (offline ? "Studio" : null),
    });
    await notice().undo();
    await notice().undo();
    expect(undo).not.toHaveBeenCalled();
    const warning = add.mock.calls[0]![0].id;
    expect(warning).toBeTruthy();
    expect(add.mock.calls[1]![0].id).toBe(warning);
    offline = false;
    await notice().undo();
    expect(close).toHaveBeenCalledWith(warning);
    expect(notice().action).toBe("Unpinned");
    expect(undo).toHaveBeenCalledOnce();
  });

  it("expires the offline retry five seconds after pressing Undo", async () => {
    const { options, undo, claim } = setup();
    showThreadUndoNotice({ ...options, offlineComputer: () => "Studio" });
    await notice().undo();
    vi.advanceTimersByTime(5_000);
    expect(claim.isCurrent()).toBe(false);
    expect(undoLatestThreadAction()).toBe(false);
    expect(undo).not.toHaveBeenCalled();
  });

  it("reports a rejected restore promise", async () => {
    const { add, options } = setup();
    showThreadUndoNotice({
      ...options,
      undo: async () => {
        throw new Error("disconnected");
      },
    });
    await notice().undo();
    expect(add).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "error", description: "disconnected" }),
    );
  });

  it("does not report interrupted restores as errors", async () => {
    const { add, options } = setup();
    showThreadUndoNotice({ ...options, undo: async () => AsyncResult.failure(Cause.interrupt()) });
    await notice().undo();
    expect(add).not.toHaveBeenCalled();
  });

  it("undoes the latest kind first, then reveals the preceding group", async () => {
    const { options } = setup();
    const older = vi.fn(async () => AsyncResult.success(undefined));
    const newer = vi.fn(async () => AsyncResult.success(undefined));
    showThreadUndoNotice({
      ...options,
      action: "Settled",
      undo: older,
      claim: ThreadUndo.begin("settle", "env/a"),
    });
    showThreadUndoNotice({
      ...options,
      action: "Snoozed",
      undo: newer,
      claim: ThreadUndo.begin("snooze", "env/b"),
    });
    expect(undoLatestThreadAction()).toBe(true);
    expect(newer).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
    expect(notice().action).toBe("Settled");
    await notice().undo();
    expect(older).toHaveBeenCalledOnce();
    expect(undoLatestThreadAction()).toBe(false);
  });
});

it("undoes the last click first when another computer answers late", async () => {
  const { options, undo } = setup();
  const later = vi.fn(async () => AsyncResult.success(undefined));
  showThreadUndoNotice({
    ...options,
    action: "Settled",
    claim: ThreadUndo.begin("settle", "other/chat"),
    undo: later,
  });
  showThreadUndoNotice(options);
  expect(notice().action).toBe("Settled");
  await notice().undo();
  expect(later).toHaveBeenCalledOnce();
  expect(undo).not.toHaveBeenCalled();
  await notice().undo();
  expect(undo).toHaveBeenCalledOnce();
});
