import { AtomRegistry } from "effect/reactivity";
import { CommandId, EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createPendingSendManager, type PendingSendStorage } from "./pending-send-manager";
import { PendingSendSchema, type PendingSend } from "./pending-send-model";
import * as Schema from "effect/Schema";

const decodeSend = Schema.decodeUnknownSync(PendingSendSchema);

const registries: AtomRegistry.AtomRegistry[] = [];
function harness(saved: Map<string, PendingSend> = new Map()) {
  const registry = AtomRegistry.make();
  registries.push(registry);
  const storage: PendingSendStorage = {
    load: vi.fn(async () => ({ sends: [...saved.values()], errors: [] })),
    write: vi.fn(async (send) => {
      saved.set(send.id, structuredClone(send));
    }),
    remove: vi.fn(async (send) => {
      saved.delete(send.id);
    }),
  };
  const manager = createPendingSendManager(registry, storage);
  return { manager, storage, saved, registry, sends: () => registry.get(manager.sendsAtom) };
}
const side: PendingSend = {
  id: CommandId.make("side-stable-id"),
  environmentId: EnvironmentId.make("desk"),
  threadId: ThreadId.make("thread"),
  createdAt: "2026-10-20T12:00:00.000Z",
  kind: "side-question",
  prompt: "Did that message arrive?",
};
const answer: PendingSend = {
  id: CommandId.make("answer-stable-id"),
  environmentId: side.environmentId,
  threadId: side.threadId,
  createdAt: side.createdAt,
  kind: "user-input",
  requestId: RuntimeRequestId.make("question"),
  answers: { choice: "Use TypeScript" },
  attachmentsByQuestionId: {
    choice: [
      { type: "image", id: "image", name: "screen.png", mimeType: "image/png", sizeBytes: 42 },
    ],
  },
};
afterEach(() => registries.splice(0).forEach((registry) => registry.dispose()));

