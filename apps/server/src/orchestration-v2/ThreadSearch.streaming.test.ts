// @effect-diagnostics nodeBuiltinImport:off -- Reads the statements that reach SQLite.
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ThreadMovedTo,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Config from "../config.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";

const backgroundAllowed = false;
const policy = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  shouldRunOpportunisticWork: Effect.sync(() => backgroundAllowed),
  shouldRunUnattendedWork: Effect.succeed(false),
  streamChanges: Stream.never,
});
const configLayer = Layer.effect(
  Config.ServerConfig,
  Effect.gen(function* () {
    const config = yield* Config.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(config.stateDir, { recursive: true });
    yield* fs.writeFileString(
      `${config.stateDir}/search-index-config.json`,
      '{"model":"fake","url":"http://127.0.0.1:0/v1"}',
    );
    return config;
  }),
).pipe(
  Layer.provide(Config.layerTest(process.cwd(), { prefix: "thread-search-" })),
  Layer.provide(NodeServices.layer),
);

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer,
  ProjectStore.layer,
).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(policy),
  Layer.provideMerge(configLayer),
  Layer.provideMerge(NodeServices.layer),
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
  overrides: {
    readonly title?: string;
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly movedTo?: ThreadMovedTo;
  } = {},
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
    title: overrides.title ?? threadId,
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
    ...(overrides.movedTo ? { movedTo: overrides.movedTo } : {}),
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: { readonly minute?: number; readonly streaming?: boolean; readonly runId?: RunId } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "provider",
    id: MessageId.make(id),
    threadId,
    runId: options.runId ?? null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: options.streaming ?? false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

it.effect("a queued final message cannot hide its following streaming update from search", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("search");
    const id = ThreadId.make("chat");
    yield* createProject(project);
    const created = thread(id, project);
    const first = message(id, "msg", "assistant", "working", { streaming: true });
    yield* sink.write({ events: [created, first] });
    yield* search.handle(created);
    yield* search.handle(first);
    const armed = yield* Deferred.make<void>();
    const consumed = yield* Deferred.make<void>();
    const observe = {
      ...sink,
      stream: (input: Parameters<typeof sink.stream>[0]) =>
        sink.stream({ ...input, afterSequence: 0 }).pipe(
          Stream.rechunk(1),
          Stream.tap((s) =>
            s.event.id === "created:chat"
              ? Deferred.succeed(armed, undefined)
              : s.event.id === "message:fence"
                ? Deferred.succeed(consumed, undefined)
                : Effect.void,
          ),
        ),
    };
    yield* search.start().pipe(Effect.provideService(EventSink.EventSinkV2, observe));
    yield* Deferred.await(armed);
    yield* sink.write({
      events: [
        { ...message(id, "msg", "assistant", "stalehit"), id: EventId.make("final") },
        {
          ...message(id, "msg", "assistant", "new", { streaming: true }),
          id: EventId.make("resume"),
        },
        message(id, "fence", "assistant", "fence"),
      ],
    });
    yield* Deferred.await(consumed);
    const result = yield* search.search({ query: "stalehit", mode: "keyword" });
    assert.deepEqual(
      result.matches.map((m) => m.messageId),
      [],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      EventSink.layer.pipe(Layer.provide(EventStore.layer), Layer.provideMerge(layerTest)),
    ),
  ),
);

/** Counts look-ups of a chat's row for search until the test ends. */
const countChatLookups = Effect.acquireRelease(
  Effect.sync(() => {
    const probe = new NodeSqlite.DatabaseSync(":memory:");
    const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1"));
    probe.close();
    const original = prototype.all;
    const seen = { lookups: 0, restore: () => void (prototype.all = original) };
    prototype.all = function counting(this: NodeSqlite.StatementSync, ...args: Array<never>) {
      if (this.sourceSQL.includes("AS projectTitle")) seen.lookups += 1;
      return original.apply(this, args);
    };
    return seen;
  }),
  (seen) => Effect.sync(seen.restore),
);

it.effect("a subagent's messages look its chat up once, until the chat changes", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("subagents");
    const leadId = ThreadId.make("lead");
    const childId = ThreadId.make("child");
    const handled = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      yield* projections.apply(event);
      yield* search.handle(event);
    });
    const found = Effect.map(search.search({ query: "childneedle", mode: "keyword" }), (result) =>
      result.matches.map((match) => match.messageId),
    );
    yield* createProject(project);
    yield* handled(thread(leadId, project));
    const child = thread(childId, project);
    yield* projections.apply({
      ...child,
      payload: {
        ...child.payload,
        lineage: {
          parentThreadId: leadId,
          rootThreadId: leadId,
          relationshipToParent: "subagent",
        },
      },
    });
    const seen = yield* countChatLookups;
    for (let index = 0; index < 20; index += 1) {
      const id = `child-${index}`;
      yield* handled(message(childId, id, "assistant", "childneedle", { streaming: true }));
      yield* handled(message(childId, id, "assistant", "childneedle", { minute: 2 }));
    }
    assert.equal(seen.lookups, 1);
    assert.deepEqual(yield* found, []);
    // Split off from its lead, it is a chat of its own, and search has to hear of it.
    yield* handled({
      ...child,
      id: EventId.make("adopted"),
      type: "thread.metadata-updated",
      payload: child.payload,
    });
    yield* handled(message(childId, "own", "assistant", "childneedle", { minute: 3 }));
    assert.include(yield* found, MessageId.make("own"));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
