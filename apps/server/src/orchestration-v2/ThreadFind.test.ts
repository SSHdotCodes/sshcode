import { assert, it, describe } from "@effect/vitest";
import {
  EventId,
  ContextHandoffId,
  ProviderThreadId,
  MessageId,
  NodeId,
  OrchestrationV2ThreadStreamItem,
  PlanId,
  ProviderDriverKind,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";
import { answerChangeMessage } from "@t3tools/shared/answerChange";
import * as ThreadFindText from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";

import {
  EMPTY_THREAD_HISTORY_META,
  applyHistoryPageMeta,
  keepOlderHistory,
  mergeOlderHistoryIntoProjection,
  projectionForCache,
  threadCacheWindow,
  type ThreadHistoryMeta,
} from "../../../../packages/client-runtime/src/state/threadHistoryMerge.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as EventStore from "./EventStore.ts";
import { findProjectedThreadItems, makeThreadFind } from "./ThreadFind.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  encodeThreadMediaCursor,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

const layerTest = Layer.mergeAll(EventStore.layer, ProjectionStore.layer, ProjectStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: { readonly archivedAt?: DateTime.Utc; readonly deletedAt?: DateTime.Utc } = {},
): Extract<OrchestrationV2DomainEvent, { type: "thread.created" }> => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const threadId = ThreadId.make("thread:find");
const projectId = ProjectId.make("project:find");
const runId = RunId.make("run:find");

function forkThread(id: ThreadId, source: ThreadId, boundary: RunId) {
  const created = thread(id, projectId);
  return {
    ...created,
    payload: {
      ...created.payload,
      forkedFrom: { type: "run" as const, threadId: source, runId: boundary },
    },
  };
}

function item(
  id: string,
  ordinal: number,
  text: string,
  kind: "user_message" | "assistant_message" | "proposed_plan" = "assistant_message",
  owner = threadId,
): Extract<
  OrchestrationV2TurnItem,
  { type: "user_message" | "assistant_message" | "proposed_plan" }
> {
  const base = {
    id: TurnItemId.make(id),
    threadId: owner,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    // Creation time deliberately opposes the canonical item order.
    startedAt: at(100 - ordinal),
    completedAt: at(100 - ordinal),
    updatedAt: at(1),
  };
  if (kind === "proposed_plan")
    return { ...base, type: kind, planId: PlanId.make(id), markdown: text, streaming: false };
  if (kind === "user_message")
    return {
      ...base,
      type: kind,
      messageId: MessageId.make(id),
      text,
      inputIntent: "turn_start",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
  return { ...base, type: kind, messageId: MessageId.make(id), text, streaming: false };
}

function subagent(
  id: string,
  ordinal: number,
  card: Pick<Extract<OrchestrationV2TurnItem, { type: "subagent" }>, "title" | "status" | "result">,
): Extract<OrchestrationV2TurnItem, { type: "subagent" }> {
  return {
    ...item(id, ordinal, "", "proposed_plan"),
    ...card,
    type: "subagent",
    subagentId: NodeId.make(`node:${id}`),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    childThreadId: null,
    prompt: "Brief with a needle",
  };
}

function run(
  owner = threadId,
  id = runId,
  ordinal = 1,
  status: OrchestrationV2Run["status"] = "completed",
): Extract<OrchestrationV2DomainEvent, { type: "run.created" }> {
  return {
    id: EventId.make(`run:${owner}:${id}:${status}`),
    threadId: owner,
    occurredAt: at(1),
    type: "run.created",
    payload: {
      id,
      threadId: owner,
      ordinal,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
      providerThreadId: null,
      userMessageId: MessageId.make("prompt"),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: at(2),
      checkpointId: null,
      contextHandoffId: null,
    },
  };
}

const commit = Effect.fn("ThreadFindTest.commit")(function* (
  events: readonly OrchestrationV2DomainEvent[],
) {
  const store = yield* EventStore.EventStoreV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.append({ events });
  yield* Effect.forEach(events, projection.apply, { discard: true });
});
const putItems = (items: readonly OrchestrationV2TurnItem[], version = "initial") =>
  commit(
    items.map((payload) => ({
      id: EventId.make(`${payload.threadId}:${payload.id}:${version}`),
      threadId: payload.threadId,
      occurredAt: at(1),
      type: "turn-item.updated" as const,
      payload,
    })),
  );
const setup = Effect.gen(function* () {
  yield* createProject(projectId);
  yield* commit([thread(threadId, projectId), run()]);
  return yield* ProjectionStore.ProjectionStoreV2;
});

describe("V2 thread find", () => {
  it.effect("searches local messages without decoding unrelated run history", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const retained = run(threadId, RunId.make("retained"), 2, "cancelled");
      yield* commit([{ ...retained, payload: { ...retained.payload, retainQueuedMessage: true } }]);
      const queued = item("kept", 1, "needle", "user_message");
      if (queued.type !== "user_message") return;
      yield* putItems([
        { ...queued, runId: retained.payload.id, inputIntent: "queued_turn" },
        item("reply", 2, "needle"),
      ]);
      // An old completed run can no longer be decoded. Its messages are still readable.
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = ${runId}`;
      const result = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(result.totalMatches, 2);
      assert.equal(result.match?.entryId, "kept");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds the same matches while the writer transaction is held", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "thread-find-reader-" });
      const fileLayer = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer,
        ProjectStore.layer,
      ).pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      );
      yield* Effect.gen(function* () {
        const projection = yield* setup;
        yield* putItems([item("reader-a", 1, "needle needle"), item("reader-b", 2, "needle")]);
        const expected = yield* projection.searchThread({ threadId, query: "needle" });
        const sql = yield* SqlClient.SqlClient;
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writer = yield* sql
          .withTransaction(
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);
        // A writer-routed snapshot cannot finish until release, so this also
        // verifies routing on both a cold scan and cached navigation.
        const started = performance.now();
        const result = yield* projection.searchThread({ threadId, query: "NEEDLE" });
        if (process.env.SERVER_PERF_BENCHMARK === "1")
          yield* Console.log(`find while writer held: ${performance.now() - started} ms`).pipe(
            Effect.provideService(Console.Console, globalThis.console),
          );
        const cached = yield* projection.searchThread({ threadId, query: "NEEDLE", offset: 1 });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(writer);
        assert.deepEqual(result, expected);
        assert.equal(cached.totalMatches, 3);
        assert.equal(cached.match?.occurrence, 1);
      }).pipe(Effect.provide(fileLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("delivers the reading-position match before parsing the remaining history", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("before", 0, "before progressive needle needle"),
        item("reading", 1, "reading progressive needle needle"),
        item("after", 2, "after progressive needle"),
      ]);
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      const frames: OrchestrationV2SearchThreadResult[] = [];
      try {
        yield* projection
          .searchThreadStream({
            threadId,
            query: "needle",
            start: { entryId: "reading", occurrence: 1 },
          })
          .pipe(
            Stream.runForEach((frame) =>
              Effect.sync(() => {
                frames.push(frame);
                if (frame.complete === false) {
                  assert.deepEqual(frame.match, { entryId: "reading", runId, occurrence: 1 });
                  assert.equal(parse.mock.calls.length, 1);
                  assert.equal(parse.mock.calls[0]![0].text, "reading progressive needle needle");
                }
              }),
            ),
          );
        assert.equal(frames.length, 2);
        assert.notEqual(frames[1]!.complete, false);
        assert.deepEqual(frames[1]!.match, frames[0]!.match);
        assert.equal(frames[1]!.totalMatches, 5);
        assert.equal(frames[1]!.activeIndex, 3);
        const cached = yield* projection
          .searchThreadStream({ threadId, query: "needle" })
          .pipe(Stream.runCollect);
        assert.equal(cached.length, 1);
        assert.notEqual(cached[0]!.complete, false);
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("wraps from an exhausted bottom anchor and cancels without counting the rest", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 0, "cancel progressive needle"),
        item("later", 1, "cancel later needle needle"),
        item("bottom", 2, "cancel bottom needle"),
      ]);
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      try {
        const frames = yield* projection
          .searchThreadStream({
            threadId,
            query: "needle",
            start: { entryId: "bottom", occurrence: 1 },
          })
          .pipe(Stream.take(1), Stream.runCollect);
        assert.equal(frames[0]!.complete, false);
        assert.equal(frames[0]!.match?.entryId, "first");
        assert.deepEqual(
          parse.mock.calls.map(([message]) => message.text),
          ["cancel bottom needle", "cancel progressive needle"],
        );
        const complete = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(complete.totalMatches, 4);
        assert.equal(parse.mock.calls.length, 3);
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finishes one snapshot while later searches include newly inserted matches", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("selected", 1, "snapshot needle"),
        item("last", 2, "snapshot last needle"),
      ]);
      const frames = yield* projection.searchThreadStream({ threadId, query: "needle" }).pipe(
        Stream.tap((frame) =>
          frame.complete === false
            ? putItems([item("inserted", 0, "snapshot inserted needle")], "during-search")
            : Effect.void,
        ),
        Stream.runCollect,
      );
      assert.equal(frames.length, 2);
      assert.equal(frames[1]!.totalMatches, 2);
      assert.deepEqual(frames[1]!.match, frames[0]!.match);
      const updated = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "selected", occurrence: 0 },
      });
      assert.equal(updated.totalMatches, 3);
      assert.equal(updated.activeIndex, 1);
      assert.equal(updated.match?.entryId, "selected");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns only a final frame for empty searches and relative navigation", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("only", 0, "needle needle")]);
      const empty = yield* projection
        .searchThreadStream({ threadId, query: "missing" })
        .pipe(Stream.runCollect);
      assert.equal(empty.length, 1);
      assert.equal(empty[0]!.totalMatches, 0);
      assert.notEqual(empty[0]!.complete, false);
      const relative = yield* projection
        .searchThreadStream({ threadId, query: "needle", offset: 1 })
        .pipe(Stream.runCollect);
      assert.equal(relative.length, 1);
      assert.equal(relative[0]!.match?.occurrence, 1);
      assert.notEqual(relative[0]!.complete, false);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns bounded navigation counts around the selection, including wraparound", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 30 }, (_, i) =>
          item(`message:${i}`, i, "needle ".repeat((i % 3) + 1)),
        ),
      );
      const current = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "message:14", occurrence: 1 },
      });
      assert.equal(current.totalMatches, 60);
      assert.equal(current.activeIndex, 28);
      assert.equal(current.navigation?.length, 17);
      assert.deepEqual(
        current.navigation?.map((entry) => entry.entryId),
        Array.from({ length: 17 }, (_, i) => `message:${i + 6}`),
      );
      assert.deepEqual(
        current.navigation?.find((entry) => entry.entryId === "message:14"),
        {
          entryId: "message:14",
          runId,
          startIndex: 27,
          count: 3,
        },
      );
      const first = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(first.navigation?.length, 17);
      assert.include(first.navigation?.map((entry) => entry.entryId) ?? [], "message:29");
      const empty = yield* projection.searchThread({ threadId, query: "absent" });
      assert.deepEqual(empty.navigation, []);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps navigation compact for a message with thousands of occurrences", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("many", 1, "needle ".repeat(5000))]);
      const result = yield* projection.searchThread({ threadId, query: "needle", index: 2000 });
      assert.equal(result.totalMatches, 5000);
      assert.equal(result.match?.occurrence, 2000);
      assert.deepEqual(result.navigation, [{ entryId: "many", runId, startIndex: 0, count: 5000 }]);
      assert.isBelow(JSON.stringify(result).length, 500);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cycles relative to the current match when new matches are inserted", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 10, "needle"),
        item("current", 20, "needle"),
        item("last", 30, "needle"),
      ]);
      const initial = yield* projection.searchThread({ threadId, query: "needle", index: 1 });
      assert.equal(initial.match?.entryId, "current");
      yield* putItems([
        item("new-before", 15, "needle"),
        item("new-after", 25, "needle"),
        item("new-last", 40, "needle"),
      ]);
      const start = { entryId: "current", occurrence: 0 };
      const refreshed = yield* projection.searchThread({ threadId, query: "needle", start });
      assert.equal(refreshed.totalMatches, 6);
      assert.equal(refreshed.activeIndex, 2);
      assert.equal(refreshed.match?.entryId, "current");
      const next = yield* projection.searchThread({ threadId, query: "needle", start, offset: 1 });
      assert.equal(next.match?.entryId, "new-after");
      const previous = yield* projection.searchThread({
        threadId,
        query: "needle",
        start,
        offset: -1,
      });
      assert.equal(previous.match?.entryId, "new-before");
      const end = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(end.match?.entryId, "new-last");
      const wrapped = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "new-last", occurrence: 0 },
        offset: 1,
      });
      assert.equal(wrapped.match?.entryId, "first");
      const backwards = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "first", occurrence: 0 },
        offset: -1,
      });
      assert.equal(backwards.match?.entryId, "new-last");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("steps through matches even when the text is too large to keep", () =>
    Effect.gen(function* () {
      yield* setup;
      const start = item("start", 1, "needle");
      const end = item("end", 2, "needle " + "x".repeat(4096));
      yield* putItems([start, end]);
      let reads = 0;
      const { searchThread } = yield* makeThreadFind(
        () =>
          Effect.sync(() => {
            reads++;
            return [start, end].map(({ id }) => ({ sourceThreadId: threadId, sourceItemId: id }));
          }),
        1024,
      );
      const input = { threadId, query: "needle" };
      assert.equal((yield* searchThread(input)).totalMatches, 2);
      assert.equal((yield* searchThread({ ...input, index: 1 })).match?.entryId, "end");
      assert.equal(reads, 1);
      yield* putItems([item("start", 1, "gone")], "edit");
      const changed = yield* searchThread(input);
      assert.equal(changed.totalMatches, 1);
      assert.equal(changed.match?.entryId, "end");
      assert.equal(reads, 2);
      // A different query still needs the text.
      assert.equal((yield* searchThread({ threadId, query: "xxxx" })).totalMatches, 1024);
      assert.equal(reads, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "oversized chats keep earlier query counts across another query or cancelled search, and invalidate on stream or withdrawal",
    () =>
      Effect.gen(function* () {
        yield* setup;
        const first = item("first", 1, "needle alpha");
        const second = item("second", 2, `needle beta ${"x".repeat(4096)}`);
        yield* putItems([first, second]);
        let reads = 0;
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        const { searchThread, searchThreadStream } = yield* makeThreadFind(
          Effect.fnUntraced(function* (tid) {
            reads++;
            const snap = yield* projection.getThreadSnapshot(tid);
            return snap.projection.visibleTurnItems.map((row) => ({
              sourceThreadId: row.sourceThreadId,
              sourceItemId: row.sourceItemId,
            }));
          }),
          1024,
        );

        assert.equal((yield* searchThread({ threadId, query: "needle" })).totalMatches, 2);
        assert.equal(reads, 1);
        // Searching a second word or cancelling a progressive search on the same snapshot
        // must not wipe the first word's cached counts.
        assert.equal((yield* searchThread({ threadId, query: "beta" })).totalMatches, 1);
        assert.equal(reads, 2);
        yield* searchThreadStream({ threadId, query: "alpha" }).pipe(
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(reads, 3);
        const backToFirst = yield* searchThread({ threadId, query: "needle", index: 1 });
        assert.equal(backToFirst.match?.entryId, "second");
        assert.equal(reads, 3);

        // Streaming text changes and withdrawing a run both invalidate cached counts.
        if (second.type !== "assistant_message") return;
        yield* putItems(
          [{ ...second, streaming: true, text: `needle needle beta ${"x".repeat(4096)}` }],
          "streamed",
        );
        assert.equal((yield* searchThread({ threadId, query: "needle" })).totalMatches, 3);
        assert.equal(reads, 4);
        const rolledBack = run(threadId, runId, 1, "rolled_back");
        yield* commit([{ ...rolledBack, type: "run.updated" }]);
        assert.equal((yield* searchThread({ threadId, query: "needle" })).totalMatches, 0);
        assert.equal(reads, 5);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts the authored path or the shown line, leaving colour escapes out", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item(
          "path",
          1,
          "Compare src/deep/a.ts:12 with `src/deep/b.ts:12`.\n\n~~~console\n\u001b[31mFAIL\u001b[0m\n~~~",
        ),
      ]);
      for (const [query, n] of [
        ["src/deep", 2],
        ["a.ts:12", 1],
        ["L12", 2],
        ["12", 2],
        ["31m", 0],
        ["fail", 1],
      ] as const) {
        const result = yield* projection.searchThread({ threadId, query });
        assert.equal(result.totalMatches, n, query);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("skips plain Markdown misses without losing generated labels or later queries", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const unrelated = "Fixed **source** in `src/entry.ts` today.\n\n```ts\nconst a = 1;\n```";
      yield* putItems([
        item("other", 1, unrelated),
        item("inline", 2, "ne**ed**le"),
        item("escaped", 3, "need&#108;e"),
        item("chip", 4, "nee`src/dle.ts`"),
        item("empty", 5, ""),
      ]);
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      try {
        const find = (query: string) => projection.searchThread({ threadId, query });
        const result = yield* find("NEEDLE");
        assert.deepEqual(
          result.navigation?.map((entry) => entry.entryId),
          ["inline", "escaped", "chip"],
        );
        assert.isFalse(parse.mock.calls.some(([message]) => message.text === unrelated));
        assert.equal((yield* find("empty response")).match?.entryId, "empty");
        assert.equal((yield* find("entry.ts")).match?.entryId, "other");
        assert.equal((yield* find("source")).match?.entryId, "other");
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "skips unrelated pictures but keeps a file label disambiguated by the project folder",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const picture = "See `src/icon.png` here.\n\n![Icon](/tmp/other/icon.png)";
        const question = "How is **progress** today?";
        yield* putItems([
          item("question", 1, question, "user_message"),
          item("answer", 2, picture),
        ]);
        const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
        try {
          const find = (query: string) => projection.searchThread({ threadId, query });
          assert.equal((yield* find("elsewhere")).totalMatches, 0);
          assert.equal(parse.mock.calls.length, 0);
          assert.equal((yield* find("project")).match?.entryId, "answer");
          assert.equal((yield* find("progress")).match?.entryId, "question");
        } finally {
          parse.mockRestore();
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a skipped message searchable without keeping a second copy of its payload", () =>
    Effect.gen(function* () {
      yield* setup;
      const reply = item("reply", 1, "The **needle** is in `src/file.ts` today");
      yield* putItems([reply]);
      let reads = 0;
      const { searchThread } = yield* makeThreadFind(
        () =>
          Effect.sync(() => {
            reads++;
            return [{ sourceThreadId: threadId, sourceItemId: reply.id }];
          }),
        // Room for one full row and the text of the first reader's message.
        JSON.stringify(reply).length + 200,
      );
      const first = { threadId, query: "unrelated" };
      assert.equal((yield* searchThread(first)).totalMatches, 0);
      assert.equal((yield* searchThread({ ...first, subagents: true })).totalMatches, 0);
      assert.equal((yield* searchThread({ threadId, query: "needle" })).match?.entryId, "reply");
      assert.equal(reads, 2);
      yield* putItems([item("reply", 1, "Edited reply")], "edit-skipped");
      assert.equal(
        (yield* searchThread({ threadId, query: "edited", subagents: true })).totalMatches,
        1,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "never skips a message whose rendered text matches a query across seeded Markdown variants",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        let state = 20261229;
        const next = () => {
          state = (state + 0x6d2b79f5) | 0;
          let t = Math.imul(state ^ (state >>> 15), 1 | state);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;
        const pieces = [
          "alpha",
          "needle",
          "ne**ed**le",
          "al*ph*a",
          "need&#108;e",
          "`src/icon.png`",
          "`src/entry.ts`",
          "![Icon](/tmp/other/icon.png)",
          "```ts\nconst beta = 1;\n```",
          "[link](https://example.com)",
          "| col | val |\n| --- | --- |\n| one | two |",
          "- list item",
          "1. ordered item",
          "straße",
          "İstanbul",
          "σύνδεσμος",
          "soft\u00ADhyphen",
          "line\nbreak",
          "ab",
          "x",
          "",
        ];
        const generated = Array.from({ length: 120 }, (_, i) => {
          const count = 1 + Math.floor(next() * 4);
          let text = "";
          for (let j = 0; j < count; j++) {
            if (j > 0) text += pick([" ", "\n", "\n\n", ".", "-"]);
            text += pick(pieces);
          }
          const role = next() < 0.5 ? ("assistant_message" as const) : ("user_message" as const);
          return { id: `rnd-${i}`, ordinal: i + 1, text, role };
        });
        yield* putItems(generated.map((m) => item(m.id, m.ordinal, m.text, m.role)));
        const queries = [
          "needle",
          "ALPHA",
          "entry.ts",
          "project",
          "beta",
          "straße",
          "İstanbul",
          "σύνδεσμος",
          "hyphen",
          "line",
          "break",
          "ab",
          "empty response",
        ];
        for (const query of queries) {
          const expected = generated.reduce((sum, m) => {
            const segments =
              ThreadFindText.searchableMessageSegments(
                {
                  role: m.role === "user_message" ? "user" : "assistant",
                  text: m.text,
                  streaming: false,
                  context: undefined,
                },
                "/tmp/project",
                [],
              ) ?? [];
            return (
              sum + segments.reduce((s, seg) => s + countThreadSearchOccurrences(seg, query), 0)
            );
          }, 0);
          const actual = yield* projection.searchThread({ threadId, query });
          assert.equal(
            actual.totalMatches,
            expected,
            `mismatch for query ${JSON.stringify(query)}`,
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reuses parses of large messages across navigation, edits, and new queries", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const text = `${"large message ".repeat(2600)}needle`;
      yield* putItems(Array.from({ length: 8 }, (_, i) => item(`large:${i}`, i + 1, text)));
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      try {
        const first = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(first.totalMatches, 8);
        // Identical bodies share one parse.
        assert.equal(parse.mock.calls.length, 1);
        parse.mockClear();
        const next = yield* projection.searchThread({ threadId, query: "needle", index: 4 });
        assert.equal(next.match?.entryId, "large:4");
        assert.equal(next.snapshotSequence, first.snapshotSequence);
        assert.equal(parse.mock.calls.length, 0);
        yield* putItems([item("large:4", 5, `${text} needle`)], "changed");
        const changed = yield* projection.searchThread({ threadId, query: "needle", index: 5 });
        assert.equal(changed.totalMatches, 9);
        assert.deepEqual(changed.match, { entryId: "large:4", runId, occurrence: 1 });
        // Only the edited message is parsed again.
        assert.equal(parse.mock.calls.length, 1);
        parse.mockClear();
        const retyped = yield* projection.searchThread({ threadId, query: "large message" });
        assert.equal(retyped.totalMatches, 8 * 2600);
        assert.equal(parse.mock.calls.length, 0);
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a cold Find keeps short, escaped, streaming and long messages in the same order", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const texts = [
        "needle short",
        "needle \ud800 escaped",
        "needle partial",
        "needle " + "long ".repeat(1_000),
      ];
      yield* putItems(
        texts.map((text, index) => ({
          ...item(`entry:${index}`, index + 1, text),
          streaming: index === 2,
        })),
      );
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      try {
        const answer = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(answer.totalMatches, texts.length);
        assert.deepEqual(
          parse.mock.calls.map(([message]) => message.text),
          texts,
        );
        assert.isTrue(parse.mock.calls[2]![0].streaming);
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a second word in a chat of thousands of messages works out no message again", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 2_000 }, (_, i) =>
        item(`message:${i}`, i + 1, `needle number ${i}`),
      );
      yield* putItems(items);
      const parse = vi.spyOn(ThreadFindText, "searchableMessageSegments");
      try {
        let itemReads = 0;
        const tracer = Tracer.make({
          span: (options) =>
            Object.assign(new Tracer.NativeSpan(options), {
              attribute: (key: string, value: unknown) => {
                if (
                  key === "db.query.text" &&
                  String(value).includes("FROM orchestration_v2_projection_turn_items")
                )
                  itemReads++;
              },
            }),
        });
        const first = yield* projection
          .searchThread({ threadId, query: "needle" })
          .pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          );
        assert.equal(first.totalMatches, 2_000);
        assert.equal(itemReads, 1);
        assert.equal(parse.mock.calls.length, 2_000);
        parse.mockClear();
        const next = yield* projection.searchThread({ threadId, query: "needle number 19" });
        assert.equal(next.totalMatches, 111);
        assert.equal(parse.mock.calls.length, 0);
        // An agent writes while the search is open: only what it wrote is read.
        yield* putItems(
          [
            item("message:7", 8, "needle number 19 and 19"),
            item("message:new", 3_000, "needle number 19"),
          ],
          "written-meanwhile",
        );
        const later = yield* projection.searchThread({ threadId, query: "needle number 19" });
        assert.equal(later.totalMatches, 113);
        assert.deepEqual(
          parse.mock.calls.map(([message]) => message.text),
          ["needle number 19 and 19", "needle number 19"],
        );
      } finally {
        parse.mockRestore();
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches visible rendered messages and plans in canonical item order", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("user", 1, "Check **the build**", "user_message"),
        item("assistant", 2, "check the build twice: check the build"),
        item("plan-item", 3, "# Check the build\nShip it", "proposed_plan"),
        item("url", 4, "[documentation](https://hidden.example/needle)"),
      ]);
      const matches = [];
      for (let index = 0; index < 4; index++) {
        const result = yield* projection.searchThread({
          threadId,
          query: "CHECK THE BUILD",
          index,
        });
        assert.equal(result.totalMatches, 4);
        matches.push(result.match);
      }
      assert.deepEqual(matches, [
        { entryId: "user", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 0 },
        { entryId: "assistant", runId, occurrence: 1 },
        { entryId: "plan-item", runId, occurrence: 0 },
      ]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "hidden.example" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "check", index: 99 })).activeIndex,
        3,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a search snapshot consistent while another thread commits", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const other = ThreadId.make("thread:busy");
      yield* commit([thread(other, projectId), run(other, RunId.make("run:busy"))]);
      yield* putItems(Array.from({ length: 260 }, (_, i) => item(`message:${i}`, i, "needle")));
      const before = yield* projection.searchThread({ threadId, query: "needle" });
      const [during] = yield* Effect.all(
        [
          projection.searchThread({ threadId, query: "needle", index: 259 }),
          putItems([item("busy", 1, "busy", "assistant_message", other)]),
        ],
        { concurrency: "unbounded" },
      );
      assert.equal(during.totalMatches, 260);
      assert.equal(during.match?.entryId, "message:259");
      assert.equal(during.snapshotSequence, before.snapshotSequence);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle" })).snapshotSequence,
        before.snapshotSequence,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches displayed skill labels and invalidates parsed text when labels change", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("skill", 1, "Use $test-t3-app now")]);
      const input = {
        threadId,
        query: "T3 App Testing",
        skills: [{ name: "test-t3-app", displayName: "T3 App Testing" }],
      };
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal((yield* projection.searchThread({ ...input, skills: [] })).totalMatches, 0);
      // Plans render `$skill` tokens literally, so they match as written, not by label.
      yield* putItems(
        [item("skill-plan", 2, "# Verify\nUse $test-t3-app now", "proposed_plan")],
        "plan",
      );
      assert.equal((yield* projection.searchThread(input)).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ ...input, query: "$test-t3-app" })).totalMatches,
        1,
      );
      // The message label "T3 App Testing" plus the plan's literal "$test-t3-app".
      assert.equal((yield* projection.searchThread({ ...input, query: "App" })).totalMatches, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never mixes message versions when the searched thread changes during a scan", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const items = Array.from({ length: 260 }, (_, i) => item(`message:${i}`, i, "needle"));
      yield* putItems(items);
      const updated = items.map((item) =>
        item.type === "assistant_message" ? { ...item, text: "needle needle" } : item,
      );
      const [during] = yield* Effect.all(
        [
          projection.searchThread({ threadId, query: "needle" }),
          sql.withTransaction(putItems(updated, "concurrent")),
        ],
        { concurrency: "unbounded" },
      );
      assert.include([260, 520], during.totalMatches);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
        520,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("starts at the reading position and wraps when no later match exists", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        item("first", 1, "needle"),
        item("reading", 2, "needle above, needle below"),
        item("between", 3, "nothing"),
        item("last", 4, "needle"),
        item("end", 5, "nothing"),
      ]);
      const from = (entryId: string, occurrence = 0) =>
        projection.searchThread({ threadId, query: "needle", start: { entryId, occurrence } });
      assert.equal((yield* from("reading")).activeIndex, 1);
      const below = yield* from("reading", 1);
      assert.equal(below.activeIndex, 2);
      assert.equal(below.match?.occurrence, 1);
      assert.equal((yield* from("between")).match?.entryId, "last");
      assert.equal((yield* from("reading", 2)).activeIndex, 3);
      assert.equal((yield* from("end")).match?.entryId, "first");
      assert.equal((yield* from("missing")).activeIndex, 0);
      const explicit = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "last", occurrence: 0 },
        index: 1,
      });
      assert.equal(explicit.match?.entryId, "reading");
    }).pipe(Effect.provide(layerTest)),
  );

  const cards = [
    item("before", 1, "needle"),
    subagent("done", 2, {
      title: "/root/find_needle",
      status: "completed",
      result: "## Result\n\nThe **needle** is fixed.\n\nMore about the needle.",
    }),
    subagent("working", 3, { title: "Needle two", status: "running", result: "An old needle" }),
    item("after", 4, "needle"),
  ];
  const cardMatches = Effect.fnUntraced(function* (
    projection: Pick<ProjectionStore.ProjectionStoreV2["Service"], "searchThread">,
    subagents: boolean | undefined,
  ) {
    const { navigation } = yield* projection.searchThread({
      threadId,
      query: "needle",
      ...(subagents === undefined ? {} : { subagents }),
    });
    return navigation?.map(({ entryId, count }) => [entryId, count]);
  });
  // Its name, and the line its card shows of the result. Not the brief or the rest of the report.
  const withCards = [
    ["before", 1],
    ["done", 2],
    ["working", 1],
    ["after", 1],
  ];
  const withoutCards = [
    ["before", 1],
    ["after", 1],
  ];

  const readReport = Effect.fnUntraced(function* (
    projection: Pick<ProjectionStore.ProjectionStoreV2["Service"], "searchThread">,
  ) {
    const closed = { threadId, query: "needle", subagents: true };
    const open = { ...closed, openReports: [NodeId.make("node:done")] };
    assert.equal((yield* projection.searchThread(closed)).totalMatches, 5);
    const match = yield* projection.searchThread({ ...open, index: 3 });
    assert.equal(match.totalMatches, 6);
    assert.equal(match.match?.entryId, "done");
    assert.equal(match.match?.occurrence, 2);
    assert.equal(
      (yield* projection.searchThread({ ...open, query: "More about" })).match?.entryId,
      "done",
    );
    assert.equal((yield* projection.searchThread(closed)).totalMatches, 5);
    assert.equal(
      (yield* projection.searchThread({ ...closed, query: "More about" })).totalMatches,
      0,
    );
  });

  it.effect(
    "places the selected word in its report section without counting link destinations",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const intro = "[needle](https://example.test/needle) " + "First paragraph. ".repeat(120);
        yield* putItems([
          subagent("long", 1, {
            title: "needle",
            status: "completed",
            result: intro + "\n\nLast **needle** and another needle.",
          }),
        ]);
        const input = {
          threadId,
          query: "needle",
          subagents: true,
          openReports: [NodeId.make("node:long")],
        };
        const result = yield* projection.searchThread({ ...input, index: 3 });
        assert.equal(result.totalMatches, 4);
        assert.deepEqual(result.match?.report, { index: 1, before: 2 });
        const first = yield* projection.searchThread({ ...input, index: 0 });
        assert.equal(first.match?.report, undefined);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches the full report of the open card only and forgets it when folded", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(cards);
      yield* readReport(projection);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds subagents by name and result, for a client that can show where", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(cards);
      assert.deepEqual(yield* cardMatches(projection, true), withCards);
      // The phone app and older windows do not ask, and get no match they could not go to.
      assert.deepEqual(yield* cardMatches(projection, undefined), withoutCards);
      yield* putItems(
        [subagent("working", 3, { title: "Two", status: "failed", result: "needle" })],
        "2",
      );
      assert.deepEqual(yield* cardMatches(projection, true), withCards);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("the memory store finds subagents like the database does", () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      yield* Effect.forEach(
        [
          thread(threadId, projectId),
          run(),
          ...cards.map((payload) => ({
            id: EventId.make(payload.id),
            threadId,
            occurredAt: at(1),
            type: "turn-item.updated" as const,
            payload,
          })),
        ],
        projection.apply,
        { discard: true },
      );
      yield* readReport(projection);
      assert.deepEqual(yield* cardMatches(projection, true), withCards);
      assert.deepEqual(yield* cardMatches(projection, undefined), withoutCards);
    }).pipe(Effect.provide(ProjectionStore.layerMemory)),
  );

  it.effect("reads no tool calls, so thousands of them cost a search nothing", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([item("before", 1, "needle"), item("after", 3, "needle")]);
      const sql = yield* SqlClient.SqlClient;
      // Whoever reads this row fails on its empty run id.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('tool', ${threadId}, '', 2, 'command_execution', 'completed', '', '{}')
      `;
      const found = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(found.totalMatches, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds matches beyond the recent history window", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 520 }, (_, i) =>
        item(`message:${i}`, i + 1, i === 8 || i === 510 ? "sentinel" : "other message"),
      );
      yield* putItems(items);
      const first = yield* projection.searchThread({ threadId, query: "sentinel" });
      const last = yield* projection.searchThread({ threadId, query: "sentinel", index: 1 });
      assert.equal(first.totalMatches, 2);
      assert.equal(first.match?.entryId, "message:8");
      assert.equal(last.match?.entryId, "message:510");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates cached counts when streamed text changes or a run rolls back", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const original = item("streaming", 1, "needle");
      yield* putItems([original]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      if (original.type !== "assistant_message") return;
      yield* putItems([{ ...original, text: "needle needle", streaming: true }], "streaming");
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 2);
      const updated = run(threadId, runId, 1, "rolled_back");
      yield* commit([{ ...updated, type: "run.updated" }]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "finds each displayed answer at its message, even when the question arrives later",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const answer = item("async-answer:palette", 3, "raw delivery text", "user_message");
        const question: OrchestrationV2TurnItem = {
          ...item("question", 1, ""),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("palette"),
          questions: [],
          questionAnswer: {
            requestId: "palette",
            questionTextById: { pin: "Which **pigment**?", border: "Border?" },
            answers: { border: ["Dark", "Vermilion"], pin: "**Vermilion**" },
            attachmentsByQuestionId: {},
          },
        };
        yield* putItems([answer, item("between", 2, "Vermilion")]);
        const raw = { threadId, query: "raw delivery" };
        assert.equal((yield* projection.searchThread(raw)).totalMatches, 1);
        yield* putItems([question]);
        const { visibleTurnItems } = (yield* projection.getThreadSnapshot(threadId)).projection;
        for (const [query, index, total, occurrence] of [
          ["vermilion", 2, 3, 1],
          ["which pigment", 0, 1, 0],
          ["dark, vermilion", 0, 1, 0],
        ] as const) {
          const input = { threadId, query, index };
          const result = yield* projection.searchThread(input);
          assert.deepEqual(
            result,
            findProjectedThreadItems(visibleTurnItems, input, result.snapshotSequence),
          );
          assert.equal(result.totalMatches, total);
          assert.deepEqual(result.match, { entryId: "async-answer:palette", runId, occurrence });
        }
        assert.equal((yield* projection.searchThread(raw)).totalMatches, 0);
        yield* putItems(
          [
            {
              ...question,
              questionAnswer: { ...question.questionAnswer!, answers: { pin: "Blue" } },
            },
          ],
          "edited",
        );
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "vermilion" })).totalMatches,
          1,
        );
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "blue" })).match?.entryId,
          "async-answer:palette",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("finds the card of a changed answer, not the words sent to the agent", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const questions = [
        {
          id: "color",
          header: "Color",
          question: "Which **pigment**?",
          options: [
            { label: "Vermilion", value: "Vermilion", description: "Red-orange" },
            { label: "Blue", value: "Blue", description: "Cobalt" },
          ],
          multiSelect: false,
        },
        {
          id: "size",
          header: "Size",
          question: "Which canvas size?",
          options: [
            { label: "Small", value: "Small", description: "Small canvas" },
            { label: "Large", value: "Large", description: "Large canvas" },
          ],
          multiSelect: false,
        },
      ];
      const changeMsg = answerChangeMessage({
        requestId: "req-1",
        questions,
        answers: { color: "Vermilion", size: "Large" },
        choices: {
          color: { options: ["Blue"], words: "" },
          size: { options: ["Large"], words: "" },
        },
      })!;
      const initialCard: OrchestrationV2TurnItem = {
        ...item("card-1", 1, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("req-1"),
        questions,
        questionAnswer: {
          requestId: "req-1",
          questionTextById: { color: "Which **pigment**?", size: "Which canvas size?" },
          answers: { color: "Vermilion", size: "Large" },
          attachmentsByQuestionId: {},
        },
      };
      const initialAnswer = item("async-answer:req-1", 2, "raw delivery text", "user_message");
      const changedAnswer = {
        ...item("msg-change-1", 3, changeMsg.text, "user_message"),
        context: changeMsg.context,
      } as OrchestrationV2TurnItem;
      yield* putItems([initialCard, initialAnswer, changedAnswer]);

      // QuestionAnswerHistory hides "Before: Vermilion" and shows both questions & current answers.
      assert.equal((yield* projection.searchThread({ threadId, query: "Before" })).totalMatches, 0);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "Vermilion" })).totalMatches,
        1,
      );
      assert.equal((yield* projection.searchThread({ threadId, query: "Large" })).totalMatches, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps no words of a message whose card shows the answer", () =>
    Effect.gen(function* () {
      yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const items: OrchestrationV2TurnItem[] = [];
      for (let i = 0; i < 10; i++) {
        items.push({
          ...item(`card-m-${i}`, i * 2 + 1, ""),
          type: "user_input_request",
          requestId: RuntimeRequestId.make(`rm-${i}`),
          questions: [],
          questionAnswer: {
            requestId: `rm-${i}`,
            questionTextById: { q: `Q${i}?` },
            answers: { q: `Ans${i}` },
            attachmentsByQuestionId: {},
          },
        });
        items.push(item(`async-answer:rm-${i}`, i * 2 + 2, "X".repeat(2_000), "user_message"));
      }
      yield* putItems(items);
      let indexReads = 0;
      const find = yield* makeThreadFind(
        (tid, opts) =>
          Effect.gen(function* () {
            indexReads++;
            return yield* sql<any>`
                SELECT ${opts.columns}
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${tid}
                ORDER BY ordinal ASC
              `;
          }),
        10_000,
      );
      yield* find.searchThread({ threadId, query: "Ans1" });
      yield* find.searchThread({ threadId, query: "Ans2" });
      assert.equal(indexReads, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("finds a message's own words again once its card has no answer", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const card = {
        ...item("card-gone", 1, ""),
        type: "user_input_request" as const,
        requestId: RuntimeRequestId.make("gone"),
        questions: [],
      };
      const questionAnswer = {
        requestId: "gone",
        questionTextById: { q: "Which one?" },
        answers: { q: "Vermilion" },
        attachmentsByQuestionId: {},
      };
      yield* putItems([
        { ...card, questionAnswer },
        item("async-answer:gone", 2, "Delivered words", "user_message"),
      ]);
      const matches = (query: string) =>
        projection
          .searchThread({ threadId, query })
          .pipe(Effect.map((result) => result.totalMatches));
      assert.deepEqual([yield* matches("Vermilion"), yield* matches("Delivered")], [1, 0]);
      yield* putItems([card], "without the answer");
      assert.deepEqual([yield* matches("Vermilion"), yield* matches("Delivered")], [0, 1]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not search undispatched inputs, cancelled queue rows, or hidden answer payloads",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const queuedRunId = RunId.make("queued:cancelled");
        yield* commit([run(threadId, queuedRunId, 2, "cancelled")]);
        const queued = item("cancelled", 1, "needle", "user_message");
        if (queued.type !== "user_message") return;
        const answer = item("async-answer:question", 2, "needle", "user_message");
        const question: OrchestrationV2TurnItem = {
          ...item("question", 3, ""),
          type: "user_input_request",
          requestId: RuntimeRequestId.make("question"),
          questions: [],
          questionAnswer: { requestId: "question", answers: {}, attachmentsByQuestionId: {} },
        };
        yield* putItems([
          { ...queued, runId: queuedRunId, inputIntent: "queued_turn" },
          answer,
          question,
        ]);
        const event: OrchestrationV2DomainEvent = {
          id: EventId.make("undispatched"),
          threadId,
          occurredAt: at(2),
          type: "message.updated",
          payload: {
            id: MessageId.make("undispatched"),
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "needle",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at(2),
            updatedAt: at(2),
          },
        };
        yield* commit([event]);
        const result = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(result.totalMatches, 0);
        assert.isNull(result.match);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "searches inherited fork history through the fork boundary, using source item identities",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const parent = ThreadId.make("thread:parent");
        const laterRun = RunId.make("run:later");
        const parentRun = RunId.make("run:parent");
        yield* commit([
          thread(parent, projectId),
          run(parent, parentRun),
          run(parent, laterRun, 2),
        ]);
        yield* putItems([
          { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
          { ...item("after-fork", 2, "needle", "assistant_message", parent), runId: laterRun },
        ]);
        const child = thread(threadId, projectId);
        yield* commit([
          {
            ...child,
            id: EventId.make("child:fork"),
            type: "thread.metadata-updated",
            payload: {
              ...child.payload,
              forkedFrom: { type: "run", threadId: parent, runId: parentRun },
            },
          },
        ]);
        yield* putItems([item("local", 1, "needle")]);
        const inherited = yield* projection.searchThread({ threadId, query: "needle" });
        assert.equal(inherited.totalMatches, 2);
        assert.equal(inherited.match?.entryId, "inherited");
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle", index: 1 })).match?.entryId,
          "local",
        );
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const history = yield* projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: snapshot.snapshotSequence,
            sourceThreadId: threadId,
            sourceItemId: "local",
            position: 2,
          }),
        );
        assert.deepEqual(
          history.items,
          snapshot.projection.visibleTurnItems
            .slice(0, -1)
            .map((row) => ({ ...row, item: projectTurnItemForWire(row.item) })),
        );
        assert.equal(history.items[0]?.sourceThreadId, parent);
        assert.equal(history.items.at(-1)?.item.type, "fork");
        // Parent updates invalidate a child's cached inherited result too.
        yield* putItems(
          [{ ...item("inherited", 1, "gone", "assistant_message", parent), runId: parentRun }],
          "parent-update",
        );
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "needle" })).totalMatches,
          1,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches a nested fork without decoding ancestor runs or later replies", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const child = ThreadId.make("thread:child");
      const nested = ThreadId.make("thread:nested");
      const childRun = RunId.make("run:child");
      const later = RunId.make("run:later");
      yield* commit([
        run(threadId, later, 2),
        forkThread(child, threadId, runId),
        run(child, childRun),
        forkThread(nested, child, childRun),
      ]);
      yield* putItems([
        item("root", 1, "needle"),
        { ...item("excluded", 2, "needle"), runId: later },
        { ...item("middle", 1, "needle", "user_message", child), runId: childRun },
        { ...item("local", 1, "needle", "assistant_message", nested), runId: null },
      ]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id IN (${runId}, ${later}, ${childRun})`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
        WHERE turn_item_id = 'excluded'`;
      const find = (index: number) =>
        store.searchThread({ threadId: nested, query: "needle", index });
      const first = yield* find(0);
      assert.equal(first.totalMatches, 3);
      assert.equal(first.match?.entryId, "root");
      assert.equal((yield* find(1)).match?.entryId, "middle");
      assert.equal((yield* find(2)).match?.entryId, "local");
      yield* putItems([item("root", 1, "changed")], "edit");
      assert.equal((yield* find(0)).match?.entryId, "middle");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects deleted threads and keeps results scoped to their thread", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const other = ThreadId.make("thread:other");
      yield* commit([thread(other, projectId), run(other, RunId.make("run:other"))]);
      yield* putItems([
        item("shared-id", 1, "needle"),
        item("other-id", 1, "other text", "assistant_message", other),
      ]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      assert.equal(
        (yield* projection.searchThread({ threadId: other, query: "needle" })).totalMatches,
        0,
      );
      const deleted = thread(threadId, projectId, { deletedAt: at(3) });
      yield* commit([{ ...deleted, id: EventId.make("deleted"), type: "thread.deleted" }]);
      const error = yield* Effect.flip(projection.searchThread({ threadId, query: "needle" }));
      assert.equal(error._tag, "ProjectionStoreThreadNotFoundError");
      const historyError = yield* Effect.flip(
        projection.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "shared-id",
            position: 0,
          }),
        ),
      );
      assert.equal(historyError._tag, "ProjectionStoreThreadNotFoundError");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("invalidates a cached fork search when its empty source gains its first message", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const parent = ThreadId.make("thread:empty-parent");
      const parentRun = RunId.make("run:empty-parent");
      yield* commit([thread(parent, projectId), run(parent, parentRun)]);
      const child = thread(threadId, projectId);
      yield* commit([
        {
          ...child,
          id: EventId.make("child:empty-fork"),
          type: "thread.metadata-updated",
          payload: {
            ...child.payload,
            forkedFrom: { type: "run", threadId: parent, runId: parentRun },
          },
        },
      ]);
      yield* putItems([item("local", 1, "needle")]);
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);
      yield* putItems([
        { ...item("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
      ]);
      const updated = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(updated.totalMatches, 2);
      assert.equal(updated.match?.entryId, "inherited");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("memory store resolves worktree file labels and rejects deleted threads", () =>
    Effect.gen(function* () {
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const created = thread(threadId, projectId);
      const withWorktree = {
        ...created,
        payload: { ...created.payload, worktreePath: "/work/tree" },
      };
      const message = item("file", 1, "See `docs/notes.md:12`.");
      yield* Effect.forEach(
        [
          withWorktree,
          run(),
          {
            id: EventId.make("file"),
            threadId,
            occurredAt: at(1),
            type: "turn-item.updated",
            payload: message,
          },
        ] satisfies OrchestrationV2DomainEvent[],
        projection.apply,
        { discard: true },
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "notes.md · L12" })).totalMatches,
        1,
      );
      const deleted = thread(threadId, projectId, { deletedAt: at(3) });
      yield* projection.apply({ ...deleted, id: EventId.make("deleted"), type: "thread.deleted" });
      const error = yield* Effect.flip(projection.searchThread({ threadId, query: "notes" }));
      assert.equal(error._tag, "ProjectionStoreThreadNotFoundError");
    }).pipe(Effect.provide(ProjectionStore.layerMemory)),
  );
});

