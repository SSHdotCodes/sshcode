import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import { type CommandId, EnvironmentId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";
import { deferred } from "../test/deferred";
import { runScheduleOnce, scheduleMessageOnce } from "./sendOnce";

const LATER = "2999-01-01T09:00:00.000Z";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("reopening an unanswered schedule finds the first task on that computer, even at a different time", async () => {
  const near = EnvironmentId.make("near");
  const far = EnvironmentId.make("far");
  const threadId = ThreadId.make("chat");
  const times = new Map<CommandId, string>();
  const save = (computer: EnvironmentId, time: string, loseAnswer = false) =>
    scheduleMessageOnce(computer, threadId, "Review", LATER, async (id) => {
      if (!times.has(id)) times.set(id, time);
      return loseAnswer
        ? AsyncResult.failure(
            Cause.fail(
              new EnvironmentRpcUnavailableError({
                environmentId: computer,
                message: "No answer.",
              }),
            ),
          )
        : AsyncResult.success(times.get(id));
    });

  await save(far, "9 AM", true);
  expect(await save(near, "10 AM")).toMatchObject({ value: "10 AM" });
  expect(await save(far, "11 AM")).toMatchObject({ value: "9 AM" });
  expect(times.size).toBe(2);
  // After confirmation the same words can be scheduled again.
  expect(await save(far, "11 AM")).toMatchObject({ value: "11 AM" });
  expect(times.size).toBe(3);

  // Trailing whitespace differences on retry still recover the unanswered schedule.
  await scheduleMessageOnce(far, threadId, "Check build ", LATER, async (id) => {
    times.set(id, "1 PM");
    return AsyncResult.failure(
      Cause.fail(new EnvironmentRpcUnavailableError({ environmentId: far, message: "No answer." })),
    );
  });
  expect(
    await scheduleMessageOnce(far, threadId, "  Check build", LATER, async (id) =>
      AsyncResult.success(times.get(id) ?? "2 PM"),
    ),
  ).toMatchObject({ value: "1 PM" });
});

it("runs a schedule again the next day although an earlier Run now got no answer", async () => {
  vi.useFakeTimers();
  const environmentId = EnvironmentId.make("mac");
  const lost = AsyncResult.failure(
    Cause.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "No answer." })),
  );
  const press = async () => {
    const run = vi.fn(async (_input: { readonly commandId?: string }) => lost);
    await runScheduleOnce(environmentId, ScheduledTaskId.make("nightly"), run);
    return run.mock.calls[0]![0].commandId;
  };
  const first = await press();
  expect(await press()).toBe(first);
  vi.advanceTimersByTime(24 * 60 * 60_000);
  expect(await press()).not.toBe(first);
});

it("confirms a schedule from a reloaded window and lets the first window schedule it again", async () => {
  const storage = createMemoryStorage();
  vi.stubGlobal("localStorage", storage);
  const computer = EnvironmentId.make("work");
  const threadId = ThreadId.make("once");
  const words = "Review invoices";
  const first = vi.fn(async (_id: CommandId) =>
    AsyncResult.failure(
      Cause.fail(
        new EnvironmentRpcUnavailableError({ environmentId: computer, message: "No answer." }),
      ),
    ),
  );
  await scheduleMessageOnce(computer, threadId, words, LATER, first);
  vi.resetModules();
  const reloaded = await import("./sendOnce");
  const saved = vi.fn(async (id: CommandId) => AsyncResult.success(id));
  await reloaded.scheduleMessageOnce(computer, threadId, words, LATER, saved);
  expect(saved.mock.calls[0]?.[0]).toBe(first.mock.calls[0]?.[0]);
  await scheduleMessageOnce(computer, threadId, words, LATER, saved);
  expect(saved.mock.calls[1]?.[0]).not.toBe(first.mock.calls[0]?.[0]);
  expect(storage.length).toBe(0);
});

it("a late confirmation cannot clear the next schedule of the same words", async () => {
  vi.stubGlobal("localStorage", createMemoryStorage());
  const args = [EnvironmentId.make("local"), ThreadId.make("late"), "Check status", LATER] as const;
  const hold = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const first = hold();
  const next = hold();
  const save = vi.fn(async (id: CommandId, wait?: Promise<void>) => {
    await wait;
    return AsyncResult.success(id);
  });
  const pending = scheduleMessageOnce(...args, (id) => save(id, first.promise));
  await scheduleMessageOnce(...args, save);
  const another = scheduleMessageOnce(...args, (id) => save(id, next.promise));
  first.resolve();
  await pending;
  vi.resetModules();
  const reopened = await import("./sendOnce");
  await reopened.scheduleMessageOnce(...args, save);
  next.resolve();
  await another;
  const [original, retry, fresh, afterReload] = save.mock.calls.map(([id]) => id);
  expect(retry).toBe(original);
  expect(fresh).not.toBe(original);
  expect(afterReload).toBe(fresh);
});

