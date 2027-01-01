import { assert, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ThreadMovedTo,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Config from "../config.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";

let backgroundAllowed = true;
let unattendedAllowed = false;
const policy = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
  shouldRunOpportunisticWork: Effect.sync(() => backgroundAllowed),
  shouldRunUnattendedWork: Effect.sync(() => unattendedAllowed),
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

const run = (
  owner: ThreadId,
  status: "running" | "rolled_back" | "cancelled",
  options: { readonly retainQueuedMessage?: true } = {},
) =>
  ({
    id: EventId.make(`run:${owner}:${status}`),
    type: status === "running" ? "run.created" : "run.updated",
    threadId: owner,
    runId: RunId.make(`run:${owner}`),
    nodeId: NodeId.make(`node:${owner}`),
    providerInstanceId,
    occurredAt: at(2),
    payload: {
      ...options,
      id: RunId.make(`run:${owner}`),
      threadId: owner,
      ordinal: 1,
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`${owner}:prompt`),
      rootNodeId: NodeId.make(`node:${owner}`),
      activeAttemptId: null,
      status,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: status === "running" ? null : at(2),
      checkpointId: null,
      contextHandoffId: null,
    },
  }) satisfies OrchestrationV2DomainEvent;

const shown = (owner: ThreadId, id: string, as: "turn_start" | "queued_turn" | "reply") =>
  ({
    id: EventId.make(`item:${id}`),
    type: "turn-item.updated",
    threadId: owner,
    occurredAt: at(2),
    payload: {
      id: TurnItemId.make(id),
      threadId: owner,
      runId: RunId.make(`run:${owner}`),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: at(1),
      completedAt: at(1),
      updatedAt: at(1),
      messageId: MessageId.make(id),
      text: "",
      ...(as === "reply"
        ? { type: "assistant_message", streaming: false }
        : {
            type: "user_message",
            inputIntent: as,
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          }),
    },
  }) satisfies OrchestrationV2DomainEvent;

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("leaves out rolled-back turns and cancelled queued prompts the chat hides", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:hidden-turns");
      const rewound = ThreadId.make("thread:rewound");
      const queued = ThreadId.make("thread:queued");
      const kept = ThreadId.make("thread:kept");
      const stopped = ThreadId.make("thread:stopped");
      const recovered = ThreadId.make("thread:recovered");
      const live = ThreadId.make("thread:live-rewound");
      const runIdOf = (owner: ThreadId) => RunId.make(`run:${owner}`);
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(rewound, project),
          run(rewound, "rolled_back"),
          message(rewound, "rewound-reply", "assistant", "the albatross drive is ready", {
            runId: runIdOf(rewound),
          }),
          thread(queued, project),
          run(queued, "cancelled"),
          message(queued, "queued-prompt", "user", "then mount the albatross drive", {
            runId: runIdOf(queued),
          }),
          message(queued, "requeued-prompt", "user", "then eject the albatross drive", {
            runId: runIdOf(queued),
          }),
          shown(queued, "requeued-prompt", "queued_turn"),
          // Storage maintenance keeps a cancelled queued prompt in the chat.
          thread(kept, project),
          run(kept, "cancelled", { retainQueuedMessage: true }),
          message(kept, "kept-prompt", "user", "later label the albatross drive", {
            runId: runIdOf(kept),
          }),
          shown(kept, "kept-prompt", "queued_turn"),
          // A stopped turn keeps its prompt and whatever the agent already said.
          thread(stopped, project),
          run(stopped, "cancelled"),
          message(stopped, "stopped-prompt", "user", "format the albatross drive", {
            runId: runIdOf(stopped),
          }),
          shown(stopped, "stopped-prompt", "turn_start"),
          thread(recovered, project),
          run(recovered, "cancelled"),
          message(recovered, "recovered-reply", "assistant", "the albatross drive is formatted", {
            runId: runIdOf(recovered),
          }),
          shown(recovered, "recovered-reply", "reply"),
          thread(live, project),
          run(live, "running"),
          message(live, "live-reply", "assistant", "the albatross drive is mirrored", {
            runId: runIdOf(live),
          }),
        ],
        projections.apply,
        { discard: true },
      );
      yield* search.backfillBatch;
      const found = () =>
        search
          .search({ query: "albatross", limit: 20, mode: "keyword" })
          .pipe(Effect.map((result) => result.matches.map((match) => match.messageId).sort()));
      assert.deepEqual(yield* found(), [
        MessageId.make("kept-prompt"),
        MessageId.make("live-reply"),
        MessageId.make("recovered-reply"),
        MessageId.make("stopped-prompt"),
      ]);

      // Rolling back a turn the index already holds removes it.
      const rolledBack = run(live, "rolled_back");
      yield* projections.apply(rolledBack);
      yield* search.handle(rolledBack);
      assert.deepEqual(yield* found(), [
        MessageId.make("kept-prompt"),
        MessageId.make("recovered-reply"),
        MessageId.make("stopped-prompt"),
      ]);
      // Settings says how many of the messages are in the index: all that a chat still shows.
      const { indexedMessages, totalMessages } = yield* search.status;
      assert.equal(totalMessages, indexedMessages);
    }),
  );

  it.effect("says who wrote the message of a hit, in chats of every project, archived too", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const [here, there] = ["said-here", "said-there"].map((id) => ProjectId.make(id));
      yield* createProject(here!);
      yield* createProject(there!);
      const chats = ["user", "agent", "system", "assistant"] as const;
      for (const by of chats) {
        const owner = ThreadId.make(`thread:said-by-${by}`);
        const said = message(owner, `said-${by}`, by === "assistant" ? by : "user", "blue lantern");
        if (said.type !== "message.updated") return;
        for (const event of [
          thread(
            owner,
            by === "user" ? here! : there!,
            by === "agent" ? { archivedAt: at(9) } : {},
          ),
          by === "assistant" ? said : { ...said, payload: { ...said.payload, createdBy: by } },
        ]) {
          yield* projections.apply(event);
          yield* search.handle(event);
        }
      }
      const said = (projectId?: ProjectId) =>
        search
          .said({ query: "lantern", limit: 10, projectId })
          .pipe(
            Effect.map(({ matches }) =>
              Object.fromEntries(matches.map(({ messageId, by }) => [messageId, by])),
            ),
          );
      assert.deepEqual(yield* said(), Object.fromEntries(chats.map((by) => [`said-${by}`, by])));
      assert.deepEqual(yield* said(here!), { "said-user": "user" });
    }),
  );

  it.effect("returns one finished user or assistant match per active thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const movedTo = {
        environmentId: EnvironmentId.make("tower"),
        threadId: ThreadId.make("thread:live"),
        movedAt: DateTime.formatIso(at(1)),
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(ThreadId.make("thread:archived"), project, { archivedAt: at(1), movedTo }),
        message(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      yield* search.backfillBatch;
      const result = yield* search.search({ query: "NEEDLE", limit: 20, mode: "keyword" });
      assert.deepEqual(
        new Set(result.matches.map((m) => m.threadId)),
        new Set([both, assistantOnly, ThreadId.make("thread:archived")]),
      );
      assert.isTrue(result.matches.find((m) => m.threadId === "thread:archived")?.archived);
      assert.deepEqual(
        result.matches.flatMap((match) => (match.movedTo ? [[match.threadId, match.movedTo]] : [])),
        [
          [
            ThreadId.make("thread:archived"),
            { environmentId: movedTo.environmentId, threadId: movedTo.threadId },
          ],
        ],
      );
      assert.isFalse(
        result.matches.some(
          (m) => m.snippet.includes("still typing") || m.snippet.includes("system prompt"),
        ),
      );
      assert.lengthOf(
        (yield* search.search({ query: "needle", limit: 1, mode: "keyword" })).matches,
        1,
      );
      // LIKE wildcards in the query match literally.
      assert.deepEqual((yield* search.search({ query: "ne%le", mode: "keyword" })).matches, []);
    }),
  );

  it.effect("excludes existing Models helpers on backfill and live updates", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:models-hidden");
      yield* createProject(project);
      const helper = ThreadId.make("models:saved");
      const events = [
        thread(helper, project),
        message(helper, "model-helper-message", "assistant", "helperneedle"),
      ];
      for (const event of events) yield* projections.apply(event);
      yield* search.backfillBatch;
      assert.deepEqual(
        (yield* search.search({ query: "helperneedle", mode: "keyword" })).matches,
        [],
      );
      assert.deepEqual((yield* search.search({ query: "models", mode: "keyword" })).matches, []);
      yield* search.handle(
        message(helper, "model-helper-message-2", "assistant", "helperneedle again"),
      );
      assert.deepEqual(
        (yield* search.search({ query: "helperneedle", mode: "keyword" })).matches,
        [],
      );
    }),
  );

  it.effect(
    "excludes dedicated workflow leads and nested agents on backfill and live updates without hiding normal chats",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2,
          search = yield* ThreadSearch.ThreadSearch;
        yield* search.rebuild;
        yield* search.backfillBatch;
        const beforeCount = (yield* search.status).totalMessages;
        const project = ProjectId.make("workflow-search");
        yield* createProject(project);
        const leadId = ThreadId.make("workflow-lead"),
          childId = ThreadId.make("workflow-child"),
          nestedId = ThreadId.make("workflow-nested"),
          chatId = ThreadId.make("normal-workflow-chat");
        const lead = thread(leadId, project);
        const descendant = (id: ThreadId, parentThreadId: ThreadId) => {
          const event = thread(id, project);
          return {
            ...event,
            payload: {
              ...event.payload,
              lineage: {
                parentThreadId,
                rootThreadId: leadId,
                relationshipToParent: "subagent" as const,
              },
            },
          };
        };
        // An existing index may still contain the lineage from before provenance was available.
        for (const event of [
          lead,
          descendant(childId, leadId),
          descendant(nestedId, childId),
          thread(chatId, project),
        ])
          yield* projections.apply(event);
        for (const id of [leadId, childId, nestedId, chatId])
          yield* projections.apply(message(id, `before-${id}`, "assistant", "workflowneedle"));
        yield* search.backfillBatch;
        // Before the lead is marked it is an ordinary chat; its subagents never show up.
        assert.deepEqual(
          (yield* search.search({ query: "workflowneedle", mode: "keyword" })).matches
            .map((m) => m.threadId)
            .toSorted(),
          [chatId, leadId].toSorted(),
        );
        const marked = {
          ...lead,
          id: EventId.make("workflow-provenance"),
          payload: { ...lead.payload, creationSource: "workflows" as const },
        };
        yield* projections.apply(marked);
        yield* search.handle(marked);
        assert.deepEqual(
          (yield* search.search({ query: "workflowneedle", mode: "keyword" })).matches.map(
            (m) => m.threadId,
          ),
          [chatId],
        );
        for (const id of [leadId, childId, nestedId]) {
          const update = message(id, `after-${id}`, "assistant", "workflowneedle");
          yield* projections.apply(update);
          yield* search.handle(update);
        }
        yield* search.rebuild;
        yield* search.backfillBatch;
        const frames = yield* search
          .searchStream({ query: "workflowneedle", mode: "keyword" })
          .pipe(Stream.runCollect);
        assert.deepEqual(
          frames[0]!.matches.map((m) => m.threadId),
          [chatId],
        );
        assert.equal((yield* search.status).totalMessages, beforeCount + 1);
      }),
  );

  it.effect("leaves subagent chats out of results and the index, keeping their lead", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2,
        search = yield* ThreadSearch.ThreadSearch;
      yield* search.rebuild;
      yield* search.backfillBatch;
      const beforeCount = (yield* search.status).totalMessages;
      const project = ProjectId.make("subagent-search");
      yield* createProject(project);
      const leadId = ThreadId.make("subagent-search-lead"),
        childId = ThreadId.make("subagent-search-child");
      const child = thread(childId, project);
      yield* projections.apply(thread(leadId, project));
      yield* projections.apply({
        ...child,
        payload: {
          ...child.payload,
          lineage: {
            parentThreadId: leadId,
            rootThreadId: leadId,
            relationshipToParent: "subagent" as const,
          },
        },
      });
      // The subagent's brief and report repeat the lead's words.
      for (const id of [leadId, childId])
        yield* projections.apply(message(id, `needle-${id}`, "assistant", "subagentneedle"));
      yield* search.backfillBatch;
      assert.deepEqual(
        (yield* search.search({ query: "subagentneedle", mode: "keyword" })).matches.map(
          (m) => m.threadId,
        ),
        [leadId],
      );
      // A rebuilt index counts only the lead's message.
      yield* search.rebuild;
      yield* search.backfillBatch;
      assert.equal((yield* search.status).totalMessages, beforeCount + 1);
    }),
  );

  it.effect("indexes settled updates, removes deleted chats, and rebuilds a deleted file", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const config = yield* Config.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const project = ProjectId.make("project:incremental");
      const id = ThreadId.make("thread:incremental");
      yield* createProject(project);
      const created = thread(id, project);
      yield* projections.apply(created);
      yield* search.handle(created);
      const streaming = message(id, "incremental", "assistant", "unsettledword", {
        streaming: true,
      });
      yield* projections.apply(streaming);
      yield* search.handle(streaming);
      assert.lengthOf(
        (yield* search.search({ query: "unsettledword", mode: "keyword" })).matches,
        0,
      );
      const settled = message(id, "incremental", "assistant", "settledword");
      yield* projections.apply(settled);
      yield* search.handle(settled);
      assert.equal(
        (yield* search.search({ query: "settledword", mode: "keyword" })).matches[0]?.messageId,
        "incremental",
      );
      yield* fs.remove(`${config.stateDir}/search-index-v1.sqlite`);
      yield* search.status; // Another caller can reopen the missing cache before backfill.
      yield* search.backfillBatch;
      assert.lengthOf((yield* search.search({ query: "settledword", mode: "keyword" })).matches, 1);
      const deleted = {
        ...created,
        type: "thread.deleted" as const,
        payload: { ...created.payload, deletedAt: at(2) },
      };
      yield* projections.apply(deleted);
      yield* search.handle(deleted);
      assert.lengthOf((yield* search.search({ query: "settledword", mode: "keyword" })).matches, 0);
      yield* search.rebuild;
      yield* search.backfillBatch;
      assert.isAbove((yield* search.status).indexedMessages, 0);
    }),
  );

  it.effect(
    "pauses backfill under BackgroundPolicy and silently falls back when embeddings are down",
    () =>
      Effect.gen(function* () {
        const search = yield* ThreadSearch.ThreadSearch;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const project = ProjectId.make("project:policy");
        const id = ThreadId.make("thread:policy");
        yield* createProject(project);
        yield* projections.apply(thread(id, project));
        yield* projections.apply(message(id, "policy", "user", "policyword"));
        backgroundAllowed = false;
        assert.isFalse(yield* search.backfillBatch);
        assert.isFalse(yield* search.embedBatch);
        assert.isTrue((yield* search.status).paused);
        assert.lengthOf(
          (yield* search.search({ query: "policyword", mode: "keyword" })).matches,
          0,
        );
        backgroundAllowed = true;
        yield* search.backfillBatch;
        const result = yield* search.search({ query: "policyword" });
        assert.lengthOf(result.matches, 1);
        assert.equal((yield* search.status).modelStatus, "unavailable");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            backgroundAllowed = true;
          }),
        ),
      ),
  );

  it.effect("emits keyword results before the completed hybrid answer", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const frames = yield* search.searchStream({ query: "needle" }).pipe(Stream.runCollect);
      assert.equal(frames.length, 2);
      assert.isFalse(frames[0]?.complete);
      assert.isTrue(frames[1]?.complete);
      assert.isAbove(frames[0]?.matches.length ?? 0, 0);
      const limited = yield* search
        .searchStream({ query: "needle", limit: 1 })
        .pipe(Stream.runCollect);
      assert.equal(limited.length, 2);
      assert.lengthOf(limited[0]!.matches, 1);
      assert.lengthOf(limited[1]!.matches, 1);
    }),
  );

  it.effect("streams full title and message matches before qualifying meaning-only chats", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:black-hole-search");
      yield* createProject(project);
      const chats = [
        {
          id: "mention",
          title: "Kitchen megathread",
          minute: 1008,
          text: "We can find the black-hole prompt later",
        },
        {
          id: "archived",
          title: "AI Garden Log megathread",
          minute: 1007,
          text: "Revisit that prompt",
          archivedAt: at(1009),
        },
        {
          id: "tracker",
          title: "AI Garden Log #2",
          minute: 1006,
          text: "The next item is Black Hole",
        },
        { id: "wanted", title: "Find Black Hole Prompt for Orbitlab", minute: 1005 },
        { id: "build", title: "Build a Black Hole Simulation", minute: 1004 },
      ];
      for (const { id, title, minute, text, archivedAt } of chats) {
        const owner = ThreadId.make(`black-hole-search:${id}`);
        const events = [
          thread(owner, project, { title, ...(archivedAt ? { archivedAt } : {}) }),
          message(owner, `${owner}:intro`, "user", "Let's get started", { minute: minute - 1 }),
          ...(text
            ? [
                message(owner, `${owner}:hit`, id === "mention" ? "assistant" : "user", text, {
                  minute,
                }),
              ]
            : []),
        ];
        for (const event of events) {
          yield* projections.apply(event);
          yield* search.handle(event);
        }
      }
      assert.isTrue(yield* search.embedBatch);
      const frames = yield* search
        .searchStream({ query: "find black hole prompt" })
        .pipe(Stream.runCollect);
      const titles = chats.map(({ title }) => title);
      assert.deepEqual(
        frames.map(({ matches }) => matches.map(({ title }) => title)),
        [[titles[3]], [titles[3], titles[0]], [titles[3], titles[0], titles[1], titles[2]]],
      );
      assert.equal(frames[2]?.matches[1]?.snippet, "We can find the black-hole prompt later");
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, async (_url, init) => {
        const { input } = JSON.parse(await new Response(init?.body).text()) as { input: string[] };
        return Response.json({
          data: input.map((text, index) => ({
            index,
            embedding:
              /task: search result|Revisit that prompt|The next item is Black Hole|Kitchen megathread \| text: Let's get started/.test(
                text,
              )
                ? [1, 0]
                : [0, 1],
          })),
        });
      }),
    ),
  );

  it.effect("emits matching chat names before completing message search", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("named-search");
      const named = ThreadId.make("named-search-title");
      const discussed = ThreadId.make("named-search-discussion");
      yield* createProject(project);
      for (const event of [
        thread(named, project),
        thread(discussed, project),
        message(discussed, "named-search-message", "user", "Discuss search title relevance"),
      ]) {
        yield* projections.apply(event);
        yield* search.handle(event);
      }
      const frames = yield* search
        .searchStream({ query: "search title", mode: "keyword" })
        .pipe(Stream.runCollect);
      assert.isFalse(frames[0]?.complete);
      assert.deepEqual(
        frames[0]?.matches.map((match) => match.threadId),
        [named],
      );
      assert.isTrue(frames[1]?.complete);
      assert.deepEqual(
        frames[1]?.matches.map((match) => match.threadId),
        [named, discussed],
      );
      const modelResults = yield* search.search({ query: "gpt 5", mode: "keyword" });
      assert.equal(
        modelResults.matches.find((match) => match.threadId === named)?.matchedModel,
        "gpt-5",
      );
      const harnessResults = yield* search.search({ query: "codex", mode: "keyword" });
      assert.equal(
        harnessResults.matches.find((match) => match.threadId === named)?.matchedHarness,
        "Codex",
      );
    }),
  );

  it.effect("a linked pull request beats a longer number and a newer mention in every search", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("sample");
      yield* createProject(project);
      const linked = ThreadId.make("linked");
      const mention = ThreadId.make("mention");
      const url = "https://code.example/garden/canvas/pull/83";
      for (const [id, number] of [
        [linked, 83],
        [mention, 830],
      ] as const) {
        const created = thread(id, project, id === linked ? { archivedAt: at(10) } : {});
        const event = {
          ...created,
          payload: {
            ...created.payload,
            pullRequests: [
              {
                repository: "garden/canvas",
                host: "code.example",
                number,
                url: url.replace("83", String(number)),
                source: "manual",
                linkedAt: DateTime.formatIso(at(1)),
                snapshot: null,
                stack: null,
              },
            ],
          },
        } satisfies OrchestrationV2DomainEvent;
        yield* projections.apply(event);
        yield* search.handle(event);
      }
      const reference = message(mention, "reference", "user", "See PR #83", { minute: 30 });
      yield* projections.apply(reference);
      yield* search.handle(reference);
      for (const query of ["#83", "PR #83", "PR 83", "pull request 83", "Garden/Canvas#83", url]) {
        const frames = yield* search
          .searchStream({ query, limit: 1, mode: "keyword" })
          .pipe(Stream.runCollect);
        assert.lengthOf(frames, 2, query);
        for (const page of [...frames, yield* search.said({ query, limit: 1 })]) {
          assert.deepInclude(
            page.matches[0],
            { threadId: linked, matchedPullRequest: "#83", archived: true },
            query,
          );
        }
      }
      const another = yield* search.search({ query: "other/canvas#83", mode: "keyword" });
      assert.isFalse(another.matches.some((match) => match.matchedPullRequest));
      const restricted = yield* search.said({ query: "#83", limit: 1, threadIds: [mention] });
      assert.equal(restricted.matches[0]?.messageId, "reference");
    }),
  );

  it.effect("refreshes named search results on model and provider changes", () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("live-search-metadata");
      const threadId = ThreadId.make("live-metadata-thread");
      yield* createProject(project);
      const initial = thread(threadId, project);
      yield* projections.apply(initial);
      yield* search.handle(initial);

      const model = {
        ...initial,
        id: EventId.make("search-model-change"),
        type: "thread.model-selection-updated",
        payload: {
          ...initial.payload,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-9-live" },
        },
      } satisfies OrchestrationV2DomainEvent;
      const claude = ProviderInstanceId.make("claudeAgent");
      const provider = {
        ...model,
        id: EventId.make("search-provider-change"),
        type: "thread.provider-switched",
        payload: {
          ...model.payload,
          providerInstanceId: claude,
          modelSelection: { instanceId: claude, model: "claude-opus" },
        },
      } satisfies OrchestrationV2DomainEvent;
      for (const event of [model, provider]) {
        yield* projections.apply(event);
        if (ThreadSearch.tracksSearchEvent(event.type)) yield* search.handle(event);
        const result = yield* search.search({
          query: event.payload.modelSelection.model,
          mode: "keyword",
        });
        assert.equal(result.matches[0]?.matchedModel, event.payload.modelSelection.model);
      }
      const old = yield* search.search({ query: "gpt-9-live", mode: "keyword" });
      assert.lengthOf(old.matches, 0);
    }),
  );

  it.effect("leaves out a match that can't be read, and is done", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-corrupt");
      const threadId = ThreadId.make("thread:corrupt");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "corrupt", "user", "20260927")],
        projections.apply,
        { discard: true },
      );
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.text', 20260927)
        WHERE message_id = 'corrupt'
      `;

      assert.isFalse(yield* search.backfillBatch);
      assert.lengthOf((yield* search.search({ query: "20260927", mode: "keyword" })).matches, 0);
    }),
  );
});

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-search-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer,
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(policy),
      Layer.provideMerge(configLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "reader", "user", "needle on the reader")],
        projections.apply,
        { discard: true },
      );

      // While the initial history read is in progress the pool must see its reader
      // as occupied, so startup recovery can use another one.
      const { transactions } = yield* readRestartPage(search);
      assert.include(transactions, "reader");
      // A write transaction holds the writer connection. A search on the writer would queue
      // behind it and never finish; one on the reader worker does not wait.
      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* search.search({ query: "needle", mode: "keyword" });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.matches.map((match) => match.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const repairLayer = layerTest.pipe(
  Layer.provideMerge(EventStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  Layer.provideMerge(policy),
);
const commitSearchEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* events.append({ events: [event] });
      yield* projections.apply(event);
    }),
  );
});

it.effect("reports the projection count even before background indexing starts", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("count-project");
    const id = ThreadId.make("count-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "counted", "user", "ready"));
    assert.equal((yield* search.status).totalMessages, 1);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("counts only on status reads and shares the result until repair sees an event", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("lazy-count-project");
    const id = ThreadId.make("lazy-count-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counts = () =>
      spans.filter((span) => {
        const query = span.attributes.get("db.query.text");
        return (
          typeof query === "string" &&
          query.includes("count(*) AS count FROM orchestration_v2_projection_messages")
        );
      }).length;
    yield* Effect.gen(function* () {
      yield* search.backfillBatch;
      yield* commitSearchEvent(message(id, "one", "user", "ready"));
      yield* search.repair;
      assert.equal(counts(), 0);
      assert.equal((yield* search.status).totalMessages, 1);
      assert.equal((yield* search.status).totalMessages, 1);
      assert.equal(counts(), 1);
      yield* commitSearchEvent(message(id, "two", "assistant", "done"));
      yield* search.repair;
      assert.equal(counts(), 1);
      assert.equal((yield* search.status).totalMessages, 2);
      assert.equal(counts(), 2);
    }).pipe(Effect.withTracer(tracer));
  }).pipe(Effect.provide(repairLayer)),
);

it.effect(
  "refreshes totalMessages on status reads after live message indexing and thread deletion",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("live-count-project");
      const id = ThreadId.make("live-count-thread");
      const created = thread(id, project);
      yield* createProject(project);
      yield* commitSearchEvent(created);
      yield* commitSearchEvent(message(id, "one", "user", "first"));
      yield* search.backfillBatch;

      const initial = yield* search.status;
      assert.equal(initial.indexedMessages, 1);
      assert.equal(initial.totalMessages, 1);

      const second = message(id, "two", "assistant", "second");
      yield* commitSearchEvent(second);
      yield* search.handle(second);

      const afterAdd = yield* search.status;
      assert.equal(afterAdd.indexedMessages, 2);
      assert.equal(afterAdd.totalMessages, 2);

      const deleted: OrchestrationV2DomainEvent = {
        ...created,
        id: EventId.make("delete-live-count-thread"),
        type: "thread.deleted",
        occurredAt: DateTime.makeUnsafe("2026-04-01T00:05:00.000Z"),
        payload: {
          ...created.payload,
          deletedAt: DateTime.makeUnsafe("2026-04-01T00:05:00.000Z"),
        },
      };
      yield* commitSearchEvent(deleted);
      yield* search.handle(deleted);

      const afterDelete = yield* search.status;
      assert.equal(afterDelete.indexedMessages, 0);
      assert.equal(afterDelete.totalMessages, 0);
    }).pipe(Effect.provide(repairLayer)),
);

it.effect("repairs missed edits and streaming removals without decoding unchanged bodies", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("repair-project"),
      id = ThreadId.make("repair-thread");
    yield* createProject(project);
    for (const event of [
      thread(id, project),
      message(id, "unchanged", "user", "stableword"),
      message(id, "edited", "assistant", "oldword"),
      message(id, "streamed", "assistant", "removedword"),
    ])
      yield* commitSearchEvent(event);
    yield* search.backfillBatch;
    // Any accidental full repair would decode this body and fail.
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 42) WHERE message_id = 'unchanged'`;
    yield* commitSearchEvent({
      ...message(id, "edited", "assistant", "newword"),
      id: EventId.make("missed-edit"),
    });
    yield* commitSearchEvent({
      ...message(id, "streamed", "assistant", "removedword", { streaming: true }),
      id: EventId.make("missed-stream"),
    });
    yield* search.repair;
    assert.lengthOf((yield* search.search({ query: "oldword", mode: "keyword" })).matches, 0);
    assert.lengthOf((yield* search.search({ query: "removedword", mode: "keyword" })).matches, 0);
    assert.equal(
      (yield* search.search({ query: "newword", mode: "keyword" })).matches[0]?.messageId,
      "edited",
    );
    assert.equal(
      (yield* search.search({ query: "stableword", mode: "keyword" })).matches[0]?.messageId,
      "unchanged",
    );
    yield* search.repair;
    yield* search.backfillBatch;
    assert.equal((yield* search.status).totalMessages, 2);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("repairs persisted caches on startup and restores newly visible thread history", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("repair-startup"),
      id = ThreadId.make("repair-startup-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "startup-body", "user", "beforeword"));
    yield* search.backfillBatch;
    yield* commitSearchEvent({
      ...message(id, "startup-body", "user", "afterword"),
      id: EventId.make("offline-edit"),
    });
    const restarted = yield* ThreadSearch.make;
    yield* restarted.backfillBatch;
    assert.lengthOf((yield* restarted.search({ query: "beforeword", mode: "keyword" })).matches, 0);
    assert.lengthOf((yield* restarted.search({ query: "afterword", mode: "keyword" })).matches, 1);
    const deleted = {
      ...thread(id, project),
      id: EventId.make("deleted-repair"),
      type: "thread.deleted" as const,
      payload: { ...thread(id, project).payload, deletedAt: at(2) },
    };
    yield* commitSearchEvent(deleted);
    yield* restarted.repair;
    assert.lengthOf((yield* restarted.search({ query: "afterword", mode: "keyword" })).matches, 0);
    yield* commitSearchEvent({ ...thread(id, project), id: EventId.make("restored-repair") });
    yield* restarted.repair;
    assert.lengthOf((yield* restarted.search({ query: "afterword", mode: "keyword" })).matches, 1);
  }).pipe(Effect.provide(repairLayer)),
);

