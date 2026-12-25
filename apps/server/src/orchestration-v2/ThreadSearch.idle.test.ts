import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as Config from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";

const at = DateTime.makeUnsafe(Date.UTC(2026, 8, 27));
const project = ProjectId.make("project:idle");
const thread = ThreadId.make("thread:idle");
const providerInstanceId = ProviderInstanceId.make("codex");

const threadCreated: OrchestrationV2DomainEvent = {
  id: EventId.make("created"),
  type: "thread.created",
  threadId: thread,
  providerInstanceId,
  occurredAt: at,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: thread,
    projectId: project,
    title: "Idle",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
};
const message: OrchestrationV2DomainEvent = {
  id: EventId.make("message"),
  type: "message.updated",
  threadId: thread,
  occurredAt: at,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: MessageId.make("message"),
    threadId: thread,
    runId: null,
    nodeId: null,
    role: "user",
    text: "needle",
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  },
};

it.effect("asks for nothing while nobody is there, and indexes a second after somebody is", () =>
  Effect.gen(function* () {
    let somebodyThere = false;
    let asked = 0;
    const changes = yield* PubSub.unbounded<{ readonly shouldRunOpportunisticWork: boolean }>();
    const policy = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunOpportunisticWork: Effect.sync(() => {
        asked += 1;
        return somebodyThere;
      }),
      shouldRunUnattendedWork: Effect.succeed(false),
      streamChanges: Stream.fromPubSub(changes) as never,
    });
    yield* Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const projects = yield* ProjectStore.ProjectStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projects.apply({
        sequence: 0,
        eventId: EventId.make("project"),
        aggregateKind: "project",
        aggregateId: project,
        occurredAt: DateTime.formatIso(at),
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: project,
          title: "Idle",
          workspaceRoot: "/work/idle",
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(at),
          updatedAt: DateTime.formatIso(at),
        },
      });
      yield* projections.apply(threadCreated);
      yield* projections.apply(message);
      yield* search.start().pipe(
        Effect.provideService(
          EventSink.EventSinkV2,
          EventSink.EventSinkV2.of({
            latestSequence: () => Effect.succeed(0),
            stream: () => Stream.empty,
          } as never),
        ),
      );
      yield* search.repair;
      asked = 0;
      // Second by second: a longer jump would let a loop that wakes each second run only once.
      for (let second = 0; second < 120; second += 1) yield* TestClock.adjust("1 second");
      // Its two loops each look twice a minute, not every second.
      assert.isAtMost(asked, 12);

      somebodyThere = true;
      yield* PubSub.publish(changes, { shouldRunOpportunisticWork: true });
      yield* TestClock.adjust("1 second");
      // Waits for the batch, which holds the same lock.
      yield* search.repair;
      const found = yield* search.search({ query: "needle", mode: "keyword" });
      assert.lengthOf(found.matches, 1);

      // "Rebuild" in Settings empties the index, and the chats are read again at once.
      yield* search.rebuild;
      yield* TestClock.adjust("1 second");
      yield* search.repair;
      assert.lengthOf((yield* search.search({ query: "needle", mode: "keyword" })).matches, 1);
    }).pipe(
      Effect.provide(
        ThreadSearch.layer.pipe(
          Layer.provideMerge(ProjectionStore.layer),
          Layer.provideMerge(ProjectStore.layer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provide(policy),
          Layer.provideMerge(
            Config.layerTest(process.cwd(), { prefix: "thread-search-idle-" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);
