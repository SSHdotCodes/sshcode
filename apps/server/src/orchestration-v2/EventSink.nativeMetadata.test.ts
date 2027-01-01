import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerTest = Layer.mergeAll(
  EventSink.layer.pipe(Layer.provide(layerStores)),
  layerStores,
  IdAllocator.layer,
);
const providerInstanceId = ProviderInstanceId.make("antigravity");
const threadId = ThreadId.make("thread:native-metadata-status");

// ACP's record, written through the same run and session-pump paths as Muse's.
const delivered = { sessionId: "acp-1", blocks: { mode: "a".repeat(32) } };

/** A thread with one provider thread holding ACP's delivered record. */
const seedProviderThread = Effect.gen(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const modelSelection = { instanceId: providerInstanceId, model: "gemini" };
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: yield* idAllocator.allocate.project({ fixtureName: "native-metadata-status" }),
    title: "Native metadata",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const thread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread:native-metadata-status"),
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId,
    providerSessionId: ProviderSessionId.make("session:native-metadata-status"),
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "active",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    nativeMetadata: { acpInstructions: delivered },
  };
  const threadUpdate = Effect.fnUntraced(function* (payload: OrchestrationV2ProviderThread) {
    return {
      id: yield* idAllocator.allocate.event({ threadId }),
      type: "provider-thread.updated",
      threadId,
      providerInstanceId,
      occurredAt: now,
      payload,
    } satisfies OrchestrationV2DomainEvent;
  });
  const stored = projections
    .getThreadRecords(threadId, ["providerThreads"])
    .pipe(Effect.map((records) => records.providerThreads[0]));
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: now,
        payload: appThread,
      },
      yield* threadUpdate(thread),
    ],
  });

  return { eventSink, now, thread, threadUpdate, stored };
});

