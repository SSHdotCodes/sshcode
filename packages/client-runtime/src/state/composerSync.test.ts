import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  composerSyncKey,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type WriteDraft,
} from "@t3tools/contracts";
import { draftFingerprint } from "@t3tools/shared/draftFingerprint";
import { applyDraftFrame, startDraftSync, syncableDrafts } from "./composerSync.ts";

const env = EnvironmentId.make("mac");
const id = ThreadId.make("chat");
const rows = (text: string) =>
  text ? new Map([[composerSyncKey(id), text]]) : new Map<string, string>();
function device(
  initial = "",
  saved = "",
  push = async (_input: WriteDraft): Promise<boolean | null> => true,
) {
  let mine: string | null = initial;
  let notify = () => {};
  let receipt = saved;
  const conflict = vi.fn<Parameters<typeof startDraftSync>[0]["conflict"]>();
  const write = vi.fn(push);
  const sync = startDraftSync({
    environmentId: env,
    read: () => (mine === null ? new Map([[composerSyncKey(id), null]]) : rows(mine)),
    apply: (target, text) => {
      if (target !== id) return;
      mine = text;
      notify();
    },
    watch: (listener) => {
      notify = listener;
      return () => {
        notify = () => {};
      };
    },
    readReceipts: () => receipt,
    writeReceipts: (_, raw) => {
      receipt = raw;
    },
    push: write,
    conflictKey: composerSyncKey,
    conflict,
  });
  return {
    sync,
    write,
    edit: (text: string | null) => {
      mine = text;
      notify();
    },
    text: () => mine,
    receipts: () => receipt,
    receive: (text: string) => sync.receive(rows(text)),
    conflict: () => conflict.mock.calls.at(-1)?.[1],
  };
}

