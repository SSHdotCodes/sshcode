// The live chat list as several clients follow it at once: one projector reads the changed rows,
// and each client takes them at its own pace.
import { assert, it } from "@effect/vitest";
import {
  type ApplicationStoredEvent,
  ProjectId,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { v2ThreadShell } from "../../../packages/client-runtime/src/state/orchestrationV2TestFixtures.ts";
import * as EventLogCompaction from "./orchestration-v2/EventLogCompaction.ts";
import { ProjectionStoreReadError } from "./orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "./ws.ts";

const TestLayer = Layer.merge(
  OrchestrationEventStore.layer,
  EventLogCompaction.layerCursorMemory(),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const NOW = "2026-01-05T00:00:00.000Z";
const chat = (name: string) => ThreadId.make(`chat:${name}`);

/** A server whose chats are `rows`; `change` commits an event for each chat it names. */
const makeServer = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const sql = yield* SqlClient.SqlClient;
  const updates = yield* PubSub.unbounded();
  const rows = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const reads: string[] = [];
  const damaged = new Set<ThreadId>();
  let setReads = 0;
  let version = 0;

  const threadManagement = {
    readShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<ThreadId> }) =>
      Effect.sync(() => {
        const ids = options?.threadIds;
        if (ids) setReads += 1;
        return Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          // Omit stopped chats to exercise the fallback for a missing row.
          threads: [...rows.values()].filter(
            (row) => row.activeRunId !== null && ids?.includes(row.id),
          ),
          archivedThreads: [],
        });
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.gen(function* () {
        reads.push(threadId);
        if (damaged.has(threadId))
          yield* Schema.decodeUnknownEffect(Schema.Literal("known"))("of-2027").pipe(
            Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
          );
        return rows.get(threadId) ?? null;
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];

  const insertEvent = (kind: "project" | "thread", id: string, type: string) =>
    sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`event:${(version += 1)}`}, ${kind}, ${id}, ${version}, ${type}, ${NOW}, 'server',
        '{}', '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map((inserted) => inserted[0]!.sequence));

  const change = (...names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const events: Array<ApplicationStoredEvent> = [];
      for (const name of names) {
        const threadId = chat(name);
        const sequence = yield* insertEvent("thread", threadId, "turn-item.updated");
        const row = rows.get(threadId) ?? { ...v2ThreadShell, id: threadId };
        rows.set(threadId, { ...row, title: `${name} at ${sequence}` });
        events.push({ sequence, event: { type: "turn-item.updated", threadId } } as never);
      }
      yield* store.publishCommitted(events);
    });

  /** Leaves a chat's row as deleting it does: marked, with the deletion as its newest event. */
  const remove = (name: string, state: "archived" | "deleted") =>
    Effect.gen(function* () {
      const threadId = chat(name);
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${threadId}, 'project:a', ${name}, 'codex', 'full-access', 'default', ${NOW}, ${NOW},
          ${state === "archived" ? NOW : null}, ${state === "deleted" ? NOW : null}, '{}'
        )
      `;
      return yield* insertEvent("thread", threadId, `thread.${state}`);
    });

  /** Opens a client's subscription, and returns what gives its next chunk. */
  const subscribe = Effect.fnUntraced(function* (input: OrchestrationV2SubscribeShellInput) {
    const stream = yield* subscribeOrchestrationV2Shell(input).pipe(
      Effect.provideService(ThreadManagement.ThreadManagementService, threadManagement),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      } as unknown as ProjectStore.ProjectStoreV2["Service"]),
      Effect.provideService(ProjectService.ProjectService, {
        getShell: (projectId: ProjectId) =>
          Effect.succeedSome({
            id: projectId,
            title: projectId,
            workspaceRoot: `/tmp/${projectId}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: NOW,
            updatedAt: NOW,
          } satisfies OrchestrationProjectShell),
      } as unknown as ProjectService.ProjectService["Service"]),
      Effect.provideService(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      } as ProjectEnrichment.ProjectEnrichmentService["Service"]),
    );
    const pull = yield* Stream.toPull(stream);
    // Virtual time runs while the client waits: the projector's batching is time.
    const next: Effect.Effect<ReadonlyArray<OrchestrationV2ShellStreamItem>> = Effect.gen(
      function* () {
        const pending = yield* Effect.forkChild(pull);
        while (pending.pollUnsafe() === undefined) yield* TestClock.adjust("25 millis");
        return yield* Fiber.join(pending);
      },
    ).pipe(Effect.orDie);
    return next;
  });

  /** Connects a client, and returns once its live tail runs. */
  const connect = Effect.gen(function* () {
    const next = yield* subscribe({});
    assert.equal((yield* next)[0]?.kind, "snapshot");
    yield* insertEvent("project", `project:start:${version}`, "project.deleted");
    const [started] = yield* next;
    assert.equal(started?.kind, "project.removed");
    return next;
  });

  return { change, connect, remove, subscribe, rows, reads, damaged, setReads: () => setReads };
});

const titles = (items: ReadonlyArray<OrchestrationV2ShellStreamItem>) =>
  items.map((item) => (item.kind === "thread.updated" ? item.thread.title : item.kind));