describe("durable side questions and card answers", () => {
  it.each([side, answer])(
    "recovers $kind after a killed app with exactly the same wire id and payload",
    async (send) => {
      const first = harness();
      const gate = Promise.withResolvers<void>();
      vi.mocked(first.storage.write).mockImplementationOnce(async (value) => {
        await gate.promise;
        first.saved.set(value.id, structuredClone(value));
      });
      const writing = first.manager.enqueue(send);
      expect(first.sends()).toEqual([]);
      gate.resolve();
      await writing;
      const next = harness(first.saved);
      await next.manager.load();
      expect(next.sends()).toEqual([send]);
      expect(decodeSend(next.sends()[0])).toEqual(send);
    },
  );

  it("keeps edited answers and files in the card while an earlier answer awaits delivery", async () => {
    const h = harness();
    const pending = { ...answer, answers: { choice: ["one", "two"] } };
    await h.manager.enqueue(pending);
    const retry = { ...structuredClone(pending), id: CommandId.make("tap-2") };
    expect(await h.manager.enqueue(retry)).toEqual(pending);
    await expect(h.manager.enqueue({ ...retry, answers: { choice: ["one"] } })).rejects.toThrow(
      "already waiting",
    );
    await expect(h.manager.enqueue({ ...retry, attachmentsByQuestionId: {} })).rejects.toThrow(
      "already waiting",
    );
    expect(h.sends()).toEqual([pending]);
    expect(h.storage.write).toHaveBeenCalledTimes(1);
  });

  it("matches a card by computer, thread and request even when IDs contain separators", async () => {
    const h = harness();
    const sibling = {
      ...answer,
      id: CommandId.make("other"),
      environmentId: EnvironmentId.make("desk:shared"),
    };
    await h.manager.enqueue({ ...answer, threadId: ThreadId.make("shared:thread") });
    await h.manager.enqueue(sibling);
    expect(h.sends()).toHaveLength(2);
    await h.manager.clearEnvironment(side.environmentId);
    expect(h.sends()).toEqual([sibling]);
  });

  it("forgets every stored version of a card without publishing its contents to the drain", async () => {
    const other = {
      ...side,
      id: CommandId.make("other"),
      environmentId: EnvironmentId.make("other-computer"),
    };
    const earlier = {
      ...answer,
      id: CommandId.make("old-id"),
      createdAt: "2026-10-20T11:00:00.000Z",
      error: "old",
    };
    const h = harness(new Map([answer, earlier, other].map((s) => [s.id, s])));
    const snapshots: number[] = [];
    const release = h.registry.subscribe(h.manager.sendsAtom, (rows) =>
      snapshots.push(rows.length),
    );
    try {
      await h.manager.clearEnvironment(side.environmentId);
      expect([...h.saved.values()]).toEqual([other]);
      expect(snapshots.every((length) => length === 0)).toBe(true);
      await h.manager.load();
      expect(h.sends()).toEqual([other]);
    } finally {
      release();
    }
  });

  it("removes all readable sends for the forgotten computer even with a partial read and a failed delete", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    await h.manager.enqueue(answer);
    h.manager.acknowledge(side);
    vi.mocked(h.storage.load).mockResolvedValueOnce({
      sends: [side, answer],
      errors: [new Error("bad file")],
    });
    vi.mocked(h.storage.remove).mockRejectedValueOnce(new Error("disk busy"));
    await expect(h.manager.clearEnvironment(side.environmentId)).rejects.toBeInstanceOf(
      AggregateError,
    );
    expect(h.storage.remove).toHaveBeenCalledTimes(2);
    expect(h.saved.size).toBe(1);
    expect(h.sends()).toEqual([]);
    expect(h.registry.get(h.manager.acknowledgedIdsAtom).size).toBe(0);
    await h.manager.load();
    expect(h.sends()).toEqual([]);
    expect(h.saved.size).toBe(0);
  });

  it("does not remove a new send submitted after forgetting the previous connection", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    const clearing = h.manager.clearEnvironment(side.environmentId);
    const replacement = { ...side, id: CommandId.make("after-reconnect"), prompt: "New question" };
    const sending = h.manager.enqueue(replacement);
    await Promise.all([clearing, sending]);
    expect(h.sends()).toEqual([replacement]);
    expect([...h.saved.values()]).toEqual([replacement]);
  });

  it("keeps a failed disk write out of the queue so the input still owns the content", async () => {
    const h = harness();
    vi.mocked(h.storage.write).mockRejectedValueOnce(new Error("disk full"));
    await expect(h.manager.enqueue(side)).rejects.toThrow("disk full");
    expect(h.sends()).toEqual([]);
  });

  it("keeps the first payload and id when a duplicate tap supplies a new id", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    const result = await h.manager.enqueue({ ...side, id: CommandId.make("new-id") });
    expect(result).toEqual(side);
    expect(h.sends()).toEqual([side]);
    expect(h.storage.write).toHaveBeenCalledTimes(1);
  });

  it("keeps a second slash question in its composer while the first is pending", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    await expect(
      h.manager.enqueue({
        ...side,
        id: CommandId.make("second-question"),
        prompt: "another question",
      }),
    ).rejects.toThrow("already waiting");
    expect(h.sends()).toEqual([side]);
  });

  it("lets a new side question replace one whose delivery failed", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    await h.manager.fail(side, "Side chat is unavailable");
    const replacement = {
      ...side,
      id: CommandId.make("second-question"),
      prompt: "another question",
    };
    await h.manager.enqueue(replacement);
    expect(h.sends()).toEqual([replacement]);
    expect([...h.saved.values()]).toEqual([replacement]);
  });

  it("does not resurrect a delivered question when a late retry arrives", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    await h.manager.remove(side);
    await h.manager.retry(side);
    expect(h.sends()).toEqual([]);
    expect(h.saved.size).toBe(0);
  });

  it("retains a rejected answer and its files across restart, then replaces it durably on retry", async () => {
    const h = harness();
    await h.manager.enqueue(answer);
    await h.manager.fail(answer, "This question is no longer available.");
    const next = harness(h.saved);
    await next.manager.load();
    expect(next.sends()[0]?.error).toBe("This question is no longer available.");
    expect(next.sends()[0]).toMatchObject({
      answers: { choice: "Use TypeScript" },
      attachmentsByQuestionId:
        answer.kind === "user-input" ? answer.attachmentsByQuestionId : undefined,
    });
    const retry = { ...answer, id: CommandId.make("retry-after-rejection") };
    await next.manager.enqueue(retry);
    expect(next.sends()).toEqual([retry]);
    expect([...h.saved.values()]).toEqual([retry]);
  });

  it("accepts the next question while the acknowledged file awaits cleanup", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    h.manager.acknowledge(side);
    expect(h.sends()).toEqual([side]);
    const next = { ...side, id: CommandId.make("next-side-question"), prompt: "next" };
    await h.manager.enqueue(next);
    expect(h.sends()).toEqual([side, next]);
    await h.manager.remove(side);
    expect(h.sends()).toEqual([next]);
    expect([...h.saved.keys()]).toEqual([next.id]);
  });

  it("does not forget an acknowledged send if removing its file fails", async () => {
    const h = harness();
    await h.manager.enqueue(side);
    vi.mocked(h.storage.remove).mockRejectedValueOnce(new Error("file busy"));
    await expect(h.manager.remove(side)).rejects.toThrow("file busy");
    expect(h.sends()).toEqual([side]);
    await h.manager.remove(side);
    expect(h.sends()).toEqual([]);
    const next = harness(h.saved);
    await next.manager.load();
    expect(next.sends()).toEqual([]);
  });

  it("preserves readable pending sends and reports a partial load failure", async () => {
    const h = harness();
    vi.mocked(h.storage.load).mockResolvedValue({
      sends: [side],
      errors: [new Error("unreadable answer")],
    });
    await expect(h.manager.load()).rejects.toThrow("Some pending sends could not be read.");
    expect(h.sends()).toEqual([side]);
  });
});
