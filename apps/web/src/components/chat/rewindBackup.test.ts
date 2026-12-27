import { CommandId, MessageId, RunId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../../lib/storage";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import type { RewindBackup } from "./rewindBackup";

const chat = "mac:chat";
const backup = (requestId: string, id = "sent"): RewindBackup => ({
  requestId: CommandId.make(requestId),
  message: { id: MessageId.make(id), runId: RunId.make("run-2"), text: "Paint the shed red" },
  afterOrdinal: 1,
  throughOrdinal: 3,
});
/** The app opened again: a new page over the same storage. */
const openPage = () => {
  vi.resetModules();
  return import("./rewindBackup");
};

beforeEach(() => vi.stubGlobal("localStorage", createMemoryStorage()));
afterEach(() => vi.unstubAllGlobals());

it("hands the words to the next page once, and to one window only", async () => {
  const page = await openPage();
  page.backUpRewind(chat, backup("one"));
  expect(page.leftRewind(chat)).toBeNull();

  const [next, other] = [await openPage(), await openPage()];
  expect(next.leftRewind(chat)).toEqual(backup("one"));
  expect(next.takeRewind(chat, CommandId.make("one"))).toBe(true);
  expect(other.takeRewind(chat, CommandId.make("one"))).toBe(false);
  expect(next.leftRewind(chat)).toBeNull();
});

it("goes back to the rewind from before the reload when a second try is refused", async () => {
  (await openPage()).backUpRewind(chat, backup("one"));
  const page = await openPage();
  const second = page.backUpRewind(chat, backup("two"));
  expect(page.leftRewind(chat)).toBeNull();
  second.refuse();
  expect(page.leftRewind(chat)).toEqual(backup("one"));
  expect((await openPage()).leftRewind(chat)).toEqual(backup("one"));

  // Another message was asked for since: the first one stays where it is.
  page.backUpRewind(chat, backup("three", "other")).refuse();
  expect(page.leftRewind(chat)).toBeNull();
  expect(localStorage.length).toBe(0);
});

it("keeps the exact saved rewind when a window already open retries and is refused", async () => {
  const first = await openPage();
  const other = await openPage();
  const original = { ...backup("first"), throughOrdinal: 2 };
  first.backUpRewind(chat, original);
  const retry = other.backUpRewind(chat, backup("retry"));
  retry.refuse();
  expect(other.leftRewind(chat)).toBeNull();
  expect((await openPage()).leftRewind(chat)).toEqual(original);
  expect(first.takeRewind(chat, original.requestId)).toBe(true);
});

it("leaves a recoverable copy if restoring a refused retry fails", async () => {
  (await openPage()).backUpRewind(chat, backup("first"));
  const retry = (await openPage()).backUpRewind(chat, backup("retry"));
  vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("No room", "QuotaExceededError");
  });
  expect(retry.refuse).toThrow(/save a copy/i);
  expect((await openPage()).leftRewind(chat)).toEqual(retry.pending);
});

it("recognizes a completed first try after retrying and reloading before either reply", async () => {
  const page = await openPage();
  page.backUpRewind(chat, backup("other", "different-message"));
  page.backUpRewind(chat, backup("first"));
  page.backUpRewind(chat, backup("second"));
  const next = await openPage();
  const saved = next.leftRewind(chat)!;
  const { thread } = makeThreadProjectionFixture();
  const reconnect = (id: string) =>
    next.rewindEnd(
      {
        thread: { ...thread, rollbackRequestId: CommandId.make(id) },
        runs: [],
        messages: [],
      },
      saved,
    );
  expect(reconnect("other")).toBeNull();
  expect(reconnect("first")).toBe("gone");
  expect(next.takeRewind(chat, saved.requestId)).toBe(true);
  expect((await openPage()).leftRewind(chat)).toBeNull();
});

it("a late refusal cannot overwrite a newer rewind in another window", async () => {
  (await openPage()).backUpRewind(chat, backup("first"));
  const page = await openPage();
  const other = await openPage();
  const retry = page.backUpRewind(chat, backup("retry"));
  const latest = backup("latest", "different-message");
  other.backUpRewind(chat, latest);
  retry.refuse();
  expect((await openPage()).leftRewind(chat)).toEqual(latest);
  expect(page.leftRewind(chat)).toBeNull();
});

it("a refused retry cannot restore a backup another window already took", async () => {
  (await openPage()).backUpRewind(chat, backup("first"));
  const page = await openPage();
  const other = await openPage();
  expect(other.takeRewind(chat, CommandId.make("first"))).toBe(true);
  page.backUpRewind(chat, backup("retry")).refuse();
  expect((await openPage()).leftRewind(chat)).toBeNull();
});

it("stops before removing a message when its backup cannot be saved", async () => {
  (await openPage()).backUpRewind(chat, backup("first"));
  const page = await openPage();
  vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("No room", "QuotaExceededError");
  });
  expect(() => page.backUpRewind(chat, backup("next"))).toThrow(/save a copy/i);
  expect(page.leftRewind(chat)).toEqual(backup("first"));
  expect((await openPage()).leftRewind(chat)).toEqual(backup("first"));
});

it("tells from the chat how the rewind ended", async () => {
  const { rewindEnd } = await openPage();
  const base = makeThreadProjectionFixture();
  const run = (ordinal: number, status: string) => ({
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    status,
  });
  const end = (
    thread: Partial<typeof base.thread>,
    runs: ReadonlyArray<ReturnType<typeof run>>,
    messages: ReadonlyArray<string> = [],
  ) =>
    rewindEnd(
      {
        thread: { ...base.thread, ...thread },
        runs: runs as never,
        messages: messages.map((id) => ({ id })) as never,
      },
      backup("one"),
    );
  const ours = { rollbackRequestId: CommandId.make("one") };
  const done = [run(1, "completed"), run(2, "rolled_back"), run(3, "rolled_back")];
  expect(end(ours, done, ["sent"])).toBe("gone");
  // A chat loaded afterwards no longer lists what it went back over, but what came since.
  expect(end(ours, [run(1, "completed"), run(4, "running")])).toBe("gone");
  expect(end(ours, [])).toBe("gone");
  // Still going, also when the message is too far up to be loaded.
  expect(end(ours, [run(1, "completed"), run(2, "completed")], ["sent"])).toBeNull();
  expect(end(ours, [run(3, "completed")])).toBeNull();
  // The computer never got it, or went back for somebody else.
  expect(end({}, done, ["sent"])).toBeNull();
  expect(end({ rollbackRequestId: CommandId.make("other") }, done)).toBeNull();
  expect(
    end({ ...ours, rollbackFailure: { requestId: CommandId.make("one"), message: "No" } }, done),
  ).toBe("failed");
});