it.effect("reads a changed row once and gives every client the same one", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const window = yield* server.connect;
    const phone = yield* server.connect;
    yield* server.change("a");
    const inWindow = yield* window;
    const onPhone = yield* phone;
    assert.lengthOf(inWindow, 1);
    // The same object, so its size and its JSON are worked out once too.
    assert.strictEqual(onPhone[0], inWindow[0]);
    assert.deepEqual(server.reads, [chat("a")]);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a chat that cannot be read costs the live list only that chat", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const window = yield* server.connect;
    server.damaged.add(chat("damaged"));
    yield* server.change("damaged");
    yield* TestClock.adjust("1 second");
    yield* server.change("damaged", "a");
    assert.deepEqual(titles(yield* window), [server.rows.get(chat("a"))!.title]);
    assert.include(server.reads, chat("damaged"));
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a client busy with its last chunk then gets each chat's newest row, in order", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const window = yield* server.connect;
    const phone = yield* server.connect;
    const inWindow: Array<OrchestrationV2ShellStreamItem> = [];
    for (const name of ["a", "b", "a", "c"]) {
      yield* server.change(name);
      inWindow.push(...(yield* window));
    }
    // The window kept up, so it saw every state; the phone took nothing meanwhile.
    const [firstA, b, secondA, c] = titles(inWindow);
    assert.notStrictEqual(firstA, secondA);
    assert.deepEqual(titles(yield* phone), [b, secondA, c]);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("reads no row while no client is ready for one, and then only the newest", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const phone = yield* server.connect;
    for (let round = 0; round < 5; round += 1) {
      yield* server.change("a");
      yield* TestClock.adjust("1 second");
    }
    assert.isEmpty(server.reads);
    const [latest] = titles(yield* phone);
    assert.equal(latest, server.rows.get(chat("a"))!.title);
    assert.deepEqual(server.reads, [chat("a")]);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("reads many changed running chats together, and long or stopped ones on their own", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const running = ["a", "b", "c", "d", "long"];
    for (const name of running)
      server.rows.set(chat(name), {
        ...v2ThreadShell,
        id: chat(name),
        activeRunId: `run:${name}` as never,
        itemCount: name === "long" ? 5_000 : 10,
      });
    server.rows.set(chat("stopped"), {
      ...v2ThreadShell,
      id: chat("stopped"),
      activeRunId: null,
    });
    const window = yield* server.connect;
    const changed = [...running, "stopped"];
    yield* server.change(...changed);
    assert.deepEqual(
      titles(yield* window),
      changed.map((name) => server.rows.get(chat(name))!.title),
    );
    assert.equal(server.setReads(), 1);
    assert.sameMembers(server.reads, [chat("long"), chat("stopped")]);

    // One changed chat needs no group read.
    yield* server.change("a");
    assert.deepEqual(titles(yield* window), [server.rows.get(chat("a"))!.title]);
    assert.equal(server.setReads(), 1);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a few chats changing among many working ones keep sharing a read", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    for (let i = 0; i < 80; i++) {
      const id = chat(String(i));
      server.rows.set(id, { ...v2ThreadShell, id, activeRunId: `run:${i}` as never });
    }
    const window = yield* server.connect;
    for (const names of [
      ["2", "4", "5", "7"],
      ["7", "8", "10", "11"],
    ]) {
      yield* server.change(...names);
      assert.deepEqual(
        titles(yield* window),
        names.map((name) => server.rows.get(chat(name))!.title),
      );
    }
    assert.deepEqual(server.reads, []);
    assert.equal(server.setReads(), 2);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("goes back to single reads when most running chats are long", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const names = ["a", "b", "c", "d", "e"];
    for (const name of names)
      server.rows.set(chat(name), {
        ...v2ThreadShell,
        id: chat(name),
        activeRunId: `run:${name}` as never,
        itemCount: 5_000,
      });
    const window = yield* server.connect;
    for (let round = 0; round < 3; round += 1) {
      yield* server.change(...names);
      assert.deepEqual(
        titles(yield* window),
        names.map((name) => server.rows.get(chat(name))!.title),
      );
    }
    assert.equal(server.setReads(), 1);
    assert.lengthOf(server.reads, 15);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a burst larger than the shared cache still delivers each row once in order", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const names = Array.from({ length: 540 }, (_, i) => String(i));
    for (const name of names) {
      const id = chat(name);
      server.rows.set(id, { ...v2ThreadShell, id, activeRunId: `run:${name}` as never });
    }
    const window = yield* server.connect;
    yield* server.change(...names);
    // Deliver the whole burst to the projector before its first batch deadline.
    yield* TestClock.adjust("0 millis");
    const received: string[] = [];
    while (received.length < names.length) received.push(...titles(yield* window));
    assert.deepEqual(
      received,
      names.map((name) => server.rows.get(chat(name))!.title),
    );
    assert.deepEqual(server.reads, []);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a client that was away too long for a replay still hears which chats were deleted", () =>
  Effect.gen(function* () {
    const server = yield* makeServer;
    const seen = yield* server.remove("deleted before", "deleted");
    const gone = yield* server.remove("deleted", "deleted");
    yield* server.remove("archived", "archived");
    // The events in between are gone, as after two days.
    const cursor = yield* EventLogCompaction.EventLogCursor;
    yield* cursor.save({ retainedFrom: gone + 1 });

    const replayAt = yield* Clock.currentTimeMillis;
    const items = yield* yield* server.subscribe({
      afterSequence: seen,
      requestCompletionMarker: true,
    });
    // Before the list: what is not newer than a client's list does not count for it.
    assert.deepEqual(
      items.map((item) => item.kind),
      ["thread.removed", "snapshot", "synchronized"],
    );
    assert.deepEqual(items[0], {
      kind: "thread.removed",
      sequence: gone,
      location: "active",
      threadId: chat("deleted"),
      deleted: true,
    });

    assert.deepInclude(items.at(-1), { serverTimeMs: replayAt });
    yield* TestClock.adjust("30 seconds");
    // One without a list has nothing left of them.
    const freshAt = yield* Clock.currentTimeMillis;
    const fresh = yield* yield* server.subscribe({ requestCompletionMarker: true });
    assert.deepEqual(
      fresh.map((item) => item.kind),
      ["snapshot", "synchronized"],
    );
    assert.deepInclude(fresh.at(-1), { serverTimeMs: freshAt });
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);