const breakBody = Effect.fnUntraced(function* (messageId: string) {
  const sql = yield* SqlClient.SqlClient;
  // Reading this message again would fail.
  yield* sql`UPDATE orchestration_v2_projection_messages
    SET payload_json = json_set(payload_json, '$.text', 42) WHERE message_id = ${messageId}`;
});
const found = (search: ThreadSearch.ThreadSearch["Service"], query: string) =>
  search
    .search({ query, mode: "keyword" })
    .pipe(Effect.map(({ matches }) => matches.map(({ messageId }) => messageId)));

const readRestartPage = (search: ThreadSearch.ThreadSearch["Service"]) =>
  Effect.gen(function* () {
    const spans: Tracer.NativeSpan[] = [];
    const more = yield* search.backfillBatch.pipe(
      Effect.withTracer(
        Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        }),
      ),
    );
    const reads = spans.flatMap((span) => {
      const text = span.attributes.get("db.query.text");
      return typeof text === "string" &&
        text.includes("FROM orchestration_v2_projection_messages m")
        ? [text]
        : [];
    });
    const transactions = spans
      .filter((span) => span.name === "sql.transaction")
      .map((span) => span.attributes.get("db.connection"));
    return { more, reads, transactions };
  });

it.effect(
  "checks title-only chats together on restart and restores messages across a page boundary",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("search-restart");
      yield* createProject(project);
      const restored = [
        ThreadId.make("a-restore"),
        ThreadId.make("b-restore"),
        ...Array.from({ length: 16 }, (_, n) => ThreadId.make(`short-${n}`)),
      ];
      for (const id of restored) {
        yield* commitSearchEvent(thread(id, project));
        for (let i = 0; i < (id === restored[0] ? 105 : 5); i++) {
          yield* commitSearchEvent(message(id, `${id}-${i}`, "user", `draft word${i}`));
        }
      }
      for (let i = 0; i < 110; i++) {
        yield* commitSearchEvent(thread(ThreadId.make(`empty-${i}`), project));
      }
      assert.isTrue(yield* search.backfillBatch);
      assert.isFalse(yield* search.backfillBatch);
      for (const id of restored) {
        yield* commitSearchEvent({
          ...thread(id, project),
          id: EventId.make(`removed-${id}`),
          type: "thread.deleted",
          payload: { ...thread(id, project).payload, deletedAt: at(2) },
        });
      }
      yield* search.repair;
      assert.isEmpty(yield* found(search, "word54"));
      for (const id of restored)
        yield* commitSearchEvent({ ...thread(id, project), id: EventId.make(`back-${id}`) });

      const restarted = yield* ThreadSearch.make;
      const { reads } = yield* readRestartPage(restarted);
      for (const n of [1, 4]) {
        assert.sameMembers(
          [...(yield* found(restarted, `word${n}`))],
          restored.map((id) => MessageId.make(`${id}-${n}`)),
        );
      }
      assert.deepEqual(yield* found(restarted, "word104"), [MessageId.make("a-restore-104")]);
      assert.isBelow(reads.length, 10);
    }).pipe(Effect.provide(repairLayer)),
);