it.effect("attributes background tasks to the run that introduced each one", () =>
  Effect.gen(function* () {
    const { eventSink, thread, threadUpdate, stored } = yield* seedProviderThread;
    const first = RunId.make("run:first");
    const second = RunId.make("run:second");
    const one = { taskId: "one", kind: "monitor" as const };
    const two = { taskId: "two", kind: "command" as const };
    yield* eventSink.write({
      events: [
        { ...(yield* threadUpdate({ ...thread, pendingBackgroundTasks: [one] })), runId: first },
      ],
    });
    const both = { ...thread, pendingBackgroundTasks: [one, two] };
    yield* eventSink.write({ events: [{ ...(yield* threadUpdate(both)), runId: second }] });
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, [
      { ...one, runId: first },
      { ...two, runId: second },
    ]);
    // The session reports the remaining task with no run, then reuses its id in a new session.
    const remaining = { ...thread, pendingBackgroundTasks: [one] };
    yield* eventSink.write({ events: [yield* threadUpdate(remaining)] });
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, [{ ...one, runId: first }]);
    const replacement = { ...remaining, providerSessionId: ProviderSessionId.make("session:next") };
    yield* eventSink.write({ events: [{ ...(yield* threadUpdate(replacement)), runId: second }] });
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, [{ ...one, runId: second }]);
    yield* eventSink.write({
      events: [
        yield* threadUpdate({ ...replacement, pendingBackgroundTasks: [] }),
        { ...(yield* threadUpdate(replacement)), runId: first },
        yield* threadUpdate(replacement),
      ],
    });
    assert.deepEqual((yield* stored)?.pendingBackgroundTasks, [{ ...one, runId: first }]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a status write keeps the stored native metadata and reading of its native session", () =>
  Effect.gen(function* () {
    const { eventSink, thread, threadUpdate, stored } = yield* seedProviderThread;
    // The session pump stores a compaction mark and a smaller reading; the run still holds `thread`.
    const compacted = {
      ...thread,
      nativeMetadata: { acpInstructions: { ...delivered, compacted: true as const } },
      contextUsage: { usedTokens: 31_382 },
    };
    yield* eventSink.write({ events: [yield* threadUpdate(compacted)] });

    // The run's final write carries its older copy; the mark and reading stay, the status lands.
    yield* eventSink.writeWithEffects({
      events: [
        yield* threadUpdate(EventSink.providerThreadStatusWrite({ ...thread, status: "idle" })),
      ],
      effects: [],
    });
    const afterFinal = yield* stored;
    assert.strictEqual(afterFinal?.status, "idle");
    assert.deepStrictEqual(afterFinal?.nativeMetadata, compacted.nativeMetadata);
    assert.strictEqual(afterFinal?.contextUsage?.usedTokens, 31_382);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["before", "after"] as const)(
  "keeps late usage written %s the run's closing snapshots",
  (order) =>
    Effect.gen(function* () {
      const { eventSink, now, thread, threadUpdate, stored } = yield* seedProviderThread;
      const at = (milliseconds: number) => DateTime.add(now, { milliseconds });
      const runId = RunId.make("late-usage-run");
      const report = yield* threadUpdate({
        ...thread,
        status: "idle",
        contextUsage: { usedTokens: 22_521 },
        updatedAt: at(11),
      });
      if (order === "before") yield* eventSink.write({ events: [report] });
      // Both snapshots were buffered before the session emitted its final usage.
      for (const tick of [0, 10]) {
        const snapshot = yield* threadUpdate({
          ...thread,
          contextUsage: { usedTokens: 100 },
          updatedAt: at(tick),
        });
        yield* eventSink.write({ events: [{ ...snapshot, runId }] });
      }
      const closing = EventSink.providerThreadStatusWrite({
        ...thread,
        status: "idle",
        updatedAt: at(15),
      });
      yield* eventSink.writeWithEffects({
        events: [{ ...(yield* threadUpdate(closing)), runId }],
        effects: [],
      });
      if (order === "after") yield* eventSink.write({ events: [report] });
      const result = yield* stored;
      assert.strictEqual(result?.contextUsage?.usedTokens, 22_521);
      assert.strictEqual(result?.status, "idle");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an older run from another provider session gets its own context", () =>
  Effect.gen(function* () {
    const { eventSink, now, thread, threadUpdate, stored } = yield* seedProviderThread;
    yield* eventSink.write({
      events: [
        yield* threadUpdate({
          ...thread,
          updatedAt: DateTime.add(now, { milliseconds: 1 }),
          contextUsage: { usedTokens: 22_521 },
        }),
      ],
    });
    const replaced = yield* threadUpdate({
      ...thread,
      providerSessionId: ProviderSessionId.make("session:replacement"),
      contextUsage: { usedTokens: 110 },
    });
    yield* eventSink.write({ events: [{ ...replaced, runId: RunId.make("replacement") }] });
    assert.strictEqual((yield* stored)?.contextUsage?.usedTokens, 110);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a compaction can clear usage in the same clock tick", () =>
  Effect.gen(function* () {
    const { eventSink, thread, threadUpdate, stored } = yield* seedProviderThread;
    const runId = RunId.make("same-tick");
    yield* eventSink.write({
      events: [yield* threadUpdate({ ...thread, contextUsage: { usedTokens: 500_000 } })],
    });
    const reset = yield* threadUpdate({ ...thread, contextUsage: null });
    yield* eventSink.write({ events: [{ ...reset, runId }] });
    assert.isNull((yield* stored)?.contextUsage);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an adapter update after a session-scoped one is written as sent", () =>
  Effect.gen(function* () {
    const { eventSink, thread, threadUpdate, stored } = yield* seedProviderThread;
    yield* eventSink.write({
      events: [yield* threadUpdate({ ...thread, contextUsage: { usedTokens: 500_000 } })],
    });
    // The run's in-turn update starts from its older copy and removes a key on purpose.
    const inTurn = { ...thread, nativeMetadata: {}, contextUsage: { usedTokens: 30_000 } };
    yield* eventSink.writeWithEffects({ events: [yield* threadUpdate(inTurn)], effects: [] });
    const after = yield* stored;
    assert.deepStrictEqual(after?.nativeMetadata, {});
    assert.strictEqual(after?.contextUsage?.usedTokens, 30_000);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a status write for a replaced native session writes its own metadata", () =>
  Effect.gen(function* () {
    const { eventSink, thread, threadUpdate, stored } = yield* seedProviderThread;
    const nativeThreadRef = {
      driver: ProviderDriverKind.make("antigravity"),
      nativeId: "acp-2",
      strength: "strong" as const,
    };
    const replaced = {
      ...thread,
      nativeThreadRef,
      nativeMetadata: { acpInstructions: { sessionId: "acp-2" } },
      contextUsage: null,
    };
    yield* eventSink.write({
      events: [yield* threadUpdate(EventSink.providerThreadStatusWrite(replaced))],
    });
    const after = yield* stored;
    assert.deepStrictEqual(after?.nativeThreadRef, nativeThreadRef);
    assert.deepStrictEqual(after?.nativeMetadata, replaced.nativeMetadata);
    assert.isUndefined(after?.contextUsage ?? undefined);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop's settle keeps a mark and reading stored after it read the row", () =>
  Effect.gen(function* () {
    const { eventSink, now, thread, threadUpdate, stored } = yield* seedProviderThread;
    // Stop racing a compaction: the settle copies the row it read, a mark and a smaller
    // reading land before it commits, and the command keeps them.
    const read = { ...thread, status: "active" as const };
    const marked = {
      ...read,
      nativeMetadata: { acpInstructions: { sessionId: "acp-1", compacted: true as const } },
      contextUsage: { usedTokens: 31_382 },
    };
    yield* eventSink.write({ events: [yield* threadUpdate(marked)] });
    yield* eventSink.commitCommand({
      commandId: CommandId.make("command:native-metadata-status:stop"),
      threadId,
      commandType: "thread.background-work.settle",
      acceptedAt: now,
      events: [
        yield* threadUpdate(
          EventSink.providerThreadStatusWrite({ ...read, status: "idle" as const }),
        ),
      ],
      effects: [],
    });
    const afterStop = yield* stored;
    assert.strictEqual(afterStop?.status, "idle");
    assert.deepStrictEqual(afterStop?.nativeMetadata, marked.nativeMetadata);
    assert.strictEqual(afterStop?.contextUsage?.usedTokens, 31_382);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.background-work.settle", "run.interrupt", "thread.stop"] as const)(
  "keeps a goal set or cleared after %s read the thread",
  (commandType) =>
    Effect.gen(function* () {
      const { eventSink, now, thread, threadUpdate, stored } = yield* seedProviderThread;
      const active = { objective: "Finish the review", status: "active" as const };
      for (const goal of [active, null]) {
        const snapshot = yield* stored;
        assert.isDefined(snapshot);
        yield* eventSink.write({ events: [yield* threadUpdate({ ...thread, goal })] });
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`command:stop-goal:${goal?.status ?? "clear"}`),
          threadId,
          commandType,
          acceptedAt: now,
          events: [
            yield* threadUpdate(
              EventSink.providerThreadStatusWrite({ ...snapshot!, status: "idle" }),
            ),
          ],
          effects: [],
        });
        const after = yield* stored;
        assert.deepEqual(after?.goal, goal);
        assert.equal(after?.status, "idle");
      }
    }).pipe(Effect.provide(layerTest)),
);