it.each([["in the browser's storage"], ["in this window only"]])(
  "schedules the same words anew once the time of the unanswered try is over (%s)",
  async (where) => {
    vi.useFakeTimers({ now: new Date("2026-12-27T08:00:00Z") });
    vi.stubGlobal(
      "localStorage",
      where === "in this window only" ? undefined : createMemoryStorage(),
    );
    const computer = EnvironmentId.make("mac");
    const lost = AsyncResult.failure(
      Cause.fail(
        new EnvironmentRpcUnavailableError({ environmentId: computer, message: "No answer." }),
      ),
    );
    const ids: CommandId[] = [];
    const press = (runAt: string) =>
      scheduleMessageOnce(computer, ThreadId.make(where), "Go on", runAt, async (id) => {
        ids.push(id);
        return lost;
      });
    await press("2026-12-27T09:00:00.000Z");
    // Another time while the first may still be waiting on the computer: the same schedule.
    await press("2026-12-28T09:00:00.000Z");
    vi.setSystemTime(new Date("2026-12-27T09:00:01Z"));
    await press("2026-12-28T09:00:00.000Z");
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  },
);

it("a reload during Run now finds the run the computer already started", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  const task = ScheduledTaskId.make("nightly");
  const computer = EnvironmentId.make("office");
  const runs = new Set<string>();
  const hold = deferred<void>();
  const press = (run: typeof runScheduleOnce, wait = false) =>
    run(computer, task, async ({ commandId }) => {
      runs.add(commandId!);
      if (wait) await hold.promise;
      return AsyncResult.success(undefined);
    });
  const pending = press(runScheduleOnce, true);
  try {
    expect(runs.size).toBe(1);
    vi.advanceTimersByTime(10_000);
    vi.resetModules();
    await press((await import("./sendOnce")).runScheduleOnce);
    expect(runs.size).toBe(1);
    vi.resetModules();
    await press((await import("./sendOnce")).runScheduleOnce);
    expect(runs.size).toBe(2);
  } finally {
    hold.resolve();
    await pending;
  }
});

it("a reload after losing a post reply keeps the request id without storing its contents", async () => {
  const storage = createMemoryStorage();
  vi.stubGlobal("sessionStorage", storage);
  const words = ["computer", { repository: "tester/private", number: 1 }, "Example review"];
  const posts = new Set<string>();
  const post = async (id: string) => {
    posts.add(id);
    return AsyncResult.failure(Cause.interrupt());
  };
  const first = await import("./sendOnce");
  await first.sendOnce(words, post);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)!;
    expect(key + storage.getItem(key)).not.toMatch(/tester|Example review/);
  }
  vi.resetModules();
  const reloaded = await import("./sendOnce");
  await reloaded.sendOnce(words, post);
  expect(posts.size).toBe(1);
  await reloaded.sendOnce([...words, "edit"], post);
  expect(posts.size).toBe(2);
});

it("a reload does not extend the ten minutes for trying the same bot message again", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  const words = ["computer", { type: "send", botId: "bot", threadId: "chat" }];
  const sends = new Set<string>();
  const send = async (id: string) => {
    sends.add(id);
    return AsyncResult.failure(Cause.interrupt());
  };
  await (await import("./sendOnce")).sendOnceWithinMinutes(words, send);
  vi.advanceTimersByTime(10_000);
  vi.resetModules();
  const reloaded = await import("./sendOnce");
  await reloaded.sendOnceWithinMinutes(words, send);
  expect(sends.size).toBe(1);
  vi.advanceTimersByTime(9 * 60_000);
  vi.resetModules();
  const again = await import("./sendOnce");
  await again.sendOnceWithinMinutes(["other"], async () => AsyncResult.success(undefined));
  vi.advanceTimersByTime(2 * 60_000);
  await again.sendOnceWithinMinutes(words, send);
  expect(sends.size).toBe(2);
});

it("still recognizes a retry when the window has no space to save ids", async () => {
  const storage = createMemoryStorage();
  storage.setItem("t3code:pending-sends", "broken");
  storage.setItem = () => {
    throw new Error("Storage full");
  };
  vi.stubGlobal("sessionStorage", storage);
  const { sendOnce } = await import("./sendOnce");
  const ids = new Set<string>();
  const post = async (id: string) => {
    ids.add(id);
    return AsyncResult.failure(Cause.interrupt());
  };
  await sendOnce(["retry"], post);
  await sendOnce(["retry"], post);
  expect(ids.size).toBe(1);
});

it.each([["in one open window"], ["after a reload"]])(
  "the same words hours after a lost answer are a new request (%s)",
  async (when) => {
    vi.useFakeTimers();
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    // The computer posted the first comment and remembers its id, so that id posts nothing more.
    const words = ["computer", { repository: "team/app", number: 1 }, "@reviewer look again"];
    const posted = new Set<string>();
    const post = async (id: string) => {
      posted.add(id);
      return AsyncResult.failure(Cause.interrupt());
    };
    let window = await import("./sendOnce");
    await window.sendOnce(words, post);
    vi.advanceTimersByTime(20 * 60_000);
    await window.sendOnce(words, post);
    expect(posted.size).toBe(1);
    vi.advanceTimersByTime(3 * 60 * 60_000);
    if (when === "after a reload") {
      vi.resetModules();
      window = await import("./sendOnce");
    }
    await window.sendOnce(words, post);
    expect(posted.size).toBe(2);
  },
);