it.effect("goes on where it stopped after a restart, also in the middle of filling", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("resume-project"),
      id = ThreadId.make("resume-thread"),
      other = ThreadId.make("resume-rewound");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(thread(other, project));
    yield* commitSearchEvent(run(other, "running"));
    yield* commitSearchEvent(
      message(other, `${other}:prompt`, "user", "rewoundword", {
        runId: RunId.make(`run:${other}`),
      }),
    );
    for (let i = 0; i < 118; i++)
      yield* commitSearchEvent(
        message(id, `resume-${i}`, "user", `resumeword${String(i).padStart(3, "0")}`),
      );
    const later = ThreadId.make("later");
    yield* commitSearchEvent(thread(later, project));
    yield* commitSearchEvent(message(later, "later-1", "user", "stillpending"));
    assert.isTrue(yield* search.backfillBatch);
    yield* breakBody("resume-3");

    const middle = yield* ThreadSearch.make;
    // A title whose first message is ahead of the cursor belongs to the next page.
    // Don't read and index it once for repair and again for the normal page.
    const { more, reads } = yield* readRestartPage(middle);
    assert.isFalse(more);
    assert.deepEqual(yield* found(middle, "stillpending"), [MessageId.make("later-1")]);
    assert.lengthOf(
      reads.filter((text) => text.includes('m.rowid AS "rowId"')),
      1,
    );
    assert.deepEqual(yield* found(middle, "resumeword003"), [MessageId.make("resume-3")]);
    assert.deepEqual(yield* found(middle, "resumeword117"), [MessageId.make("resume-117")]);
    yield* breakBody("resume-110");

    // Nothing listens while no server runs: the event log says what changed.
    yield* commitSearchEvent({
      ...message(id, "resume-5", "user", "editedoffline"),
      id: EventId.make("resume-edit"),
    });
    yield* commitSearchEvent(message(id, "resume-new", "assistant", "writtenoffline"));
    yield* commitSearchEvent(run(other, "rolled_back"));
    const finished = yield* ThreadSearch.make;
    assert.isFalse(yield* finished.backfillBatch);
    assert.deepEqual(yield* found(finished, "resumeword110"), [MessageId.make("resume-110")]);
    assert.deepEqual(yield* found(finished, "resumeword005"), []);
    assert.deepEqual(yield* found(finished, "editedoffline"), [MessageId.make("resume-5")]);
    assert.deepEqual(yield* found(finished, "writtenoffline"), [MessageId.make("resume-new")]);
    assert.deepEqual(yield* found(finished, "rewoundword"), []);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("reads everything again when the events since it stopped are deleted", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* Config.ServerConfig;
    const project = ProjectId.make("expired-project"),
      id = ThreadId.make("expired-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "expired-a", "user", "beforeweekend"));
    yield* commitSearchEvent(message(id, "expired-b", "user", "stays"));
    yield* search.backfillBatch;
    yield* commitSearchEvent({
      ...message(id, "expired-a", "user", "afterweekend"),
      id: EventId.make("expired-edit"),
    });
    const [{ latest }] = (yield* sql<{ latest: number }>`
      SELECT MAX(sequence) AS latest FROM orchestration_events`) as [{ latest: number }];
    yield* sql`DELETE FROM orchestration_events WHERE sequence = ${latest}`;
    yield* commitSearchEvent(message(id, "expired-c", "user", "newest"));
    yield* fs.writeFileString(
      `${config.stateDir}/event-log-compaction.json`,
      JSON.stringify({ through: latest, retainedFrom: latest + 1 }),
    );
    const restarted = yield* ThreadSearch.make;
    yield* restarted.backfillBatch;
    assert.deepEqual(yield* found(restarted, "beforeweekend"), []);
    assert.deepEqual(yield* found(restarted, "afterweekend"), [MessageId.make("expired-a")]);
    assert.deepEqual(yield* found(restarted, "newest"), [MessageId.make("expired-c")]);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("the server runs without an index it cannot open, and searches once it can", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* Config.ServerConfig;
    const filename = `${config.stateDir}/search-index-v1.sqlite`;
    const project = ProjectId.make("blocked-project"),
      id = ThreadId.make("blocked-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "blocked", "user", "needle"));
    yield* fs.remove(filename);
    yield* fs.makeDirectory(filename);
    const search = yield* ThreadSearch.make;
    assert.isTrue(Exit.isFailure(yield* Effect.exit(search.backfillBatch)));
    yield* fs.remove(filename, { recursive: true });
    yield* search.backfillBatch;
    assert.deepEqual(yield* found(search, "needle"), [MessageId.make("blocked")]);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("reads everything again only once when repairs stopped before events were deleted", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const config = yield* Config.ServerConfig;
    const project = ProjectId.make("stuck-project"),
      id = ThreadId.make("stuck-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "stuck", "user", "needle"));
    yield* search.backfillBatch;
    yield* commitSearchEvent(message(id, "stuck-late", "user", "later"));
    const [{ latest }] = (yield* sql<{ latest: number }>`
      SELECT MAX(sequence) AS latest FROM orchestration_events`) as [{ latest: number }];
    yield* fs.writeFileString(
      `${config.stateDir}/event-log-compaction.json`,
      JSON.stringify({ through: latest, retainedFrom: latest + 1 }),
    );
    yield* search.repair;
    yield* search.backfillBatch;
    yield* breakBody("stuck");
    yield* search.repair;
    // Would fail on that body if it read the messages from the first one again.
    yield* search.backfillBatch;
    assert.deepEqual(yield* found(search, "later"), [MessageId.make("stuck-late")]);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect(
  "finds the other chats, and that chat by its words, when one chat's row is unreadable",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("odd-project"),
        odd = ThreadId.make("odd-thread"),
        fine = ThreadId.make("fine-thread");
      yield* createProject(project);
      for (const id of [odd, fine]) {
        yield* commitSearchEvent(thread(id, project));
        yield* commitSearchEvent(message(id, `${id}:message`, "user", "needle"));
      }
      // As a newer build may have saved it, before this one was put back.
      yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('[{"source":"later"}]'))
      WHERE thread_id = ${odd}`;
      yield* search.backfillBatch;
      assert.sameMembers(yield* found(search, "needle"), [
        MessageId.make(`${odd}:message`),
        MessageId.make(`${fine}:message`),
      ]);
    }).pipe(Effect.provide(repairLayer)),
);

/** A model in this process: `answer` decides per request, and may never answer. */
const fakeModel = (answer: (input: ReadonlyArray<string>) => Promise<"ok" | "refuse"> | "ok") => {
  const requests: Array<{ readonly input: ReadonlyArray<string>; stopped: boolean }> = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { input } = JSON.parse(await new Response(init?.body).text()) as { input: string[] };
    const request = { input, stopped: false };
    requests.push(request);
    const stopped = new Promise<never>((_, reject) =>
      init?.signal?.addEventListener("abort", () => {
        request.stopped = true;
        reject(new Error("stopped"));
      }),
    );
    if ((await Promise.race([answer(input), stopped])) === "refuse")
      return new Response("too long", { status: 400 });
    return Response.json({
      data: input.map((text, index) => ({
        index,
        embedding: /harbour|boats/.test(text) ? [1, 0] : [0, 1],
      })),
    });
  };
  return { requests, fetch };
};
const seedPieces = Effect.fnUntraced(function* (count: number) {
  const project = ProjectId.make("pieces"),
    id = ThreadId.make("pieces");
  yield* createProject(project);
  yield* commitSearchEvent(thread(id, project));
  for (let i = 0; i < count; i++)
    yield* commitSearchEvent(message(id, `piece-${i}`, "user", `boats number ${i}`));
});

it.effect("fills both indexes without a window when the computer has time", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    yield* seedPieces(3);
    backgroundAllowed = false;
    assert.isFalse(yield* search.backfillBatch);
    unattendedAllowed = true;
    yield* search.backfillBatch;
    assert.isTrue(yield* search.embedBatch);
    const status = yield* search.status;
    assert.deepEqual(
      [status.indexedMessages, status.embeddedChunks, status.totalChunks],
      [3, 3, 3],
    );
    unattendedAllowed = false;
    // Nothing is left to do, so nothing waits.
    assert.isFalse((yield* search.status).paused);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        backgroundAllowed = true;
        unattendedAllowed = false;
      }),
    ),
    Effect.provide(repairLayer),
    Effect.provideService(FetchHttpClient.Fetch, fakeModel(() => "ok").fetch),
  ),
);

it.live("keeps filling by itself once started, one batch after the other", () =>
  Effect.gen(function* () {
    const everything = yield* Deferred.make<void>();
    let pieces = 0;
    const model = fakeModel((input) => {
      pieces += input.length;
      if (pieces === 20) Deferred.doneUnsafe(everything, Effect.void);
      return "ok";
    });
    yield* Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      yield* seedPieces(20);
      yield* search.start();
      yield* Deferred.await(everything);
      assert.deepEqual(
        model.requests.map(({ input }) => input.length),
        [16, 4],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(EventSink.layer.pipe(Layer.provideMerge(repairLayer))),
      Effect.provideService(FetchHttpClient.Fetch, model.fetch),
    );
  }),
);

it.effect("a search stops the batch the model is reading instead of waiting behind it", () => {
  const model = fakeModel((input) =>
    input.length > 1 ? new Promise<"ok">(() => undefined) : "ok",
  );
  return Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    yield* seedPieces(3);
    yield* search.backfillBatch;
    const batch = yield* search.embedBatch.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => vi.waitFor(() => assert.lengthOf(model.requests, 1)));
    yield* search.search({ query: "harbour", mode: "hybrid" });
    assert.isTrue(yield* Fiber.join(batch));
    assert.deepEqual(
      model.requests.map(({ stopped }) => stopped),
      [true, false],
    );
    assert.equal((yield* search.status).embeddedChunks, 0);
  }).pipe(Effect.provide(repairLayer), Effect.provideService(FetchHttpClient.Fetch, model.fetch));
});

it.effect("puts the chat closest in meaning first, above chats with only some of the words", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("closest");
    yield* createProject(project);
    const chats = [
      ["closest", 1, "Four days along the river"],
      ["close", 2, "Maps for the weekend"],
      ["both", 3, "A holiday that includes a trip"],
      ["words", 4, "No trip this holiday"],
      ["megathread", 5, "Holiday next week"],
    ] as const;
    for (const [name, minute, text] of chats) {
      const id = ThreadId.make(name);
      yield* commitSearchEvent(thread(id, project));
      yield* commitSearchEvent(message(id, name, "user", text, { minute }));
    }
    const large = ThreadId.make("megathread");
    for (let i = 0; i < 100; i++)
      yield* commitSearchEvent(
        message(large, `large-${i}`, "user", ["Bicycle", "Trip", "Other"][i] ?? `Other ${i}`),
      );
    while (yield* search.backfillBatch);
    while (yield* search.embedBatch);
    const { matches } = yield* search.search({ query: "holiday bicycle trip", mode: "hybrid" });
    assert.deepEqual(
      matches.map(({ threadId }) => String(threadId)),
      ["closest", "both", "close", "megathread", "words"],
    );
  }).pipe(
    Effect.provide(repairLayer),
    Effect.provideService(FetchHttpClient.Fetch, async (_url, init) => {
      const { input } = JSON.parse(await new Response(init?.body).text()) as { input: string[] };
      const closeness = (text: string) =>
        /task: search result|along the river/.test(text)
          ? 1
          : /includes a trip/.test(text)
            ? 0.9
            : /Maps/.test(text)
              ? 0.8
              : 0;
      return Response.json({
        data: input.map((text, index) => ({
          index,
          embedding: [closeness(text), Math.sqrt(1 - closeness(text) ** 2)],
        })),
      });
    }),
  ),
);

it.effect(
  "a model that is still loading keeps the question of a search that was typed past",
  () => {
    let loaded = () => {};
    const loading = new Promise<"ok">((resolve) => (loaded = () => resolve("ok")));
    const model = fakeModel(([text]) => (text!.startsWith("task:") ? loading : "ok"));
    return Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      yield* seedPieces(1);
      yield* search.backfillBatch;
      yield* search.embedBatch;
      const ask = (query: string) =>
        search.search({ query, mode: "hybrid" }).pipe(Effect.forkChild({ startImmediately: true }));
      const first = yield* ask("harb");
      yield* Effect.promise(() => vi.waitFor(() => assert.lengthOf(model.requests, 2)));
      yield* Fiber.interrupt(first);
      const passed = yield* ask("harbo");
      yield* Fiber.interrupt(passed);
      const last = yield* ask("harbour");
      loaded();
      const { matches } = yield* Fiber.join(last);
      assert.deepEqual(
        matches.map(({ threadId }) => threadId),
        [ThreadId.make("pieces")],
      );
      // The one that was loading went on; the one nobody waited for was never sent.
      assert.deepEqual(
        model.requests
          .slice(1)
          .map(({ input, stopped }) => [input[0]?.split("query: ")[1], stopped]),
        [
          ["harb", false],
          ["harbour", false],
        ],
      );
    }).pipe(Effect.provide(repairLayer), Effect.provideService(FetchHttpClient.Fetch, model.fetch));
  },
);

it.effect(
  "a slow computer gets fewer pieces at once, and one refused piece holds up no other",
  () => {
    let slow = true;
    const model = fakeModel((input) => {
      if (slow) return new Promise<"ok">(() => undefined);
      return input.some((text) => text.includes("number 4"))
        ? Promise.resolve("refuse" as const)
        : "ok";
    });
    return Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      yield* seedPieces(12);
      yield* search.backfillBatch;
      const batch = yield* search.embedBatch.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => vi.waitFor(() => assert.lengthOf(model.requests, 1)));
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* Fiber.join(batch));
      slow = false;
      while (yield* search.embedBatch);
      assert.equal(model.requests[1]?.input.length, 3);
      const status = yield* search.status;
      assert.deepEqual([status.embeddedChunks, status.totalChunks], [12, 12]);
      assert.equal(status.modelStatus, "ready");
    }).pipe(Effect.provide(repairLayer), Effect.provideService(FetchHttpClient.Fetch, model.fetch));
  },
);

it.effect("says what an archived chat became from the first search after a restart", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("restart-moved");
    const original = ThreadId.make("restart-original");
    // Open again here, so it is a chat of its own.
    const reopened = ThreadId.make("restart-reopened");
    const movedTo = {
      environmentId: EnvironmentId.make("tower"),
      threadId: ThreadId.make("restart-live"),
      movedAt: DateTime.formatIso(at(1)),
    };
    yield* createProject(project);
    yield* commitSearchEvent(thread(original, project, { archivedAt: at(1), movedTo }));
    yield* commitSearchEvent(message(original, "restart-a", "user", "restartword"));
    yield* commitSearchEvent(thread(reopened, project, { movedTo }));
    yield* commitSearchEvent(message(reopened, "restart-b", "user", "restartword"));
    yield* search.backfillBatch;
    const moves = (from: typeof search) =>
      from
        .search({ query: "restartword", mode: "keyword" })
        .pipe(
          Effect.map(
            ({ matches }) =>
              new Map(matches.map((match) => [match.threadId, match.movedTo?.threadId])),
          ),
        );
    const expected = new Map([
      [original, movedTo.threadId],
      [reopened, undefined],
    ]);
    assert.deepEqual(yield* moves(search), expected);
    assert.deepEqual(yield* moves(yield* ThreadSearch.make), expected);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("one message that can't be read keeps no other out of the index", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("unread-project"),
      id = ThreadId.make("unread-thread");
    const say = (name: string, text: string, event = name) =>
      commitSearchEvent({ ...message(id, name, "user", text), id: EventId.make(event) });
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    for (const name of ["first", "second", "third"]) yield* say(name, `${name}word`);
    yield* breakBody("first");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{"text":"sec' WHERE message_id = 'second'`;
    assert.isFalse(yield* search.backfillBatch);
    assert.deepEqual(yield* found(search, "thirdword"), [MessageId.make("third")]);

    // The same for what changed since.
    yield* say("third", "editedword", "third-edited");
    yield* say("fourth", "fourthword");
    yield* breakBody("third");
    assert.equal((yield* search.repair.pipe(Effect.flip)).operation, "decode");
    assert.deepEqual(yield* found(search, "fourthword"), [MessageId.make("fourth")]);
    assert.deepEqual(yield* found(search, "thirdword"), []);
    yield* say("fifth", "fifthword");
    assert.equal((yield* search.repair.pipe(Effect.flip)).operation, "decode");
    assert.deepEqual(yield* found(search, "fifthword"), [MessageId.make("fifth")]);

    // One that stays broken is let go after a few minutes, and comes back once it is written again.
    let refused = 0;
    while (refused < 20 && Exit.isFailure(yield* Effect.exit(search.repair))) refused++;
    assert.isAbove(refused, 1);
    assert.isBelow(refused, 20);
    yield* say("third", "mendedword", "third-mended");
    yield* search.repair;
    assert.deepEqual(yield* found(search, "mendedword"), [MessageId.make("third")]);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect("keeps the repair watermark when a changed body fails decoding", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("repair-retry"),
      id = ThreadId.make("repair-retry-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    yield* commitSearchEvent(message(id, "retry-body", "user", "beforeword"));
    yield* search.backfillBatch;
    yield* commitSearchEvent({
      ...message(id, "retry-body", "user", "afterword"),
      id: EventId.make("retry-edit"),
    });
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 42) WHERE message_id = 'retry-body'`;
    assert.equal((yield* search.repair.pipe(Effect.flip)).operation, "decode");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = json_set(payload_json, '$.text', 'afterword') WHERE message_id = 'retry-body'`;
    yield* search.repair;
    assert.lengthOf((yield* search.search({ query: "afterword", mode: "keyword" })).matches, 1);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect(
  "re-syncs live events after rebuild, excludes bot home chats, and refreshes unsettle activity",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("rebuild-live-project");
      const main = ThreadId.make("rebuild-main-thread");
      const bot = ThreadId.make("thread:bot:helper-home");
      yield* createProject(project);
      yield* commitSearchEvent(thread(main, project));
      yield* commitSearchEvent(thread(bot, project));
      yield* commitSearchEvent(message(main, "before-rebuild", "user", "prebuildtoken"));
      yield* commitSearchEvent(message(bot, "bot-msg", "user", "prebuildtoken secretbot"));
      yield* search.backfillBatch;

      // Bot home chats never appear in search results or totalMessages.
      const initial = yield* search.search({ query: "prebuildtoken", mode: "keyword" });
      assert.deepEqual(
        initial.matches.map((m) => m.threadId),
        [main],
      );
      assert.lengthOf((yield* search.search({ query: "secretbot", mode: "keyword" })).matches, 0);
      assert.equal((yield* search.status).totalMessages, 1);

      // After rebuild, a live message.updated event must re-sync threads instead of dropping the write.
      yield* search.rebuild;
      const postRebuildMsg = message(main, "after-rebuild", "user", "postrebuildtoken", {
        minute: 10,
      });
      yield* commitSearchEvent(postRebuildMsg);
      yield* search.handle(postRebuildMsg);
      const afterLive = yield* search.search({ query: "postrebuildtoken", mode: "keyword" });
      assert.deepEqual(
        afterLive.matches.map((m) => m.messageId),
        [MessageId.make("after-rebuild")],
      );

      // thread.unsettled updates activityAt for a known thread cleanly.
      const unsettled: OrchestrationV2DomainEvent = {
        ...thread(main, project),
        id: EventId.make("unsettle-main"),
        type: "thread.unsettled",
        occurredAt: at(30),
        payload: {
          ...thread(main, project).payload,
          unsettledAt: at(30),
          updatedAt: at(30),
        },
      };
      yield* commitSearchEvent(unsettled);
      yield* search.handle(unsettled);
      const afterUnsettle = yield* search.search({ query: "postrebuildtoken", mode: "keyword" });
      assert.equal(afterUnsettle.matches[0]?.activityAt, DateTime.formatIso(at(30)));
    }).pipe(Effect.provide(repairLayer)),
);

it.effect("keeps a persisted board note out of search results and activity", () =>
  Effect.gen(function* () {
    const search = yield* ThreadSearch.ThreadSearch;
    const project = ProjectId.make("board-search");
    const id = ThreadId.make("board-search-thread");
    yield* createProject(project);
    yield* commitSearchEvent(thread(id, project));
    const person = message(id, "person", "user", "Search fixture text", { minute: 1 });
    const note = message(id, "team-board:old-note", "user", "boardnotetoken", { minute: 2 });
    yield* commitSearchEvent(person);
    yield* commitSearchEvent(note);
    while (yield* search.backfillBatch) {}
    const kept = yield* search.search({ query: "Search fixture text", mode: "keyword" });
    assert.equal(kept.matches[0]?.activityAt, DateTime.formatIso(at(1)));
    assert.lengthOf(
      (yield* search.search({ query: "boardnotetoken", mode: "keyword" })).matches,
      0,
    );
    assert.equal((yield* search.status).totalMessages, 1);
  }).pipe(Effect.provide(repairLayer)),
);

it.effect(
  "refreshes only changed threads on live events and repair while preserving order, archive, and movedTo",
  () =>
    Effect.gen(function* () {
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("inc-project");
      const alpha = ThreadId.make("inc-alpha");
      const beta = ThreadId.make("inc-beta");
      yield* createProject(project);
      yield* commitSearchEvent(thread(alpha, project, { title: "Alpha baseline" }));
      yield* commitSearchEvent(thread(beta, project, { title: "Beta baseline" }));
      yield* commitSearchEvent(message(alpha, "inc-a1", "user", "sharedkeyword", { minute: 1 }));
      yield* commitSearchEvent(message(beta, "inc-b1", "user", "sharedkeyword", { minute: 2 }));
      while (yield* search.backfillBatch) {}

      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const threadQueries = () =>
        spans.flatMap((span) => {
          const q = span.attributes.get("db.query.text");
          return typeof q === "string" && q.includes("FROM orchestration_v2_projection_threads t")
            ? [q]
            : [];
        });
      const fullScans = () =>
        threadQueries().filter((q) => q.includes("ORDER BY activityAt DESC")).length;

      yield* Effect.gen(function* () {
        // Rename alpha via live event: incremental thread-scoped read, no full scan.
        const renamed: OrchestrationV2DomainEvent = {
          ...thread(alpha, project, { title: "Alpha renamed" }),
          id: EventId.make("inc-rename-alpha"),
          type: "thread.metadata-updated",
          occurredAt: at(5),
          payload: {
            ...thread(alpha, project, { title: "Alpha renamed" }).payload,
            updatedAt: at(5),
          },
        };
        yield* commitSearchEvent(renamed);
        yield* search.handle(renamed);
        assert.equal(fullScans(), 0);
        assert.isTrue(threadQueries().some((q) => q.includes("AND t.thread_id IN")));
        assert.deepEqual(
          (yield* search.search({ query: "Alpha renamed", mode: "keyword" })).matches.map(
            (m) => m.threadId,
          ),
          [alpha],
        );

        // Archive beta with movedTo via repair: incremental read updates archived & movedTo.
        const movedTo: ThreadMovedTo = {
          environmentId: EnvironmentId.make("tower"),
          threadId: ThreadId.make("inc-beta-live"),
          movedAt: DateTime.formatIso(at(6)),
        };
        const archived: OrchestrationV2DomainEvent = {
          ...thread(beta, project, { title: "Beta baseline", archivedAt: at(6), movedTo }),
          id: EventId.make("inc-archive-beta"),
          type: "thread.archived",
          occurredAt: at(6),
          payload: {
            ...thread(beta, project, { title: "Beta baseline", archivedAt: at(6), movedTo })
              .payload,
            updatedAt: at(6),
          },
        };
        yield* commitSearchEvent(archived);
        yield* search.repair;
        assert.equal(fullScans(), 0);
        const afterArchive = yield* search.search({ query: "sharedkeyword", mode: "keyword" });
        // Beta has newer activity (minute 2 > minute 1), so ordering stays [beta, alpha].
        assert.deepEqual(
          afterArchive.matches.map((m) => [m.threadId, m.archived, m.movedTo?.threadId]),
          [
            [beta, true, ThreadId.make("inc-beta-live")],
            [alpha, false, undefined],
          ],
        );

        // Unarchive beta: movedTo is cleared and archived flips back to false.
        const unarchived: OrchestrationV2DomainEvent = {
          ...thread(beta, project, { title: "Beta baseline" }),
          id: EventId.make("inc-unarchive-beta"),
          type: "thread.unarchived",
          occurredAt: at(7),
          payload: {
            ...thread(beta, project, { title: "Beta baseline" }).payload,
            archivedAt: null,
            updatedAt: at(7),
          },
        };
        yield* commitSearchEvent(unarchived);
        yield* search.handle(unarchived);
        assert.equal(fullScans(), 0);
        const afterUnarchive = yield* search.search({ query: "sharedkeyword", mode: "keyword" });
        assert.deepEqual(
          afterUnarchive.matches.map((m) => [m.threadId, m.archived, m.movedTo]),
          [
            [beta, false, undefined],
            [alpha, false, undefined],
          ],
        );
      }).pipe(Effect.withTracer(tracer));
    }).pipe(Effect.provide(repairLayer)),
);

it.effect(
  "refreshes affected project threads on project rename, delete, and repository identity change",
  () =>
    Effect.gen(function* () {
      const changesPubSub =
        yield* PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>();
      let repoDisplayName = "OldRepoName";
      let refreshedAlias: Deferred.Deferred<void> | undefined;
      const repoRoot = "/work/proj-rename";
      const makeEnrichment = (displayName: string): ProjectEnrichmentService.ProjectEnrichment => ({
        repositoryIdentity: {
          canonicalKey: `github.com/org/${displayName.toLowerCase()}`,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://github.com/org/${displayName.toLowerCase()}.git`,
          },
          displayName,
        },
        faviconPath: null,
        repositoryIdentityResolved: true,
      });
      const enrichmentLayer = Layer.succeed(
        ProjectEnrichmentService.ProjectEnrichmentService,
        ProjectEnrichmentService.ProjectEnrichmentService.of({
          peek: (root) =>
            Effect.succeed(
              root === repoRoot
                ? makeEnrichment(repoDisplayName)
                : { repositoryIdentity: null, faviconPath: null, repositoryIdentityResolved: true },
            ),
          request: () => Effect.void,
          getAvailable: (root) =>
            Effect.gen(function* () {
              if (root === repoRoot && repoDisplayName === "FreshRepoAlias" && refreshedAlias) {
                yield* Deferred.succeed(refreshedAlias, undefined);
              }
              return root === repoRoot
                ? makeEnrichment(repoDisplayName)
                : { repositoryIdentity: null, faviconPath: null, repositoryIdentityResolved: true };
            }),
          awaitRepositoryIdentity: () => Effect.succeed(null),
          invalidate: () => Effect.void,
          subscribeChanges: PubSub.subscribe(changesPubSub),
        }),
      );
      const enrichedLayer = ThreadSearch.layer.pipe(
        Layer.provide(enrichmentLayer),
        Layer.provideMerge(ProjectionStore.layer),
        Layer.provideMerge(ProjectStore.layer),
        Layer.provideMerge(EventStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(policy),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const fakeSink = Layer.succeed(
        EventSink.EventSinkV2,
        EventSink.EventSinkV2.of({
          latestSequence: () => Effect.succeed(0),
          stream: () => Stream.empty,
        } as never),
      );

      yield* Effect.gen(function* () {
        const search = yield* ThreadSearch.ThreadSearch;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectA = ProjectId.make("proj-rename");
        const projectB = ProjectId.make("proj-other");
        const threadA = ThreadId.make("thread-proj-a");
        const threadB = ThreadId.make("thread-proj-b");
        yield* createProject(projectA);
        yield* createProject(projectB);
        yield* commitSearchEvent(thread(threadA, projectA, { title: "Thread A" }));
        yield* commitSearchEvent(thread(threadB, projectB, { title: "Thread B" }));
        while (yield* search.backfillBatch) {}

        // Initially searchable by initial repository identity.
        assert.deepEqual(
          (yield* search.search({ query: "OldRepoName", mode: "keyword" })).matches.map(
            (m) => m.threadId,
          ),
          [threadA],
        );

        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const threadQueries = () =>
          spans.flatMap((span) => {
            const q = span.attributes.get("db.query.text");
            return typeof q === "string" && q.includes("FROM orchestration_v2_projection_threads t")
              ? [q]
              : [];
          });

        yield* Effect.gen(function* () {
          // Rename projectA and record a project event in orchestration_events.
          yield* projects.apply({
            sequence: 0,
            eventId: EventId.make("project:updated:rename"),
            aggregateKind: "project",
            aggregateId: projectA,
            occurredAt: DateTime.formatIso(at(10)),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.meta-updated",
            payload: {
              projectId: projectA,
              title: "RenamedProjectTitle",
              workspaceRoot: repoRoot,
              defaultModelSelection: null,
              scripts: [],
              updatedAt: DateTime.formatIso(at(10)),
            },
          });
          yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'evt:project:rename', 'project', ${projectA}, 2, 'project.meta-updated',
            ${DateTime.formatIso(at(10))}, 'user', '{}', '{}', 1
          )
        `;
          yield* search.repair;
          assert.isFalse(threadQueries().some((q) => q.includes("ORDER BY activityAt DESC")));
          assert.isTrue(threadQueries().some((q) => q.includes("AND t.project_id IN")));
          assert.deepEqual(
            (yield* search.search({ query: "RenamedProjectTitle", mode: "keyword" })).matches.map(
              (m) => m.threadId,
            ),
            [threadA],
          );

          // Repository identity change refreshes only the changed workspace root.
          yield* search.start().pipe(Effect.provide(fakeSink));
          // Let the initial startup refresh acquire and finish before measuring the enrichment change.
          yield* search.repair;
          spans.length = 0;
          refreshedAlias = yield* Deferred.make<void>();
          repoDisplayName = "FreshRepoAlias";
          yield* PubSub.publishAll(changesPubSub, [
            // The initial scan already indexed B without any repository terms.
            {
              workspaceRoot: `/work/${projectB}`,
              enrichment: {
                repositoryIdentity: null,
                faviconPath: null,
                repositoryIdentityResolved: true,
              },
              repositoryIdentityResolved: true,
            },
            {
              workspaceRoot: repoRoot,
              enrichment: makeEnrichment(repoDisplayName),
              repositoryIdentityResolved: true,
            },
          ]);
          yield* TestClock.adjust("300 millis");
          yield* Deferred.await(refreshedAlias);
          // Acquiring the search mutex via repair ensures index.patchThreads has finished.
          yield* search.repair;
          assert.isTrue(threadQueries().some((q) => q.includes("AND p.workspace_root IN")));
          assert.isFalse(threadQueries().some((q) => q.includes("AND p.workspace_root IN (?,?")));
          assert.isFalse(threadQueries().some((q) => q.includes("ORDER BY activityAt DESC")));
          assert.deepEqual(
            (yield* search.search({ query: "FreshRepoAlias", mode: "keyword" })).matches.map(
              (m) => m.threadId,
            ),
            [threadA],
          );

          // Deleting projectA via repair removes its threads while keeping projectB's threads.
          yield* projects.apply({
            sequence: 0,
            eventId: EventId.make("project:deleted:a"),
            aggregateKind: "project",
            aggregateId: projectA,
            occurredAt: DateTime.formatIso(at(15)),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.deleted",
            payload: {
              projectId: projectA,
              deletedAt: DateTime.formatIso(at(15)),
            },
          });
          yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'evt:project:delete', 'project', ${projectA}, 3, 'project.deleted',
            ${DateTime.formatIso(at(15))}, 'user', '{}', '{}', 1
          )
        `;
          yield* search.repair;
          assert.lengthOf(
            (yield* search.search({ query: "Thread A", mode: "keyword" })).matches,
            0,
          );
          assert.deepEqual(
            (yield* search.search({ query: "Thread B", mode: "keyword" })).matches.map(
              (m) => m.threadId,
            ),
            [threadB],
          );
        }).pipe(Effect.withTracer(tracer));
      }).pipe(Effect.provide(enrichedLayer), Effect.scoped);
    }),
);
// Each row names the expected first chat for four searches. The last, busier chats
// deliberately reuse the words in titles, log lines, and filenames.
it.effect("finds the intended chat first for sixty remembered searches", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(1440 + 720)));
    const sample = [
      [
        "garden",
        "Garden planner",
        "Draw the raised beds",
        "The seedlings need shade",
        ["garden planner", "planner garden", "gaden planner", "beds seedlings"],
      ],
      [
        "orchard",
        "Orchard",
        "Check for frost tonight",
        "Found an issue in frostAlert.ts",
        ["orchard", "orchadr", "frostAlert.ts", "frost tonight"],
      ],
      [
        "lease",
        "Renew the studio lease",
        "Negotiate the deposit",
        "The landlord accepted",
        ["studio lease", "landord", "deposit landlord", "lease deposit"],
      ],
      [
        "bakery",
        "Café stocktake",
        "Count sourdough loaves",
        "Use the overnight delivery",
        ["cafe stock", "stocktkae", "sourdough delivery", "which chat was about stocktake"],
      ],
      [
        "paper",
        "Receipt roll",
        "The thermal printer jams",
        "Replace FeedRoller.swift",
        ["receipt roll", "thermal printer", "FeedRoller.swift", "printer feedroller"],
      ],
      [
        "retry",
        "Invoice imports",
        "Parse the ledger",
        "The error is SQLITE_BUSY on commit",
        ["invoice imp", "SQLITE_BUSY", "ledger commit", "where did we talk about invoice imports"],
      ],
      [
        "charts",
        "Sales dashboard",
        "Draw a monthly histogram",
        "Change src/charts/axis.tsx",
        ["dashboard sales", "src/charts/axis.tsx", "histogram", "monthly axis"],
      ],
      [
        "boot",
        "Cold launch on tablets",
        "Profile the splash screen",
        "TimeoutError: bundle unavailable",
        ["tablet launch", "splash bundle", "TimeoutError: bundle unavailable", "tablets splash"],
      ],
      [
        "sync",
        "Offline bookmarks",
        "Why did the ferry lose edits?",
        "A conflict in mergeQueue.ts",
        ["offline bookmarks", "ferry conflict", "mergeQueue", "what was the chat about bookmarks"],
      ],
      [
        "tides",
        "Estuary tables",
        "When can the boats leave?",
        "Read TideGauge.csv",
        ["estuary", "harbour", "boats tidegauge", "tidegauge.csv"],
      ],
      [
        "archive",
        "Museum lighting",
        "Restore the amber bulbs",
        "Set Kelvin to 2800",
        ["museum light", "amber kelvin", "bulbs", "musuem lighting"],
      ],
      [
        "pinned",
        "Packing checklist",
        "Remember the passport",
        "Take a travel adapter",
        ["packing checklist", "passport adapter", "checklsit", "packing passport"],
      ],
      [
        "model",
        "Recipe book",
        "Convert cups to grams",
        "Sift flour twice",
        ["fern-large", "fern recipe", "cups flour", "recipe book"],
      ],
      [
        "lead",
        "Investigate heat loss",
        "Check the attic vents",
        "Subagent found insulation gaps",
        ["attic vents", "insulation gaps", "attic insulation", "heat loss"],
      ],
      [
        "yesterday",
        "Lighthouse repairs",
        "Quote for repainting",
        "Replace the lantern",
        [
          "lighthouse repairs",
          "repainting lantern",
          "the one from yesterday about lighthouse",
          "which chat was about lighthouse repairs",
        ],
      ],
    ] as const;
    const distractors = [
      [
        "notes",
        "Garden planner follow-up",
        "Discuss the orchard schedule",
        "Plan a receipt roll order",
      ],
      ["logs", "Orchard drawings", "SQLITE BUSY on exit", "TimeoutError bundle unavailable"],
      [
        "files",
        "Receipt roll invoices",
        "FeedRoller swift and frostAlert ts",
        "src charts axis tsx and TideGauge csv",
      ],
      ["today", "Tour of the lighthouse", "Make a schedule", "Send to the dock"],
      ["child", "Attic insulation gaps", "Check the attic vents", "Subagent found insulation gaps"],
    ] as const;
    const project = ProjectId.make("workshop");
    yield* createProject(project);
    const lead = ThreadId.make("lead");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    for (const [i, [name, title, prompt, reply]] of [...sample, ...distractors].entries()) {
      const id = ThreadId.make(name);
      const created = thread(id, project, { title });
      yield* projections.apply({
        ...created,
        payload: {
          ...created.payload,
          ...(name === "archive" ? { archivedAt: at(90) } : {}),
          ...(name === "pinned" ? { pinnedAt: at(90) } : {}),
          ...(name === "model"
            ? { modelSelection: { instanceId: providerInstanceId, model: "fern-large" } }
            : {}),
          ...(name === "child"
            ? {
                lineage: {
                  parentThreadId: lead,
                  rootThreadId: lead,
                  relationshipToParent: "subagent" as const,
                },
              }
            : {}),
        },
      });
      yield* projections.apply(
        message(id, name + "-ask", "user", prompt, {
          minute: name === "today" ? 1440 + 720 : 720 + i + 1,
        }),
      );
      yield* projections.apply(
        message(id, name + "-reply", "assistant", reply, {
          minute: name === "today" ? 1440 + 721 : 720 + i + 2,
        }),
      );
    }
    const search = yield* ThreadSearch.ThreadSearch;
    while (yield* search.backfillBatch);
    while (yield* search.embedBatch);
    const misses = [];
    for (const [expected, , , , queries] of sample) {
      for (const query of queries) {
        const frame = yield* search.search({
          query,
          mode: query === "harbour" ? "hybrid" : "keyword",
        });
        const first = frame.matches[0]?.threadId;
        if (first !== expected) misses.push({ query, expected, first });
      }
    }
    assert.deepEqual(misses, []);
  }).pipe(
    Effect.provide(repairLayer),
    Effect.provideService(FetchHttpClient.Fetch, fakeModel(() => "ok").fetch),
  ),
);