describe("V2 history materialization", () => {
  it.effect("keeps every loaded stretch of a seeded 3,000-turn chat in transcript order", () =>
    Effect.gen(function* () {
      let seed = 139;
      const random = (limit: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 4294967296) * limit);
      };
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* createProject(projectId);
      const child = ThreadId.make("child");
      const fork = ThreadId.make("fork");
      const source = thread(threadId, projectId);
      yield* store.apply({ ...source, payload: { ...source.payload, historyOrigin: "v1_import" } });
      yield* store.apply(run());
      yield* store.apply(forkThread(fork, threadId, runId));
      const sub = thread(child, projectId);
      yield* store.apply({
        ...sub,
        payload: {
          ...sub.payload,
          lineage: {
            parentThreadId: fork,
            rootThreadId: threadId,
            relationshipToParent: "subagent",
          },
        },
      });

      // Build the expected sequence as turns happen, independently of either reader.
      const transcript: string[] = [];
      const write = Effect.fnUntraced(function* (payload: OrchestrationV2TurnItem) {
        yield* store.apply({
          type: "turn-item.updated",
          threadId: payload.threadId,
          payload,
          id: EventId.make(`add-${payload.id}`),
          occurredAt: at(1),
        });
      });
      for (let n = 1; n <= 120; n++) {
        const id = `import-${n}`;
        yield* write({ ...item(id, n, "Imported"), runId: n < 100 ? null : runId });
        transcript.push(id);
      }
      transcript.push(`turn-item:fork:${fork}`);
      const childRun = RunId.make("child-run");
      yield* store.apply(run(child, childRun));
      yield* write({
        ...item("private", 1, "Child only", "assistant_message", child),
        runId: childRun,
      });
      // A later undo in the source cannot change the point the fork inherited.
      yield* store.apply({ ...run(threadId, runId, 1, "rolled_back"), type: "run.updated" });
      const open = Effect.gen(function* () {
        const snapshot = yield* store.getThreadSnapshotWindow(fork, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          forWire: true,
        });
        return buildBoundedThreadProjection(snapshot);
      });
      const saved: Array<Effect.Success<typeof open>> = [];
      let ordinal = 0;
      for (let turn = 1; turn <= 3000; turn++) {
        const key = RunId.make(`turn-${turn}`);
        const undone = turn < 3000 && random(11) === 0;
        const replay = undone && random(2) === 0;
        const status =
          turn === 3000
            ? "running"
            : replay
              ? "failed"
              : random(9) === 0
                ? "interrupted"
                : "completed";
        yield* store.apply(run(fork, key, turn, status));
        const start = transcript.length;
        const append = Effect.fnUntraced(function* (value: OrchestrationV2TurnItem) {
          yield* write({ ...value, threadId: fork, ordinal: ++ordinal, runId: key });
          transcript.push(value.id);
        });
        if (!replay) yield* append(item(`ask-${turn}`, 1, "Continue", "user_message"));
        const extra = item(`extra-${turn}`, 1, "");
        switch (replay ? -1 : random(10)) {
          case 0:
            yield* append({
              ...extra,
              type: "compaction",
              driver: ProviderDriverKind.make("codex"),
            });
            break;
          case 1:
            yield* append({
              ...extra,
              type: "handoff",
              contextHandoffId: ContextHandoffId.make(extra.id),
              fromProviderThreadIds: [],
              toProviderThreadId: ProviderThreadId.make("target"),
              fromProviderInstanceIds: [],
              toProviderInstanceId: providerInstanceId,
              strategy: "full_thread_summary",
            });
            break;
          case 2:
            yield* append({
              ...subagent(extra.id, 1, { title: "Task", status: "completed", result: "Done" }),
              childThreadId: child,
            });
            break;
        }
        const reply = item(`reply-${turn}`, 1, `Result for ${turn}.`);
        yield* append(
          status === "running" && reply.type === "assistant_message"
            ? { ...reply, status, streaming: true, completedAt: null }
            : reply,
        );
        if (undone) {
          yield* store.apply({
            ...run(fork, key, turn, "rolled_back"),
            type: "run.updated",
            ...(replay && { cleanup: true }),
          });
          transcript.length = start;
        }
        if (turn === 60 || turn === 2996) saved.push(yield* open);
      }

      const initial = yield* open;
      let { projection } = initial;
      const historyOf = (value: typeof initial): ThreadHistoryMeta => ({
        ...EMPTY_THREAD_HISTORY_META,
        historyCursor: value.historyCursor,
        hasMoreHistory: value.hasMoreHistory,
        latestLocalTurnOrdinal: value.latestLocalTurnOrdinal,
      });
      let history = historyOf(initial);
      const index = new Map(transcript.map((id, n) => [id, n]));
      const loaded = new Set(projection.visibleTurnItems.map((row) => row.sourceItemId));
      const check = () => {
        const actual = projection.visibleTurnItems.map((row) => row.sourceItemId);
        assert.lengthOf(actual, loaded.size);
        assert.isTrue(actual.every((id) => loaded.has(id)));
        const expected = history.windows
          ? history.windows.flatMap(({ first, next }) =>
              transcript.slice(index.get(first.id), next ? index.get(next.id) : undefined),
            )
          : transcript.slice(history.hasMoreHistory ? index.get(actual[0]!) : 0);
        assert.lengthOf(actual, expected.length);
        assert.deepEqual(actual, expected);
        assert.equal(actual.at(-1), "reply-3000");
        assert.isTrue(projection.visibleTurnItems.every((row, i) => row.position === i));
        assert.equal(history.hasMoreHistory, history.historyCursor !== null);
      };
      const read = Effect.fnUntraced(function* (cursor: string, target?: string) {
        const page = yield* store.getThreadHistoryPage(
          fork,
          cursor,
          target,
          target ? "around" : undefined,
        );
        for (const row of page.items) loaded.add(row.sourceItemId);
        if (target)
          assert.include(
            page.items.map((row) => row.sourceItemId),
            target,
          );
        projection = mergeOlderHistoryIntoProjection(
          projection,
          page.items,
          page.checkpoints,
          history.windows?.[0] ?? page.jump,
        );
        history = applyHistoryPageMeta(history, page, cursor);
        check();
      });
      check();
      for (const previous of saved) {
        const reused = keepOlderHistory(initial.projection, initial.latestLocalTurnOrdinal, {
          projection: previous.projection,
          history: historyOf(previous),
        });
        assert.equal(reused !== null, previous === saved[1]);
        if (reused) {
          for (const row of previous.projection.visibleTurnItems) loaded.add(row.sourceItemId);
          ({ projection, history } = reused);
          check();
        }
      }
      const cache = threadCacheWindow(projection, history.historyCursor);
      const cachedRows = projection.visibleTurnItems;
      const found = yield* store.searchThread({ threadId: fork, query: "Imported", index: 4 });
      assert.isDefined(found.match);
      yield* read(history.historyCursor!, found.match!.entryId);
      for (let i = 0; i < 12; i++)
        yield* read(history.historyCursor!, transcript[random(transcript.length - 100)]!);
      assert.deepEqual(projectionForCache(projection, cache).visibleTurnItems, cachedRows);
      // Lose the connection with holes on both sides of several search hits.
      yield* store.apply({
        ...run(fork, RunId.make("turn-3000"), 3000, "interrupted"),
        type: "run.updated",
      });
      yield* write({
        ...item("reply-3000", ordinal, "Stopped", "assistant_message", fork),
        runId: RunId.make("turn-3000"),
        status: "interrupted",
      });
      const reset = yield* open;
      const kept = keepOlderHistory(reset.projection, reset.latestLocalTurnOrdinal, {
        projection,
        history,
      });
      assert.isNotNull(kept);
      ({ projection, history } = kept!);
      assert.equal(projection.visibleTurnItems.at(-1)?.item.status, "interrupted");
      check();
      for (let step = 0; history.historyCursor; step++) {
        assert.isBelow(step, 300);
        const windows = history.windows;
        const window = windows?.[random(windows.length)];
        if (window?.next && random(2)) yield* read(history.historyCursor, window.next.id);
        else yield* read(window?.cursor ?? history.historyCursor);
      }
      assert.deepEqual(
        projection.visibleTurnItems.map((row) => row.sourceItemId),
        transcript,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a reconnect cannot keep a cached replay the server hid outside the new window", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const replay = RunId.make("replay");
      const resumed = RunId.make("resumed");
      yield* commit([run(threadId, replay, 2, "failed"), run(threadId, resumed, 3)]);
      const replies = (from: number, count: number, owner: RunId) =>
        Array.from({ length: count }, (_, i) => ({
          ...item(`row-${from + i}`, from + i, "Reply"),
          runId: owner,
        }));
      yield* putItems([
        ...replies(1, 100, runId),
        ...replies(101, 90, replay),
        ...replies(191, 40, resumed),
      ]);
      const open = Effect.gen(function* () {
        const snapshot = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          forWire: true,
        });
        const frame = buildBoundedThreadStreamSnapshot({
          ...snapshot,
          compactTurnItems: true,
          compactIds: true,
          dedupeBodies: true,
        });
        const codec = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
        const encoded = yield* Schema.encodeEffect(codec)(frame);
        const decoded = yield* Schema.decodeEffect(codec)(encoded);
        if (decoded.kind !== "snapshot") return assert.fail("Expected a snapshot");
        return { ...decoded, projection: boundedSnapshotProjection(decoded) };
      });
      const saved = yield* open;
      // A restart hid the copy, then the agent worked on. The new opening
      // window overlaps the old one but no longer loads the hidden run.
      yield* commit([
        { ...run(threadId, replay, 2, "rolled_back"), type: "run.updated", cleanup: true },
      ]);
      yield* putItems(replies(231, 55, resumed));
      const fresh = yield* open;
      const kept = keepOlderHistory(fresh.projection, fresh.latestLocalTurnOrdinal ?? null, {
        projection: saved.projection,
        history: {
          ...EMPTY_THREAD_HISTORY_META,
          historyCursor: saved.historyCursor ?? null,
          hasMoreHistory: true,
        },
      });
      const visible = (kept?.projection ?? fresh.projection).visibleTurnItems;
      assert.equal(visible.filter(({ item }) => item.runId === replay).length, 0);
      const cursor = kept ? kept.history.historyCursor : fresh.historyCursor;
      const older = yield* store.getThreadHistoryPage(threadId, cursor!);
      assert.deepEqual(
        [...older.items, ...visible].slice(-96).map((row) => row.sourceItemId),
        ["row-100", ...replies(191, 95, resumed).map((row) => row.id)],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a reconnect keeps the pages somebody reads after several turns were undone", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const turns = [2, 3, 4, 5].map((ordinal) => RunId.make(`turn-${ordinal}`));
      yield* commit(turns.map((id, index) => run(threadId, id, index + 2)));
      const rows = (from: number, count: number, owner: RunId) =>
        Array.from({ length: count }, (_, i) => ({
          ...item(`row-${from + i}`, from + i, "Reply"),
          runId: owner,
        }));
      const [replay, second, third, next] = turns as [RunId, RunId, RunId, RunId];
      yield* putItems([
        ...rows(1, 150, runId),
        ...rows(151, 20, replay),
        ...rows(171, 60, runId),
        ...rows(231, 10, second),
        ...rows(241, 10, third),
      ]);
      const open = Effect.gen(function* () {
        const bounded = buildBoundedThreadProjection(
          yield* store.getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
            forWire: true,
          }),
        );
        return { ...bounded, latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal ?? null };
      });
      const saved = yield* open;
      const page = yield* store.getThreadHistoryPage(threadId, saved.historyCursor!);
      const reading = {
        projection: mergeOlderHistoryIntoProjection(saved.projection, page.items),
        history: applyHistoryPageMeta(
          {
            ...EMPTY_THREAD_HISTORY_META,
            historyCursor: saved.historyCursor,
            hasMoreHistory: true,
          },
          page,
        ),
      };
      assert.isTrue(reading.projection.visibleTurnItems.some((row) => row.item.ordinal < 150));
      // Away from the chat, two turns are undone together, a restart hides an old copy in the
      // middle, and the agent goes on.
      yield* commit([
        { ...run(threadId, second, 3, "rolled_back"), type: "run.updated" },
        { ...run(threadId, third, 4, "rolled_back"), type: "run.updated" },
        { ...run(threadId, replay, 2, "rolled_back"), type: "run.updated", cleanup: true },
      ]);
      yield* putItems(rows(251, 30, next));
      const fresh = yield* open;
      const kept = keepOlderHistory(fresh.projection, fresh.latestLocalTurnOrdinal, reading);
      const first = reading.projection.visibleTurnItems[0]!.item.ordinal;
      assert.deepEqual(
        kept?.projection.visibleTurnItems.map((row) => row.sourceItemId),
        [...rows(first, 151 - first, runId), ...rows(171, 60, runId), ...rows(251, 30, next)].map(
          (row) => row.id,
        ),
      );
      assert.equal(kept?.history.historyCursor, reading.history.historyCursor);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("names the undone turns in an opening window, up to a limit", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const undone = (from: number, count: number) =>
        Array.from({ length: count }, (_, i) =>
          run(threadId, RunId.make(`undone-${from + i}`), from + i, "rolled_back"),
        );
      const names = Effect.map(
        store.getThreadSnapshotWindow(threadId, { rowLimit: 10 }),
        ({ projection }) => projection.rolledBackRuns,
      );
      assert.isUndefined(yield* names);
      yield* commit(undone(2, 100));
      const all = yield* names;
      assert.equal(all?.count, 100);
      assert.deepEqual(
        [...(all?.runIds ?? [])].toSorted(),
        undone(2, 100)
          .map(({ payload }) => payload.id)
          .toSorted(),
      );
      yield* commit(undone(102, 1));
      assert.deepEqual(yield* names, { count: 101, lastId: RunId.make("undone-102") });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues at a subagent card's old place after the card came back further down", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const card = subagent("card", 225, { title: "Task", status: "completed", result: "Done" });
      yield* putItems(
        Array.from({ length: 300 }, (_, i) => (i === 225 ? card : item(`row-${i}`, i, "Message"))),
      );
      const opened = buildBoundedThreadProjection(
        yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        }),
      );
      assert.equal(opened.projection.visibleTurnItems[0]?.sourceItemId, card.id);
      yield* putItems([{ ...card, ordinal: 300 }], "returned");
      const older = yield* store.getThreadHistoryPage(threadId, opened.historyCursor!);
      assert.equal(older.items.at(-1)?.sourceItemId, "row-224");
      // Find still jumps from there instead of reading everything in between.
      const found = yield* store.getThreadHistoryPage(
        threadId,
        opened.historyCursor!,
        "row-10",
        "around",
      );
      assert.equal(found.jump?.anchor.ordinal, 225);
      assert.isTrue(found.items.some((row) => row.sourceItemId === "row-10"));
      const snapshot = yield* store.getThreadSnapshot(threadId);
      const full = selectHistoryPageFromCursor({
        cursor: opened.historyCursor!,
        items: snapshot.projection.visibleTurnItems,
        snapshotSequence: snapshot.snapshotSequence,
      });
      assert.equal(full.items.at(-1)?.sourceItemId, "row-224");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("never jumps over part of a long fork when the last input was undone", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const child = ThreadId.make("long-fork");
      const kept = RunId.make("long-turn");
      const undone = RunId.make("undone");
      yield* commit([forkThread(child, threadId, runId), run(child, kept), run(child, undone, 2)]);
      yield* putItems([
        item("source", 1, "Original prompt", "user_message"),
        { ...item("prompt", 1, "Go", "user_message", child), runId: kept },
        ...Array.from({ length: 550 }, (_, i) => ({
          ...item(`step-${i}`, i + 2, "Reply", "assistant_message", child),
          runId: kept,
        })),
        { ...item("undo", 552, "Undo this", "user_message", child), runId: undone },
      ]);
      yield* commit([{ ...run(child, undone, 2, "rolled_back"), type: "run.updated" }]);
      const opened = buildBoundedThreadProjection(
        yield* store.getThreadSnapshotWindow(child, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          forWire: true,
        }),
      );
      const rows = [...opened.projection.visibleTurnItems];
      let cursor = opened.historyCursor;
      while (cursor) {
        const page = yield* store.getThreadHistoryPage(child, cursor);
        assert.notEqual(page.nextCursor, cursor);
        rows.unshift(...page.items);
        cursor = page.nextCursor;
      }
      assert.lengthOf(rows, 553);
      assert.deepEqual(
        rows.map((row) => row.sourceItemId),
        [
          "source",
          `turn-item:fork:${child}`,
          "prompt",
          ...Array.from({ length: 550 }, (_, i) => `step-${i}`),
        ],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a fork with its own prompt reaches all of the very long turn it came from", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const child = ThreadId.make("fork-of-long-turn");
      const own = RunId.make("own-turn");
      yield* commit([forkThread(child, threadId, runId), run(child, own)]);
      yield* putItems([
        item("source", 1, "Original prompt", "user_message"),
        ...Array.from({ length: 550 }, (_, i) => item(`step-${i}`, i + 2, "Reply")),
        { ...item("prompt", 1, "Go on", "user_message", child), runId: own },
        { ...item("answer", 2, "Done", "assistant_message", child), runId: own },
      ]);
      const opened = buildBoundedThreadProjection(
        yield* store.getThreadSnapshotWindow(child, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          forWire: true,
        }),
      );
      assert.isTrue(opened.hasMoreHistory);
      const rows = [...opened.projection.visibleTurnItems];
      let cursor = opened.historyCursor;
      while (cursor) {
        const page = yield* store.getThreadHistoryPage(child, cursor);
        assert.notEqual(page.nextCursor, cursor);
        rows.unshift(...page.items);
        cursor = page.nextCursor;
      }
      assert.deepEqual(
        rows.map((row) => row.sourceItemId),
        (yield* store.getThreadSnapshot(child)).projection.visibleTurnItems.map(
          (row) => row.sourceItemId,
        ),
      );
      assert.lengthOf(rows, 554);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a gallery page crosses folded commands to reach older pictures", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const picture = (id: string, position: number) =>
        item(id, position, `![${id}](https://example.test/${id}.png)`);
      yield* putItems([
        picture("first", 1),
        ...Array.from({ length: 320 }, (_, index) => ({
          ...item(`tool:${index}`, index + 2, ""),
          type: "command_execution" as const,
          input: "pwd",
          output: "output",
          exitCode: 0,
        })),
        picture("second", 322),
        item("anchor", 323, "latest"),
      ]);
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: "anchor",
        position: 322,
      });
      const page = yield* projection.getThreadMediaPage(threadId, cursor);
      assert.deepEqual(
        page.items.map((row) => row.sourceItemId),
        ["first", "second"],
      );
      assert.isFalse(page.hasMoreHistory);
      const pictures = Array.from(
        { length: 70 },
        (_, i) => `![photo](https://example.test/${i}.png)`,
      );
      yield* putItems([item("second", 322, pictures.join("\n"))], "dense");
      const latest = yield* projection.getThreadMediaPage(threadId, cursor);
      const rest = yield* projection.getThreadMediaPage(threadId, latest.nextCursor!);
      assert.lengthOf(latest.items, 64);
      assert.lengthOf(rest.items, 7);
      assert.equal(rest.items[0]?.sourceItemId, "first");
      assert.isNull(rest.nextCursor);
      // An older server sent the same 64 pictures but had only seen the newest 75 rows.
      const legacy = yield* projection.getThreadMediaPage(
        threadId,
        encodeThreadMediaCursor(cursor, 6),
      );
      assert.deepEqual(legacy.items, rest.items.slice(1));
      assert.isTrue(legacy.hasMoreHistory);
      const oldest = yield* projection.getThreadMediaPage(threadId, legacy.nextCursor!);
      assert.deepEqual(oldest.items, rest.items.slice(0, 1));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("opens a fork with late output from earlier runs and runless imports", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const source = thread(threadId, projectId);
      const child = thread(ThreadId.make("thread:late-fork"), projectId);
      const boundary = RunId.make("run:boundary");
      const later = RunId.make("run:later");
      yield* commit([
        run(threadId, boundary, 2),
        run(threadId, later, 3),
        {
          ...child,
          payload: { ...child.payload, forkedFrom: { type: "run", threadId, runId: boundary } },
        },
      ]);
      yield* putItems([
        { ...item("boundary", 1, "second turn"), runId: boundary },
        item("late", 2, "first turn finished"),
        { ...item("import", 3, "old message"), runId: null },
        { ...item("later", 4, "after the fork"), runId: later },
      ]);
      for (const imported of [false, true]) {
        if (imported) {
          yield* commit([
            {
              ...source,
              type: "thread.metadata-updated",
              id: EventId.make("import"),
              payload: { ...source.payload, historyOrigin: "v1_import" },
            },
          ]);
        }
        const full = yield* store.getThreadSnapshot(child.threadId);
        const window = yield* store.getThreadSnapshotWindow(child.threadId, { rowLimit: 2 });
        assert.deepEqual(
          window.projection.visibleTurnItems.map((row) => row.sourceItemId),
          full.projection.visibleTurnItems.slice(-3).map((row) => row.sourceItemId),
        );
        const anchored = yield* store.getThreadSnapshotWindow(child.threadId, {
          rowLimit: 2,
          anchorItemId: TurnItemId.make("late"),
        });
        assert.deepEqual(
          anchored.projection.visibleTurnItems.slice(0, -1).map((row) => row.sourceItemId),
          ["boundary", "late"],
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "pages inherited replies and media without reading later runs of the original chat",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const child = ThreadId.make("thread:fork");
        const created = thread(child, projectId);
        const undone = run(threadId, RunId.make("undone"), 2, "rolled_back");
        const boundary = run(threadId, RunId.make("boundary"), 3, "rolled_back");
        const later = run(threadId, RunId.make("later"), 4);
        yield* commit([
          undone,
          boundary,
          later,
          {
            ...created,
            payload: {
              ...created.payload,
              forkedFrom: { type: "run", threadId, runId: boundary.payload.id },
            },
          },
        ]);
        const picture = "![picture](https://example.test/picture.png)";
        // A turn's final output can arrive after another turn has started.
        yield* putItems([
          item("first", 1, picture),
          { ...item("undone", 2, picture), runId: undone.payload.id },
          { ...item("after", 3, picture), runId: later.payload.id },
          { ...item("unattached", 4, picture), runId: null },
          { ...item("kept", 5, picture), runId: boundary.payload.id },
          { ...item("anchor", 6, "newest"), runId: boundary.payload.id },
        ]);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "anchor",
          position: 2,
        });
        const snapshot = yield* projection.getThreadSnapshot(child);
        const expected = snapshot.projection.visibleTurnItems.slice(0, -2);
        assert.deepEqual(
          expected.map((row) => row.sourceItemId),
          ["first", "kept"],
        );
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${later.payload.id}`;
        const page = yield* projection.getThreadHistoryPage(child, cursor);
        assert.deepEqual(page.items, expected);
        assert.isFalse(page.hasMoreHistory);
        assert.deepEqual(
          (yield* projection.getThreadHistoryPage(child, cursor, "first")).items,
          expected,
        );
        assert.lengthOf((yield* projection.getThreadMediaPage(child, cursor)).items, 2);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("jumps through nested fork markers without confusing repeated ordinals", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const middle = ThreadId.make("thread:middle");
      const nested = ThreadId.make("thread:nested");
      const middleRun = RunId.make("run:middle");
      yield* commit([
        forkThread(middle, threadId, runId),
        run(middle, middleRun),
        forkThread(nested, middle, middleRun),
      ]);
      yield* putItems([
        ...Array.from({ length: 110 }, (_, i) => item(`root-${i}`, i, "first")),
        ...Array.from({ length: 110 }, (_, i) => ({
          ...item(`middle-${i}`, i, "second", "assistant_message", middle),
          runId: middleRun,
        })),
        { ...item("tail", 1, "local", "user_message", nested), runId: null },
      ]);
      const marker = (id: ThreadId) => `turn-item:fork:${id}`;
      const jump = (target: string, sourceThreadId = nested, sourceItemId = "tail") =>
        store.getThreadHistoryPage(
          nested,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId,
            sourceItemId,
            position: 1,
          }),
          target,
          "around",
        );
      const rows = (yield* store.getThreadSnapshot(nested)).projection.visibleTurnItems;
      for (const [target, next] of [
        ["root-4", "root-54"],
        ["root-60", marker(middle)],
        ["root-100", "middle-39"],
        [marker(middle), "middle-49"],
        ["middle-60", marker(nested)],
      ] as const) {
        const page = yield* jump(target);
        assert.deepEqual(page.jump?.forkOrder, [threadId, middle, nested]);
        assert.equal(page.jump?.anchor.id, "tail");
        assert.equal(page.jump?.next.id, next);
        assert.isTrue(page.items.some((row) => row.sourceItemId === target));
        const end = rows.findIndex((row) => row.sourceItemId === next);
        assert.deepEqual(
          page.items.map((row) => row.sourceItemId),
          rows.slice(end - page.items.length, end).map((row) => row.sourceItemId),
        );
        if (page.nextCursor) {
          assert.equal(decodeThreadHistoryCursor(page.nextCursor).p, end - page.items.length);
        }
      }
      const page = yield* jump("root-4", middle, marker(nested));
      assert.equal(page.jump?.anchor.type, "fork");
      assert.equal(page.jump?.anchor.threadId, nested);
      assert.equal(page.jump?.next.threadId, threadId);
      assert.equal((yield* jump("tail", threadId, "root-60")).jump, undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "matches the full reader across seeded fork chains, undo histories and tied ordinals",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        yield* createProject(projectId);
        let seed = 12000;
        const random = (limit: number) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return Math.floor((seed / 4294967296) * limit);
        };
        for (let sample = 0; sample < 6; sample++) {
          const depth = sample % 3;
          const owner = (level: number) => ThreadId.make(`sample-${sample}-${level}`);
          const key = (level: number, n: number) => RunId.make(`run-${owner(level)}-${n}`);
          for (let level = 0; level <= depth; level++) {
            const id = owner(level);
            const created =
              level === 0
                ? thread(id, projectId)
                : forkThread(id, owner(level - 1), key(level - 1, 5));
            yield* store.apply({
              ...created,
              payload: {
                ...created.payload,
                ...(level === 0 && sample < 3 && { historyOrigin: "v1_import" as const }),
                ...(level < depth && (sample % 2 ? { archivedAt: at(5) } : { deletedAt: at(5) })),
              },
            });
            for (let n = 1; n <= 6; n++)
              yield* store.apply(run(id, key(level, n), n, n === 2 ? "rolled_back" : "completed"));
            // Turn 2 was undone before the fork, turn 3 afterwards.
            yield* store.apply(run(id, key(level, 3), 3, "rolled_back"));
            yield* putItems(
              Array.from({ length: 85 }, (_, i) => ({
                ...item(
                  `${id}:${i}`,
                  random(60),
                  "![image](https://example.test/image.png)",
                  i % 9 === 0 ? "user_message" : "assistant_message",
                  id,
                ),
                runId: i % 8 === 0 ? null : key(level, 1 + random(6)),
              })),
            );
          }
          const id = owner(depth);
          const { projection, snapshotSequence } = yield* store.getThreadSnapshot(id);
          const rows = projection.visibleTurnItems;
          // Even an unrelated unreadable run used to break every page of a fork.
          if (depth) {
            yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
            WHERE run_id = ${key(0, 6)}`;
          }
          for (const pos of [rows.length - 1, random(rows.length), random(rows.length)]) {
            const row = rows[pos]!;
            const cursor = encodeThreadHistoryCursor({
              snapshotSequence,
              sourceThreadId: row.sourceThreadId,
              sourceItemId: row.sourceItemId,
              position: pos,
            });
            const page = yield* store.getThreadHistoryPage(id, cursor);
            const expected = selectHistoryPageFromCursor({ items: rows, cursor, snapshotSequence });
            assert.deepEqual(page.items, expected.items);
            assert.equal(page.nextCursor, expected.nextCursor);
            for (const view of ["activity", "messages"] as const) {
              const timeline = yield* store.getTimelinePage(id, {
                view,
                beforePosition: pos,
                limit: 12,
              });
              const matches = rows
                .slice(0, pos)
                .filter((r) => view === "activity" || r.item.type !== "fork");
              assert.deepEqual(timeline, {
                items: matches.slice(-12),
                totalItems: rows.length,
                hasMore: matches.length > 12,
              });
            }
            const single = yield* store.getTimelinePage(id, { itemId: row.sourceItemId, limit: 1 });
            assert.deepEqual(single.items, [row]);
          }
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pages across two fork markers and missing anchors without reading old runs", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      const child = ThreadId.make("thread:child");
      const nested = ThreadId.make("thread:nested");
      const childRun = RunId.make("run:child");
      const source = thread(threadId, projectId, { deletedAt: at(5) });
      yield* commit([
        {
          ...source,
          type: "thread.deleted",
          id: EventId.make("delete"),
          payload: { ...source.payload, historyOrigin: "v1_import" },
        },
        forkThread(child, threadId, runId),
        run(child, childRun),
        forkThread(nested, child, childRun),
      ]);
      const picture = "![photo](https://example.test/image.png)";
      yield* putItems([
        item("root", 1, picture),
        { ...item("import", 2, picture), runId: null },
        { ...item("child", 1, picture, "assistant_message", child), runId: childRun },
        { ...item("nested", 1, picture, "assistant_message", nested), runId: null },
      ]);
      const { visibleTurnItems } = (yield* store.getThreadSnapshot(nested)).projection;
      assert.lengthOf(visibleTurnItems, 6);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id IN (${runId}, ${childRun})`;
      for (const [position, row] of visibleTurnItems.entries()) {
        const cursor = (sourceItemId: string) =>
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: row.sourceThreadId,
            sourceItemId,
            position,
          });
        const expected = visibleTurnItems.slice(0, position);
        for (const id of [row.sourceItemId, "gone"]) {
          const page = yield* store.getThreadHistoryPage(nested, cursor(id));
          assert.deepEqual(page.items, expected);
          const media = yield* store.getThreadMediaPage(nested, cursor(id));
          assert.deepEqual(
            media.items.map((entry) => entry.sourceItemId),
            expected
              .filter((entry) => entry.item.type !== "fork")
              .map((entry) => entry.sourceItemId),
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "counts an unchanged fork's earlier rows once and updates cursor positions after a source edit",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const child = ThreadId.make("thread:read-again");
        const created = thread(child, projectId);
        yield* commit([
          {
            ...created,
            payload: { ...created.payload, forkedFrom: { type: "run", threadId, runId } },
          },
        ]);
        yield* putItems(Array.from({ length: 800 }, (_, i) => item(`row-${i}`, i + 1, "Reply")));
        let counts = 0;
        const tracer = Tracer.make({
          span: (options) =>
            Object.assign(new Tracer.NativeSpan(options), {
              attribute: (key: string, value: unknown) => {
                if (
                  key === "db.query.text" &&
                  /COUNT\(\*\) AS count\s+FROM orchestration_v2_projection_turn_items/i.test(
                    String(value),
                  )
                )
                  counts++;
              },
            }),
        });
        const read = (cursor: string) =>
          projection
            .getThreadHistoryPage(child, cursor)
            .pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Statement.SpanPropagationEnabled, true),
            );
        // Opening a chat gives a position in the window, not the whole chat.
        const first = yield* read(
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "row-799",
            position: 12,
          }),
        );
        const second = yield* read(first.nextCursor!);
        assert.equal(decodeThreadHistoryCursor(second.nextCursor!).p, 649);
        assert.equal(counts, 1);
        yield* putItems([item("late", 0, "Recovered earlier reply")]);
        const updated = yield* read(first.nextCursor!);
        assert.deepEqual(updated.items, second.items);
        assert.equal(decodeThreadHistoryCursor(updated.nextCursor!).p, 650);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "sends activity once on the way to a distant result and previews the result itself",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = [
          item("wanted", 0, "start", "user_message"),
          ...Array.from({ length: 810 }, (_, index) => ({
            ...item(`command:${index}`, index + 1, ""),
            type: "command_execution" as const,
            input: "pwd",
            output: "output",
            exitCode: 0,
          })),
          item("anchor", 811, "last"),
        ];
        yield* putItems(items);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "anchor",
          position: 811,
        });
        const preview = yield* projection.getThreadHistoryPage(threadId, cursor, "wanted", true);
        assert.equal(preview.items.length, 0);
        const first = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "wanted",
          "if-target",
        );
        const full = yield* projection.getThreadHistoryPage(threadId, cursor, "wanted");
        assert.deepEqual(first, { ...full, includesActivity: true });
        assert.equal(full.items.length, 800);
        const next = yield* projection.getThreadHistoryPage(
          threadId,
          first.nextCursor!,
          "wanted",
          "if-target",
        );
        assert.deepEqual(
          next.items.map((row) => row.sourceItemId),
          ["wanted"],
        );
        assert.notProperty(next, "includesActivity");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops scrolling and jumps at the byte limit before decoding distant rows", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const sql = yield* SqlClient.SqlClient;
      yield* putItems([
        item("target", 0, "wanted", "user_message"),
        ...Array.from({ length: 250 }, (_, i) => item(`old:${i}`, i + 1, "old")),
        item("large", 251, "x".repeat(THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes)),
        item("recent", 252, "recent"),
        item("anchor", 253, "new"),
      ]);
      // An old item that can no longer be decoded is far outside the requested page.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
        WHERE turn_item_id = 'old:0'`;
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: "anchor",
        position: 253,
      });
      const page = yield* projection.getThreadHistoryPage(threadId, cursor, "target");
      assert.deepEqual(
        page.items.map((row) => row.sourceItemId),
        ["recent"],
      );
      assert.isTrue(page.hasMoreHistory);
      const next = yield* projection.getThreadHistoryPage(threadId, page.nextCursor!, "target");
      assert.deepEqual(
        next.items.map((row) => row.sourceItemId),
        ["large"],
      );
      assert.isTrue(next.hasMoreHistory);
      const scrolled = yield* projection.getThreadHistoryPage(threadId, cursor);
      assert.deepEqual(scrolled, page);
      assert.deepEqual(
        yield* projection.getThreadHistoryPage(threadId, scrolled.nextCursor!),
        next,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "combines history pages through a match's message identity without skipping intervening turns",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = Array.from({ length: 45 }, (_, turn) => [
          item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
          {
            ...item(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
            messageId: MessageId.make(`message:${turn}`),
          },
          {
            ...item(`tool:${turn}`, turn * 3 + 2, ""),
            type: "command_execution" as const,
            input: "pwd",
            output: (turn === 0 ? "no such file " : "") + "huge output".repeat(6000),
            exitCode: 0,
          },
        ]).flat();
        yield* putItems(items);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: "absent",
          position: items.length,
        });
        const ordinary = yield* projection.getThreadHistoryPage(threadId, cursor);
        assert.equal(ordinary.items[0]?.sourceItemId, "user:25");
        const targeted = yield* projection.getThreadHistoryPage(threadId, cursor, "message:10");
        assert.equal(targeted.items[0]?.sourceItemId, "user:10");
        assert.deepEqual(
          targeted.items.map((row) => row.sourceItemId),
          items.slice(30).map((entry) => entry.id),
        );
        const conversation = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "message:10",
          true,
        );
        assert.equal(conversation.nextCursor, targeted.nextCursor);
        assert.equal(conversation.hasMoreHistory, targeted.hasMoreHistory);
        assert.deepEqual(
          conversation.items.map((row) => row.sourceItemId),
          targeted.items
            .filter((row) => row.item.type !== "command_execution")
            .map((row) => row.sourceItemId),
        );
        assert.equal(conversation.items.length, 70);
        assert.equal(targeted.items.length, 105);
        assert.isTrue(targeted.hasMoreHistory);
        const earlier = yield* projection.getThreadHistoryPage(threadId, targeted.nextCursor!);
        assert.deepEqual(
          earlier.items.map((row) => row.sourceItemId),
          items.slice(0, 30).map((entry) => entry.id),
        );
        assert.isFalse(earlier.hasMoreHistory);
        const all = yield* projection.getThreadHistoryPage(threadId, cursor, "message:0");
        assert.deepEqual(
          all.items.map((row) => row.sourceItemId),
          items.map((entry) => entry.id),
        );
        assert.isFalse(all.hasMoreHistory);
        const command = all.items[2]!.item;
        if (command.type !== "command_execution") return assert.fail("Missing command");
        assert.isUndefined(command.output);
        assert.isTrue(command.outputOmitted);
        assert.isTrue(command.outputIndicatesFailure);
        const absent = yield* Effect.flip(
          projection.getThreadHistoryPage(threadId, cursor, "another-thread-message"),
        );
        assert.equal(absent._tag, "ProjectionStoreHistoryTargetNotFoundError");
        assert.deepEqual(yield* projection.getThreadHistoryPage(threadId, cursor), ordinary);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "a page on the way to a far message is what the whole chat gives, without reading it",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        let seed = 7;
        const random = (below: number) => {
          seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
          return Math.floor((seed / 0x80000000) * below);
        };
        const iso = DateTime.formatIso(at(1));
        const rows: Array<Record<string, unknown>> = [];
        const messages: Array<Record<string, unknown>> = [];
        const add = (runId: string, type: string, fields: object = {}, hasMessage = false) => {
          const ordinal = rows.length;
          const id = `row:${ordinal}`;
          const messageId = hasMessage ? `message:${ordinal}` : undefined;
          rows.push({
            turn_item_id: id,
            thread_id: threadId,
            run_id: runId,
            node_id: null,
            ordinal,
            type,
            status: "completed",
            updated_at: iso,
            payload_json: JSON.stringify({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: iso,
              completedAt: iso,
              updatedAt: iso,
              type,
              ...(messageId === undefined ? {} : { messageId }),
              ...fields,
            }),
          });
          if (messageId === undefined) return;
          messages.push({
            message_id: messageId,
            thread_id: threadId,
            run_id: runId,
            role: type === "user_message" ? "user" : "assistant",
            streaming: 0,
            created_at: iso,
            updated_at: iso,
            payload_json: JSON.stringify({
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: type === "user_message" ? "user" : "assistant",
              text: "Said",
              attachments: [],
              streaming: false,
              createdAt: iso,
              updatedAt: iso,
            }),
          });
        };
        // Short turns, long ones, one longer than any page, and a stretch no person wrote in.
        for (let turn = 2; rows.length < 3_600; turn += 1) {
          const id = `run:${turn}`;
          const agentsOnly = rows.length > 200 && rows.length < 1_500;
          const status =
            random(12) === 0 ? "rolled_back" : random(12) === 0 ? "cancelled" : "completed";
          yield* projection.apply(run(threadId, RunId.make(id), turn, status));
          if (random(5) === 0)
            add(id, "notification", {
              source: { kind: "monitor" },
              outcome: "completed",
              summary: "Woke up",
            });
          else {
            add(
              id,
              "user_message",
              {
                text: "Do this",
                attachments: [],
                inputIntent: status === "cancelled" ? "queued_turn" : "turn_start",
                createdBy: agentsOnly || random(6) === 0 ? "agent" : "user",
                creationSource: "web",
              },
              true,
            );
          }
          const stopped = random(4) === 0;
          if (stopped) add(id, "run_interrupt_request", { message: "Stop" });
          const size =
            rows.length > 2_300 && rows.length < 2_400 ? 1_100 : random(3) === 0 ? 60 : 4;
          for (let step = 0; step < size; step += 1) {
            if (step % 9 === 3)
              add(id, "assistant_message", { text: "Said", streaming: false }, true);
            else add(id, "command_execution", { input: "pwd", output: "/work", exitCode: 0 });
          }
          if (stopped) add(id, "run_interrupt_result", { message: "Stopped" });
        }
        for (let from = 0; from < rows.length; from += 500)
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(rows.slice(from, from + 500))}`;
        for (let from = 0; from < messages.length; from += 500)
          yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert(messages.slice(from, from + 500))}`;

        const { visibleTurnItems: shown } = (yield* projection.getThreadSnapshot(threadId))
          .projection;
        assert.isBelow(shown.length, rows.length);
        let wholeReads = 0;
        const tracer = Tracer.make({
          span: (options) =>
            Object.assign(new Tracer.NativeSpan(options), {
              attribute: (key: string, value: unknown) => {
                if (key === "db.query.text" && String(value).includes("WITH identities"))
                  wholeReads += 1;
              },
            }),
        });
        for (let probe = 0; probe < 60; probe += 1) {
          const from = 1 + random(shown.length - 1);
          const target = random(3) === 0 ? random(from) : Math.max(0, from - 1 - random(900));
          const { item: wanted } = shown[target]!;
          const entryId =
            probe % 5 === 0 ? undefined : "messageId" in wanted ? wanted.messageId : wanted.id;
          const conversationOnly = probe % 2 === 0;
          const read = (sourceItemId: string, position: number) =>
            projection.getThreadHistoryPage(
              threadId,
              encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId,
                position,
              }),
              entryId,
              conversationOnly,
            );
          const page = yield* read(shown[from]!.sourceItemId, 0).pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          );
          // A missing row must recover the same page using only the recorded position.
          assert.deepEqual(page, yield* read("gone", from), `from ${from} to ${target}`);
        }
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: shown.at(-1)!.sourceItemId,
          position: shown.length - 1,
        });
        // A legacy message may exist only in the timeline. The message table alone
        // also cannot prove a jump will land after its item has been removed.
        const first = shown.find((row) => row.item.type === "assistant_message")!;
        if (first.item.type !== "assistant_message") return assert.fail("Missing answer");
        const before = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          first.item.messageId,
        );
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = ${first.item.messageId}`;
        assert.deepEqual(
          yield* projection.getThreadHistoryPage(threadId, cursor, first.item.messageId),
          before,
        );
        const second = shown.find((row) => row !== first && row.item.type === "assistant_message")!;
        if (second.item.type !== "assistant_message") return assert.fail("Missing second answer");
        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${second.sourceItemId}`;
        const removed = yield* Effect.flip(
          projection.getThreadHistoryPage(threadId, cursor, second.item.messageId),
        );
        assert.equal(removed._tag, "ProjectionStoreHistoryTargetNotFoundError");
        for (const conversationOnly of [true, false]) {
          const error = yield* Effect.flip(
            projection.getThreadHistoryPage(threadId, cursor, "message:deleted", conversationOnly),
          ).pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          );
          assert.equal(error._tag, "ProjectionStoreHistoryTargetNotFoundError");
        }
        assert.equal(wholeReads, 0);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pages long turns without duplicating or skipping messages", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 45 }, (_, turn) => [
        item(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
        {
          ...item(`steer:${turn}`, turn * 3 + 1, "steer", "user_message"),
          inputIntent: "steer" as const,
        },
        item(
          `answer:${turn}`,
          turn * 3 + 2,
          turn === 40 ? "large ".repeat(200_000) : `answer ${turn}`,
        ),
      ]).flat();
      yield* putItems(items);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: rows.length,
      });
      const collected: string[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        // A turn larger than the byte budget is split, but only a lone oversized item may exceed it.
        assert.isTrue(
          page.items.length === 1 ||
            Buffer.byteLength(JSON.stringify(page.items), "utf8") <=
              THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        collected.unshift(...page.items.map((row) => String(row.sourceItemId)));
        cursor = page.nextCursor;
      }
      assert.deepEqual(
        collected,
        items.map((entry) => String(entry.id)),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("enforces fallback item and byte limits and always admits an oversized row", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 80 }, (_, ordinal) =>
          item(`row:${ordinal}`, ordinal, ordinal < 78 ? "small" : "large ".repeat(200_000)),
        ),
      );
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: rows.length,
      });
      const sizes: number[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        sizes.push(page.items.length);
        cursor = page.nextCursor;
      }
      assert.deepEqual(sizes, [1, 1, 75, 3]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns an ordinary page when a jump target is already at or after the cursor", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const forkId = ThreadId.make("thread:jump-at-or-after");
      const created = thread(forkId, projectId);
      const laterRun = RunId.make("run:later-after-fork");
      const localRun = RunId.make("run:fork-local");
      const undoneLocalRun = RunId.make("run:fork-local-undone");
      yield* commit([
        run(threadId, laterRun, 2),
        {
          ...created,
          payload: { ...created.payload, forkedFrom: { type: "run", threadId, runId } },
        },
        run(forkId, localRun, 1),
        run(forkId, undoneLocalRun, 2, "rolled_back"),
      ]);
      yield* putItems([
        item("old", 1, "old"),
        item("anchor", 2, "anchor"),
        item("newer", 3, "newer"),
        { ...item("post-fork", 4, "after fork"), runId: laterRun },
        { ...item("fork-local", 1, "local reply", "assistant_message", forkId), runId: localRun },
        {
          ...item("fork-undone", 2, "undone reply", "assistant_message", forkId),
          runId: undoneLocalRun,
        },
      ]);
      let wholeReads = 0;
      const tracer = Tracer.make({
        span: (options) =>
          Object.assign(new Tracer.NativeSpan(options), {
            attribute: (key: string, value: unknown) => {
              if (key === "db.query.text" && String(value).includes("WITH identities"))
                wholeReads += 1;
            },
          }),
      });
      const check = (tid: ThreadId, cursorItem: string, position: number, throughEntryId: string) =>
        Effect.gen(function* () {
          const fast = yield* projection
            .getThreadHistoryPage(
              tid,
              encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId: cursorItem,
                position,
              }),
              throughEntryId,
            )
            .pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Statement.SpanPropagationEnabled, true),
            );
          const slow = yield* projection.getThreadHistoryPage(
            tid,
            encodeThreadHistoryCursor({
              snapshotSequence: 0,
              sourceThreadId: threadId,
              sourceItemId: "gone",
              position,
            }),
            throughEntryId,
          );
          assert.deepEqual(fast, slow);
        });

      // On a plain thread, targeting the cursor item itself or a newer item returns an ordinary page.
      yield* check(threadId, "anchor", 1, "anchor");
      yield* check(threadId, "anchor", 1, "newer");
      // On a fork paging inside its source chat, targeting the cursor, a newer inherited item,
      // the fork marker, or a visible local item returns an ordinary page without reading the whole chat.
      yield* check(forkId, "anchor", 1, "anchor");
      yield* check(forkId, "anchor", 1, "newer");
      yield* check(forkId, "anchor", 1, `turn-item:fork:${forkId}`);
      yield* check(forkId, "anchor", 1, "fork-local");
      // A reader that can skip rows gets the same ordinary page: there is nothing to skip to.
      const around = (tid: ThreadId, target: string) =>
        projection.getThreadHistoryPage(
          tid,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "newer",
            position: 2,
          }),
          target,
          "around",
        );
      for (const [tid, target] of [
        [threadId, "newer"],
        [threadId, "post-fork"],
        [forkId, "old"],
        [forkId, "fork-local"],
      ] as const) {
        const page = yield* around(tid, target);
        assert.notProperty(page, "jump");
        assert.deepEqual(
          page.items.map((row) => row.sourceItemId),
          ["old", "anchor"],
        );
      }
      assert.equal(
        (yield* Effect.flip(around(threadId, "fork-local")))._tag,
        "ProjectionStoreHistoryTargetNotFoundError",
      );
      // Post-fork source items and undone local items still fail as not found.
      for (const missing of ["post-fork", "fork-undone", "missing"]) {
        const error = yield* Effect.flip(
          projection
            .getThreadHistoryPage(
              forkId,
              encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId: "anchor",
                position: 1,
              }),
              missing,
            )
            .pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Statement.SpanPropagationEnabled, true),
            ),
        );
        assert.equal(error._tag, "ProjectionStoreHistoryTargetNotFoundError");
      }
      assert.equal(wholeReads, 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("goes on right before an undone turn that the opening window ended in", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const undone = RunId.make("undone");
      const last = RunId.make("last");
      yield* commit([run(threadId, undone, 2), run(threadId, last, 3)]);
      yield* putItems([
        ...Array.from({ length: 900 }, (_, i) => item(`row-${i}`, i, `message ${i}`)),
        ...Array.from({ length: 300 }, (_, i) => ({
          ...item(`undone-${i}`, 1_000 + i, `copy ${i}`),
          runId: undone,
        })),
        { ...item("newest", 2_000, "newest"), runId: last },
      ]);
      // An opening window counts positions from its own first row.
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: "undone-250",
        position: 12,
      });
      yield* commit([
        { ...run(threadId, undone, 2, "rolled_back"), id: EventId.make("undo-the-turn") },
      ]);
      const shown = (page: { readonly items: ReadonlyArray<{ readonly sourceItemId: string }> }) =>
        page.items.map((row) => row.sourceItemId);
      const page = yield* store.getThreadHistoryPage(threadId, cursor);
      assert.equal(shown(page).at(-1), "row-899");
      assert.isTrue(page.hasMoreHistory);
      const next = yield* store.getThreadHistoryPage(threadId, page.nextCursor!);
      assert.equal(Number(shown(next).at(-1)!.slice(4)) + 1, Number(shown(page)[0]!.slice(4)));
      // A jump from there lands on its message and can close the gap later.
      const jump = yield* store.getThreadHistoryPage(threadId, cursor, "row-5", "around");
      assert.include(shown(jump), "row-5");
      assert.equal(jump.jump?.anchor.id, "undone-250");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues at a subagent card's old place after another chat takes it over", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const other = ThreadId.make("adopter");
      const otherRun = RunId.make("adopted");
      yield* commit([thread(other, projectId), run(other, otherRun)]);
      const card = subagent("card", 225, { title: "Task", status: "completed", result: "Done" });
      yield* putItems(
        Array.from({ length: 300 }, (_, i) => (i === 225 ? card : item(`row-${i}`, i, "Message"))),
      );
      const opened = buildBoundedThreadProjection(
        yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        }),
      );
      assert.equal(opened.projection.visibleTurnItems[0]?.sourceItemId, card.id);
      yield* putItems([{ ...card, threadId: other, runId: otherRun, ordinal: 1 }]);
      const older = yield* store.getThreadHistoryPage(threadId, opened.historyCursor!);
      assert.equal(older.items.at(-1)?.sourceItemId, "row-224");
      assert.isTrue(older.hasMoreHistory);

      // This time both the anchor and an earlier row disappear. Even an absolute
      // position would now point into the following page.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN ('row-1', ${older.items[0]!.sourceItemId})`;
      const more = yield* store.getThreadHistoryPage(threadId, older.nextCursor!);
      assert.equal(more.items.at(-1)?.item.ordinal, older.items[0]!.item.ordinal - 1);
      const snapshot = yield* store.getThreadSnapshot(threadId);
      const full = selectHistoryPageFromCursor({
        cursor: older.nextCursor!,
        items: snapshot.projection.visibleTurnItems,
        snapshotSequence: snapshot.snapshotSequence,
      });
      assert.deepEqual(more.items, full.items);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("falls back to a contiguous page instead of jumping when the cursor row is gone", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      yield* putItems(Array.from({ length: 120 }, (_, i) => item(`row-${i}`, i, `message ${i}`)));
      const exactPage = yield* store.getThreadHistoryPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "row-119",
          position: 119,
        }),
        "row-5",
        "around",
      );
      assert.isDefined(exactPage.jump);
      // If the cursor row was undone or removed, a position fallback guesses the
      // boundary and must not invent a disjoint jump anchor for the client.
      const fallbackPage = yield* store.getThreadHistoryPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "gone-cursor",
          position: 119,
        }),
        "row-5",
        "around",
      );
      assert.isUndefined(fallbackPage.jump);
      assert.equal(fallbackPage.items.at(-1)?.sourceItemId, "row-118");
      assert.isTrue(fallbackPage.items.some((row) => row.sourceItemId === "row-5"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps self-forked and cyclic fork chains consistent across snapshots and paging", () =>
    Effect.gen(function* () {
      const store = yield* setup;
      const selfId = ThreadId.make("thread:self-fork");
      const selfRun = RunId.make("run:self-fork");
      yield* commit([
        forkThread(selfId, selfId, selfRun),
        run(selfId, selfRun),
        ...["self-1", "self-2"].map((id, i) => ({
          id: EventId.make(`ev:${id}`),
          type: "turn-item.updated" as const,
          threadId: selfId,
          occurredAt: at(1),
          payload: {
            ...item(id, i + 1, `needle ${id}`, "assistant_message", selfId),
            runId: selfRun,
          },
        })),
      ]);
      const full = yield* store.getThreadSnapshot(selfId);
      const win = yield* store.getThreadSnapshotWindow(selfId, { rowLimit: 20, userTurnLimit: 5 });
      const timeline = yield* store.getTimelinePage(selfId, { view: "activity", limit: 20 });
      const found = yield* store.searchThread({ threadId: selfId, query: "needle" });
      assert.deepEqual(
        full.projection.visibleTurnItems.map((row) => row.sourceItemId),
        ["self-1", "self-2"],
      );
      assert.deepEqual(
        win.projection.visibleTurnItems.map((row) => row.sourceItemId),
        ["self-1", "self-2"],
      );
      assert.deepEqual(
        timeline.items.map((row) => row.sourceItemId),
        ["self-1", "self-2"],
      );
      assert.equal(found.totalMatches, 2);

      // Verify layerMemory stops self-forks the same way.
      const memoryItems = yield* Effect.gen(function* () {
        const mem = yield* ProjectionStore.ProjectionStoreV2;
        yield* mem.apply(forkThread(selfId, selfId, selfRun));
        yield* mem.apply(run(selfId, selfRun));
        yield* mem.apply({
          id: EventId.make("ev:mem-self-1"),
          type: "turn-item.updated",
          threadId: selfId,
          occurredAt: at(1),
          payload: { ...item("self-1", 1, "needle", "assistant_message", selfId), runId: selfRun },
        });
        return (yield* mem.getThreadSnapshot(selfId)).projection.visibleTurnItems.map(
          (row) => row.sourceItemId,
        );
      }).pipe(Effect.provide(ProjectionStore.layerMemory));
      assert.deepEqual(memoryItems, ["self-1"]);
    }).pipe(Effect.provide(layerTest)),
  );
});