describe("cross-device drafts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("does not publish until the first snapshot and coalesces typing", async () => {
    const a = device();
    a.edit("h");
    a.edit("hello");
    await vi.advanceTimersByTimeAsync(500);
    expect(a.write).not.toHaveBeenCalled();
    a.receive("");
    a.edit("hello world");
    await vi.advanceTimersByTimeAsync(359);
    expect(a.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(a.write).toHaveBeenCalledExactlyOnceWith({
      target: id,
      text: "hello world",
      base: "",
    });
    a.receive("hello world");
    a.edit("");
    expect(a.write).toHaveBeenLastCalledWith({
      target: id,
      text: "",
      base: draftFingerprint("hello world"),
    });
  });
  it("never echoes remote edits, clears after a send, and will not resurrect on reconnect", async () => {
    const b = device();
    b.receive("from Mac");
    b.receive("from Mac 🐝");
    expect(b.text()).toBe("from Mac 🐝");
    const cold = device(b.text()!, b.receipts());
    cold.receive("");
    expect(cold.text()).toBe("");
    b.receive("");
    b.receive("");
    await vi.runAllTimersAsync();
    expect(b.text()).toBe("");
    expect(b.write).not.toHaveBeenCalled();
    expect(cold.write).not.toHaveBeenCalled();
  });
  it("keeps offline writing, exposes both versions and rejects stale conflict actions", async () => {
    const a = device();
    a.receive("base");
    a.edit("mine");
    const b = device(a.text()!, a.receipts());
    a.sync.stop();
    b.receive("other");
    const stale = b.conflict();
    expect(stale?.other).toBe("other");
    b.receive("other changed");
    stale?.choose("other");
    expect(b.text()).toBe("mine");
    expect(b.write).not.toHaveBeenCalled();
    b.conflict()?.choose("mine");
    expect(b.write).toHaveBeenCalledExactlyOnceWith({
      target: id,
      text: "mine",
      base: draftFingerprint("other changed"),
    });
    await vi.runAllTimersAsync();
  });
  it("offers a choice on first pairing and applies the other copy without a write", () => {
    const b = device("phone");
    b.receive("Mac");
    expect(b.text()).toBe("phone");
    b.conflict()?.choose("other");
    expect(b.text()).toBe("Mac");
    expect(b.write).not.toHaveBeenCalled();
  });
  it("remembers a send made offline when another tab saves an unrelated chat", () => {
    let saved = "";
    const open = () => {
      let local = rows("sent");
      let change = () => {};
      const push = vi.fn(async (_input: WriteDraft) => null);
      const sync = startDraftSync({
        environmentId: env,
        read: () => local,
        watch: (notify) => {
          change = notify;
          return () => {};
        },
        apply: (target, text) => {
          if (text) local.set(composerSyncKey(target), text);
          else local.delete(composerSyncKey(target));
          change();
        },
        conflict: () => {},
        conflictKey: composerSyncKey,
        readReceipts: () => saved,
        writeReceipts: (_, value) => {
          saved = value;
        },
        push,
      });
      sync.receive(rows("sent"));
      return {
        sync,
        clear: () => {
          local = rows("");
          change();
        },
      };
    };
    const first = open();
    const second = open();
    first.clear();
    first.sync.stop();
    second.sync.receive(
      new Map([...rows("sent"), [composerSyncKey(ThreadId.make("other")), "other text"]]),
    );
    second.sync.stop();

    const reopened = device("", saved);
    reopened.receive("sent");
    expect(reopened.text()).toBe("");
    expect(reopened.write).toHaveBeenCalledWith({
      target: id,
      base: draftFingerprint("sent"),
      text: "",
    });
    reopened.sync.stop();
  });
  it("does not clear a newer remote edit when an offline send reconnects", () => {
    const a = device();
    a.receive("old");
    a.sync.stop();
    const b = device("old", a.receipts());
    b.edit("");
    b.sync.stop();
    const c = device("", b.receipts());
    c.receive("new");
    expect(c.text()).toBe("new");
    expect(c.write).not.toHaveBeenCalled();
    const d = device("", b.receipts());
    d.receive("old");
    expect(d.write).toHaveBeenCalledExactlyOnceWith({
      target: id,
      text: "",
      base: draftFingerprint("old"),
    });
  });
  it("asks nothing when the draft was cleared by sending it here, also after a restart", async () => {
    const a = device();
    a.receive("first message");
    a.edit("");
    // The send reached the server, but the line dropped before this device heard of it.
    a.edit("next message");
    a.sync.stop();
    const b = device("next message", a.receipts());
    b.receive("");
    expect(b.conflict()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(360);
    expect(b.write).toHaveBeenCalledExactlyOnceWith({ target: id, text: "next message", base: "" });
    // Cleared elsewhere while this device was still writing on it: that is for the user to say.
    const c = device();
    c.receive("draft");
    c.edit("draft, longer");
    c.receive("");
    expect(c.conflict()?.other).toBe("");
  });
  it("preserves a clear while the previous write is still awaiting acknowledgement", async () => {
    let finish: (ok: boolean) => void = () => {};
    const b = device(
      "",
      "",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    b.receive("");
    b.edit("typed");
    b.sync.flush();
    b.edit("");
    b.receive("typed");
    expect(b.text()).toBe("");
    expect(b.write).toHaveBeenLastCalledWith({
      target: id,
      base: draftFingerprint("typed"),
      text: "",
    });
    finish(true);
    await vi.runAllTimersAsync();
    expect(b.text()).toBe("");
  });
  it.each([true, null])(
    "a change to another chat cannot roll back a write before its echo (reply %s)",
    async (reply) => {
      const a = device("", "", async () => reply);
      a.receive("");
      a.edit("on its way");
      a.sync.flush();
      if (!reply) a.edit("");
      await vi.advanceTimersByTimeAsync(0);

      // The phone's other chat was already on the subscription before this write.
      const other = ThreadId.make("another");
      const frame = { type: "change", draft: { target: other, text: "elsewhere" } } as const;
      a.sync.receive(applyDraftFrame(rows(""), frame), frame.type);
      expect(a.text()).toBe(reply ? "on its way" : "");
      a.receive("on its way");
      expect(a.text()).toBe(reply ? "on its way" : "");
      if (!reply)
        expect(a.write).toHaveBeenLastCalledWith({
          target: id,
          text: "",
          base: draftFingerprint("on its way"),
        });
      a.sync.stop();
    },
  );
  it("does not briefly put a sent draft back when both replies beat the subscription", async () => {
    const a = device();
    a.receive("");
    a.edit("sent");
    a.sync.flush();
    await vi.advanceTimersByTimeAsync(0);
    a.edit("");
    await vi.advanceTimersByTimeAsync(0);
    expect(a.write).toHaveBeenCalledTimes(2);
    a.sync.receive(rows("sent"), "change");
    expect(a.text()).toBe("");
    a.sync.receive(rows(""), "change");
    a.sync.receive(rows("from the phone"), "change");
    expect(a.text()).toBe("from the phone");
    a.sync.stop();
  });
  it.each([true, null])(
    "does not bring back a sent message whose files were added while its text was syncing (reply %s)",
    async (reply) => {
      let answer = (_accepted: boolean | null) => {};
      const a = device(
        "",
        "",
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      a.receive("");
      a.edit("first line");
      await vi.advanceTimersByTimeAsync(360);
      expect(a.write).toHaveBeenCalledOnce();
      a.edit(null);
      a.receive("first line");
      answer(reply);
      await vi.advanceTimersByTimeAsync(0);
      a.edit("");
      expect(a.text()).toBe("");
      expect(a.write).toHaveBeenLastCalledWith({
        target: id,
        text: "",
        base: draftFingerprint("first line"),
      });
    },
  );
  it("keeps newer writing from another device when a message with files is sent", async () => {
    const a = device();
    a.receive("");
    a.edit("first line");
    await vi.advanceTimersByTimeAsync(360);
    a.edit(null);
    a.receive("first line");
    a.receive("written on the Mac");
    a.edit("");
    expect(a.text()).toBe("written on the Mac");
  });
  it("does not bring back a sent message when its in-flight write drops, retries, and then lands on reconnect", async () => {
    let answer = (_accepted: boolean | null) => {};
    let attempt = 0;
    const a = device("", "", () =>
      ++attempt === 1
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(true),
    );
    a.receive("");
    a.edit("already sent");
    await vi.advanceTimersByTimeAsync(360);
    expect(a.write).toHaveBeenCalledTimes(1);
    // User sends while the write is still in flight; the socket drops right after the server
    // committed "already sent", so the client gets a transport failure (null).
    a.edit("");
    answer(null);
    // Retry timer fires before the reconnect snapshot arrives.
    await vi.advanceTimersByTimeAsync(2000);
    // Socket reconnects and delivers the server's snapshot containing "already sent".
    a.receive("already sent");
    expect(a.text()).toBe("");
    expect(a.write).toHaveBeenLastCalledWith({
      target: id,
      text: "",
      base: draftFingerprint("already sent"),
    });
  });
  it("does not bring back a sent message if the app restarts before its in-flight write echoes back", async () => {
    const a = device("", "", () => new Promise(() => {}));
    a.receive("");
    a.edit("sent before restart");
    await vi.advanceTimersByTimeAsync(360);
    a.edit(null);
    a.edit("");
    const savedReceipts = a.receipts();
    a.sync.stop();

    const restarted = device("", savedReceipts);
    restarted.receive("sent before restart");
    expect(restarted.text()).toBe("");
    expect(restarted.write).toHaveBeenLastCalledWith({
      target: id,
      text: "",
      base: draftFingerprint("sent before restart"),
    });
  });
  it("does not bring back an earlier revision that committed before a newer revision was sent", async () => {
    let attempt = 0;
    const a = device("", "", async () => {
      attempt += 1;
      // 1st write ("draft v1") commits on server right before the reply drops (null);
      // 2nd write ("draft v2") fails CAS (false) because the server holds "draft v1";
      // 3rd write (clear with base=H("draft v1")) succeeds.
      return attempt === 1 ? null : attempt !== 2;
    });
    a.receive("");
    a.edit("draft v1");
    await vi.advanceTimersByTimeAsync(360);
    a.edit("draft v2");
    await vi.advanceTimersByTimeAsync(360);
    a.edit("");
    // Subscription / reconnect snapshot delivers the earlier "draft v1" revision.
    a.receive("draft v1");
    expect(a.text()).toBe("");
    expect(a.write).toHaveBeenLastCalledWith({
      target: id,
      text: "",
      base: draftFingerprint("draft v1"),
    });
  });
  it("does not bring back the first words of a message finished and sent offline", async () => {
    // The first write lands but its reply is lost with the connection. Every pause while
    // writing on offline fails another one.
    const a = device("", "", async () => null);
    a.receive("");
    const words = "the first words land and the rest is written and sent without a connection";
    let text = "";
    for (const word of words.split(" ")) {
      text += (text && " ") + word;
      a.edit(text);
      await vi.advanceTimersByTimeAsync(400);
    }
    a.edit("");
    a.sync.stop();

    const restarted = device("", a.receipts());
    restarted.receive("the");
    expect(restarted.text()).toBe("");
    expect(restarted.write).toHaveBeenLastCalledWith({
      target: id,
      text: "",
      base: draftFingerprint("the"),
    });
  });
  it.each(["in the open app", "after a restart"])(
    "does not take its own clear for another device's when a sent message's answer is lost, %s",
    async (when) => {
      const a = device("", "", async ({ text }) => (text === "sent words" ? true : null));
      a.receive("");
      a.edit("sent words");
      await vi.advanceTimersByTimeAsync(400);
      a.receive("sent words");
      // Sent: the clear reaches the server, its answer does not come back.
      a.edit("");
      expect(a.write).toHaveBeenLastCalledWith(expect.objectContaining({ text: "" }));
      await vi.advanceTimersByTimeAsync(10);
      a.edit("the next message");
      const b = when === "after a restart" ? device(a.text()!, a.receipts()) : a;
      b.receive("");
      expect(b.conflict() ?? null).toBeNull();
      await vi.advanceTimersByTimeAsync(400);
      expect(b.write).toHaveBeenLastCalledWith({ target: id, text: "the next message", base: "" });
      expect(b.text()).toBe("the next message");
    },
  );
  it("retries transport failure without dropping more recent edits", async () => {
    let attempts = 0;
    const b = device("", "", async () => (++attempts === 1 ? null : true));
    b.receive("");
    b.edit("one");
    await vi.advanceTimersByTimeAsync(410);
    b.edit("two");
    await vi.advanceTimersByTimeAsync(2000);
    expect(b.write).toHaveBeenCalledTimes(2);
    expect(b.write).toHaveBeenLastCalledWith({ target: id, base: "", text: "two" });
    b.receive("two");
    b.receive("new");
    expect(b.text()).toBe("new");
  });
  it("protects attachments, other computers, queued edits, questions and unbound drafts", () => {
    const drafts = syncableDrafts(
      env,
      {
        "mac:chat": "this",
        "mac:thread:project:example": "scoped",
        "mac:rich": "t3-context://image/x",
        "tower:chat": "hidden",
        "new-task:123": "private",
        "mac:chat~queued-edit~abc": "queued",
        "queued-edit:mac:chat:run": "queued",
        "%22mac%22:question-123": "answer",
        "mac:files": "file",
      },
      (v) => (v === "file" ? null : v),
    );
    expect([...drafts].map(([key, text]) => [JSON.parse(key), text])).toEqual([
      ["chat", "this"],
      ["thread:project:example", "scoped"],
      ["rich", null],
      ["files", null],
    ]);
    const b = device();
    b.edit(null);
    b.receive("incoming");
    expect(b.text()).toBeNull();
  });
  it("keeps separate unsent chats in one project, independent of thread ids", () => {
    const projectId = ProjectId.make("project");
    const createdAt = "2026-12-11T19:00:00.000Z";
    const drafts = syncableDrafts(
      env,
      { first123: "one", second123: "two", "mac:first123": "chat", bad: "invalid" },
      (v) => v,
      (draftId) => ({ projectId, createdAt, draftId }),
    );
    expect(drafts.size).toBe(3);
    expect(drafts.get(composerSyncKey({ draftId: "first123", projectId, createdAt }))).toBe("one");
    expect(drafts.get(composerSyncKey(ThreadId.make("first123")))).toBe("chat");
  });
  it("does not publish a deletion when the local store cannot import a project draft", async () => {
    const target = {
      draftId: "blocked_id",
      projectId: ProjectId.make("moved"),
      createdAt: "2026-12-11T21:00:00.000Z",
    };
    let notify = () => {};
    const push = vi.fn(async () => true);
    const session = startDraftSync({
      environmentId: env,
      read: () => rows(""),
      watch: (fn) => {
        notify = fn;
        return () => {};
      },
      apply: () => {},
      conflictKey: composerSyncKey,
      conflict: () => {},
      push,
      readReceipts: () => null,
      writeReceipts: () => {},
    });
    session.receive(new Map([[composerSyncKey(target), "preserve"]]));
    notify();
    await vi.runAllTimersAsync();
    expect(push).not.toHaveBeenCalled();
    session.stop();
  });
  it("replaces stale entries on reconnect and applies a change only to the specified chat", () => {
    const initial = applyDraftFrame(rows("stale"), {
      type: "snapshot",
      drafts: [{ target: ThreadId.make("two"), text: "other" }],
    });
    const value = applyDraftFrame(initial, {
      type: "change",
      draft: { target: id, text: "here" },
    });
    expect([...value.values()]).toEqual(["other", "here"]);
    expect(applyDraftFrame(value, { type: "change", draft: { target: id, text: "" } })).toEqual(
      initial,
    );
  });
});
