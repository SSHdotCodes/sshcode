import { assert, it } from "@effect/vitest";
import {
  v2ThreadShell as row,
  v2Projection,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import {
  applyShellStreamEvent,
  mergeShellSnapshotProjects,
} from "../../../../packages/client-runtime/src/state/shellReducer.ts";
import {
  EventId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { layerCursorMemory } from "./EventLogCompaction.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { ProjectStoreV2 } from "./ProjectStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import { OrchestrationEventStore, layer } from "../persistence/OrchestrationEventStore.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { announceBoxChange } from "../sessionBoxes/boxNamerCache.ts";
import { subscribeOrchestrationV2Shell } from "../ws.ts";

const fixture = Effect.gen(function* () {
  const events = yield* OrchestrationEventStore;
  const changes = yield* PubSub.unbounded<never>();
  const state = {
    current: { ...row, title: "zero", boxName: "old" } as OrchestrationV2ThreadShell,
    read: (id: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
      Effect.succeed(id === row.id ? state.current : null),
    pumps: 0,
    interruptPumpStart: false,
  };
  const management = {
    readShellSnapshot: () =>
      Effect.succeed(
        Effect.succeed({
          schemaVersion: 1,
          threads: [state.current],
          archivedThreads: [],
        }),
      ),
    getThreadShell: (id: ThreadId) => state.read(id),
  } as unknown as ThreadManagementService["Service"];
  const connect = (replay = events.readShellChanges) =>
    subscribeOrchestrationV2Shell({}).pipe(
      Effect.provideService(OrchestrationEventStore, {
        ...events,
        latestApplicationSequence: Effect.suspend(() =>
          state.interruptPumpStart ? Effect.interrupt : events.latestApplicationSequence,
        ),
        readShellChanges: replay,
        streamProjectedApplicationEvents(input) {
          state.pumps++;
          return events.streamProjectedApplicationEvents(input);
        },
      }),
      Effect.provideService(ThreadManagementService, management),
      Effect.provideService(ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService, {} as ProjectService["Service"]),
      Effect.provideService(ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
      } as unknown as ProjectEnrichmentService["Service"]),
    );
  const collect = <E>(stream: Stream.Stream<OrchestrationV2ShellStreamItem, E>) =>
    Effect.gen(function* () {
      const q = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const fiber = yield* Effect.forkChild(
        stream.pipe(Stream.runForEach((e) => Queue.offer(q, e))),
        { startImmediately: true },
      );
      yield* TestClock.adjust(0);
      return { q, fiber };
    });
  const publish = (title: string, threadId = row.id, eventId = title) =>
    Effect.gen(function* () {
      if (threadId === row.id) state.current = { ...state.current, title };
      const items = yield* events.appendAgentEvents({
        events: [
          {
            type: "thread.metadata-updated",
            threadId,
            id: EventId.make(eventId),
            occurredAt: row.updatedAt,
            payload: { ...v2Projection.thread, id: threadId, title },
          },
        ],
      });
      yield* events.publishCommitted(items);
    });
  return { state, events, connect, collect, publish };
});
const persistence = Layer.merge(layer, layerCursorMemory()).pipe(Layer.provideMerge(layerMemory));

const reduce = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>) => {
  let snapshot: import("@t3tools/contracts").OrchestrationV2ShellSnapshot | null = null;
  const seen = [];
  for (const item of items) {
    if (item.kind === "snapshot")
      snapshot = mergeShellSnapshotProjects(
        snapshot,
        item.snapshot,
        item.resolvedRepositoryIdentityRoots === undefined
          ? undefined
          : { resolvedRepositoryIdentityRoots: item.resolvedRepositoryIdentityRoots },
      );
    else if (snapshot && item.kind !== "synchronized")
      snapshot = applyShellStreamEvent(snapshot, item);
    seen.push([item.kind, snapshot?.threads[0]?.title, snapshot?.threads[0]?.boxName]);
  }
  return { seen, row: snapshot?.threads[0] };
};

it.effect("a delayed decoration cannot overwrite a newer delta", () =>
  Effect.gen(function* () {
    const { state, connect, collect, publish } = yield* fixture;
    const slow = yield* Deferred.make<void>();
    let first = true;
    state.read = () => {
      if (!first) return Effect.succeed(state.current);
      first = false;
      return Deferred.await(slow).pipe(Effect.as(state.current));
    };
    const { q } = yield* collect(yield* connect());
    announceBoxChange(row.id);
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(300);
    assert.isFalse(first);
    state.current = { ...state.current, boxName: "new", latestRequest: "new request" };
    yield* publish("one");
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(300);
    const early = yield* Queue.clear(q);
    yield* Deferred.succeed(slow, undefined);
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(300);
    const result = reduce([...early, ...(yield* Queue.clear(q))]);
    assert.equal(early.at(-1)?.kind, "thread.updated", JSON.stringify(result.seen));
    assert.deepEqual(
      [result.row?.boxName, result.row?.latestRequest],
      ["new", "new request"],
      JSON.stringify(result.seen),
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a name read while an update was still being read reaches the client", () =>
  Effect.gen(function* () {
    const { state, connect, collect, publish } = yield* fixture;
    const update = yield* Deferred.make<void>();
    const decoration = yield* Deferred.make<void>();
    const waits = [update, decoration];
    state.read = () =>
      Effect.suspend(() => {
        const found = state.current;
        const wait = waits.shift();
        return wait === undefined
          ? Effect.succeed(found)
          : Deferred.await(wait).pipe(Effect.as(found));
      });
    const { q } = yield* collect(yield* connect());
    yield* publish("one");
    yield* TestClock.adjust(300);
    assert.lengthOf(waits, 1);
    state.current = { ...state.current, boxName: "new" };
    announceBoxChange(row.id);
    yield* TestClock.adjust(300);
    assert.lengthOf(waits, 0);
    yield* Deferred.succeed(update, undefined);
    yield* TestClock.adjust(300);
    yield* Deferred.succeed(decoration, undefined);
    yield* TestClock.adjust(300);
    const result = reduce(yield* Queue.clear(q));
    assert.deepEqual(
      [result.row?.title, result.row?.boxName],
      ["one", "new"],
      JSON.stringify(result.seen),
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("a re-read cannot cause dedupe to hide the final title", () =>
  Effect.gen(function* () {
    const { state, connect, collect, publish } = yield* fixture;
    const slow = yield* Deferred.make<void>();
    const other = ThreadId.make("slow");
    state.read = (id) =>
      id === other ? Deferred.await(slow).pipe(Effect.as(null)) : Effect.succeed(state.current);
    const { q } = yield* collect(yield* connect());
    yield* publish("one");
    yield* publish("other", other);
    yield* TestClock.adjust(300);
    yield* publish("two");
    announceBoxChange(row.id);
    yield* TestClock.adjust(300);
    yield* Deferred.succeed(slow, undefined);
    yield* TestClock.adjust(0);
    yield* publish("one", row.id, "revert");
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(300);
    const result = reduce(yield* Queue.clear(q));
    assert.equal(result.row?.title, state.current.title, JSON.stringify(result.seen));
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect.each(["archived", "deleted"] as const)("a replay removal stays removed (%s)", (mode) =>
  Effect.gen(function* () {
    const { state, events, connect, collect, publish } = yield* fixture;
    yield* collect(yield* connect());
    const pause = yield* Deferred.make<void>();
    const stream = yield* connect((input) =>
      Effect.andThen(Deferred.await(pause), events.readShellChanges(input)),
    );
    yield* publish("one");
    const b = yield* collect(stream);
    yield* TestClock.adjust(1);
    yield* publish("two");
    yield* TestClock.adjust(300);
    yield* publish("gone");
    if (mode === "archived") state.current = { ...state.current, archivedAt: row.updatedAt };
    else state.read = () => Effect.succeed(null);
    yield* TestClock.adjust(300);
    yield* Deferred.succeed(pause, undefined);
    yield* TestClock.adjust(300);
    yield* TestClock.adjust(300);
    const result = reduce(yield* Queue.clear(b.q));
    const deltas = result.seen.filter((e) => e[0] !== "snapshot");
    assert.equal(deltas[0]?.[0], "thread.removed");
    assert.isFalse(
      deltas.some((d) => d[0] === "thread.updated"),
      JSON.stringify(deltas),
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "immediate interruption of the pump's initial read does not strand a new subscription",
  () =>
    Effect.gen(function* () {
      const { state, connect, collect, publish } = yield* fixture;
      const stream = yield* connect();
      state.interruptPumpStart = true;
      const a = yield* collect(stream);
      yield* TestClock.adjust(300);
      state.interruptPumpStart = false;
      const b = yield* collect(yield* connect());
      yield* publish("after");
      yield* TestClock.adjust(300);
      yield* TestClock.adjust(300);
      const result = reduce(yield* Queue.clear(b.q));
      assert.equal(
        result.row?.title,
        "after",
        JSON.stringify({ pumps: state.pumps, waiting: !a.fiber.pollUnsafe(), seen: result.seen }),
      );
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);
