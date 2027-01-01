import { assert, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import * as SessionBoxes from "@t3tools/shared/replyAttention";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { overviewSummaryDigest, readOverviewDigest } from "../overview/OverviewSummary.ts";
import * as EventStore from "../persistence/OrchestrationEventStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { observeReads } from "../persistence/testkit/HotReads.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ChatControls from "../sessionBoxes/chatControls.ts";
import * as SubagentRankings from "../subagentRankings/SubagentRankings.ts";
import { listDueTasks } from "../scheduledTasks/ScheduledTaskService.ts";
import { SNAPSHOT_BATCH_SIZE } from "./mapSnapshotRows.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRecentUseReactor from "./ProviderRecentUseReactor.ts";
import { readThreadCatchUp } from "./threadCatchUp.ts";

it.effect("recent provider use skips old run bodies and counts open runs at startup", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-08-08T00:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (thread_id, run_id, ordinal, provider, provider_instance_id, status, requested_at, completed_at, payload_json)
      VALUES
        ('chat', 'old', 1, 'codex', 'old', 'completed', '2026-07-30T00:00:00.000Z', '2026-07-31T01:00:00.000Z', '{}'),
        ('chat', 'crossing', 2, 'codex', 'past', 'completed', '2026-07-31T23:00:00.000Z', '2026-08-07T00:00:00.000Z', '{}'),
        ('chat', 'boundary', 3, 'codex', 'first', 'completed', '2026-08-01T00:00:00.000Z', '2026-08-07T00:00:00.000Z', '{}'),
        ('chat', 'open', 4, 'codex', 'second', 'running', '2026-08-07T23:00:00.000Z', NULL, '{}')
    `;
    const published = yield* Deferred.make<ReadonlyMap<ProviderInstanceId, number>>();
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const reads: string[] = [];
    const measured = yield* observeReads(
      Deferred.await(published).pipe(
        Effect.provide(ProviderRecentUseReactor.layer),
        Effect.provideService(ProviderRegistry.ProviderRegistry, {
          ...registry,
          setProviderRecentUse: (use) => Deferred.succeed(published, use).pipe(Effect.asVoid),
        }),
      ),
      (query) => reads.push(query),
    );
    assert.deepEqual(Object.fromEntries(measured), { first: 3, second: 1 });
    const query = reads.find((read) => read.includes("orchestration_v2_projection_runs"));
    assert.isDefined(query);
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
    assert.include(plan.map((row) => row.detail).join(", "), "runs_dispatch_idx");
  }).pipe(Effect.provide([Sqlite.layerMemory, ProviderRegistryMock.layer()])),
);

it.effect(
  "routes scheduler, shell watermark and thread replay reads to the reader and preserves transaction visibility",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = Sqlite.layerFromPath(dir + "/background.sqlite");
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const events = yield* EventStore.OrchestrationEventStore;
        const now = yield* DateTime.now;
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        yield* Effect.all([
          store.getProviderRetryCandidates(now),
          listDueTasks(now),
          store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: true }),
          store.getSignedOutStops({ since: now, messagePrefix: "signed out" }),
          events.latestApplicationSequence,
          store.getExecutionResources(undefined, true),
          // A start looks at every subagent there ever was.
          store.getRecoveryThreadIds("subagent-results"),
          store.getThreadWorktreePaths(),
        ]).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
        assert.deepEqual(
          spans
            .filter((span) => span.name === "sqlite")
            .map((span) => span.attributes.get("db.connection")),
          Array(8).fill("reader"),
        );
        // Retry finds failed runs by status. The other sweeps already have
        // candidate run IDs from the sparse error index.
        for (const [marker, lookup] of [
          ["$.automaticProviderRetry.status", "runs_thread_status_idx (thread_id=? AND status=?)"],
          ["AS run_payload_json", "runs_1 (run_id=?)"],
          ["AS failure_payload_json", "runs_1 (run_id=?)"],
        ] as const) {
          const query = spans
            .map((span) => span.attributes.get("db.query.text"))
            .find(
              (statement): statement is string =>
                typeof statement === "string" && statement.includes(marker),
            );
          assert.isDefined(query, marker);
          const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`);
          assert.isTrue(
            plan.some(({ detail }) => detail.startsWith("SEARCH r ") && detail.includes(lookup)),
            `${marker}: ${plan.map((row) => row.detail).join(", ")}`,
          );
          if (marker !== "$.automaticProviderRetry.status") {
            const candidates = plan.findIndex(
              ({ detail }) =>
                detail.includes(
                  "USING COVERING INDEX orchestration_v2_projection_turn_items_failed_error_idx",
                ) && detail.startsWith("SCAN "),
            );
            const match = plan.findIndex(({ detail }) => detail.startsWith("SEARCH error "));
            const history = plan.findIndex(({ detail }) => detail.startsWith("SEARCH latest "));
            assert.isAtLeast(candidates, 0);
            assert.isAbove(match, candidates);
            assert.isAbove(history, match);
          }
        }
        spans.length = 0;
        // Check messages, tool outputs and question cards for attachments in one reader snapshot.
        yield* store
          .getThreadAttachmentIds(ThreadId.make("thread:cleanup"))
          .pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          );
        assert.deepEqual(
          spans
            .filter((span) => span.name === "sql.transaction")
            .map((span) => span.attributes.get("db.connection")),
          ["reader"],
        );
        // One walk of the chat's steps for both tool results and question cards.
        const stepReads = spans
          .map((span) => span.attributes.get("db.query.text"))
          .filter((query) => typeof query === "string" && query.includes("projection_turn_items"));
        assert.lengthOf(stepReads, 1);
        spans.length = 0;
        const replay = {
          threadId: ThreadId.make("thread:replay"),
          afterSequence: 0,
          maxEvents: 500,
        };
        yield* Effect.all([
          events.getAgentReplayStats({ ...replay, throughSequence: 501 }),
          events.getAgentReplayStats({ ...replay, throughSequence: 500 }),
        ]).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
        const replayReads = spans.filter((span) => span.name === "sqlite");
        // One extra probe for a large global gap, none for an ordinary resume.
        assert.deepEqual(
          replayReads.map((span) => span.attributes.get("db.connection")),
          Array(3).fill("reader"),
        );
        const probe = replayReads
          .map((span) => span.attributes.get("db.query.text"))
          .find(
            (statement): statement is string =>
              typeof statement === "string" && statement.includes("OFFSET"),
          );
        assert.isDefined(probe);
        const replayPlan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${probe}`);
        assert.lengthOf(replayPlan, 1);
        assert.include(
          replayPlan[0]!.detail,
          "USING COVERING INDEX idx_orchestration_events_agent_stream_sequence",
        );
        const before = yield* events.latestApplicationSequence;
        yield* Effect.flip(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO orchestration_events(event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
          VALUES ('temporary', 'thread', 'test', 1, 'thread.created', ${DateTime.formatIso(now)}, 'server', '{}', '{}', 2)`;
              assert.isAbove(yield* events.latestApplicationSequence, before);
              return yield* Effect.fail("roll back");
            }),
          ),
        );
        assert.equal(yield* events.latestApplicationSequence, before);
        // Ingestion drops an identical node. If another writer is changing A
        // to B, a restoration of A must compare against B after that commit.
        const threadId = ThreadId.make("restoration");
        const id = NodeId.make("root");
        const node = {
          id,
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: id,
          kind: "root_turn" as const,
          status: "running" as const,
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        };
        yield* store.apply({
          type: "node.updated",
          id: EventId.make("old"),
          threadId,
          occurredAt: now,
          payload: node,
        });
        assert.isTrue(yield* store.isNodeStored(node));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const writer = yield* Effect.forkChild(
          sql.withTransaction(
            store
              .apply({
                type: "node.updated",
                id: EventId.make("new"),
                threadId,
                occurredAt: now,
                payload: { ...node, status: "completed", completedAt: now },
              })
              .pipe(
                Effect.andThen(Deferred.succeed(entered, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
          ),
        );
        yield* Deferred.await(entered);
        const waiting = Tracer.make({
          span(options) {
            if (/^sqlite\.\w+\.wait$/.test(options.name)) Deferred.doneUnsafe(release, Effect.void);
            return new Tracer.NativeSpan(options);
          },
        });
        const identical = yield* store
          .isNodeStored(node)
          .pipe(Effect.withTracer(waiting), Effect.ensuring(Deferred.succeed(release, undefined)));
        yield* Fiber.join(writer);
        assert.isFalse(identical);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(ProjectionStore.layer, EventStore.layer).pipe(
            Layer.provideMerge(database),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "the reads over all history half a minute after a start leave the main thread alone",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const connections = new Map<string, unknown>();
      const done = yield* Deferred.make<void>();
      const reads = {
        "subagents with their original run": "task.updated_at) AS finished_at",
        "hours with activity": "substr(requested_at, 1, 13)",
      };
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            const text = String(span.attributes.get("db.query.text"));
            for (const [name, part] of Object.entries(reads)) {
              if (text.includes(part)) connections.set(name, span.attributes.get("db.connection"));
            }
            if (connections.size === 2) Deferred.doneUnsafe(done, Effect.void);
          };
          return span;
        },
      });
      yield* Effect.gen(function* () {
        yield* ProjectionStore.ProjectionStoreV2;
        yield* TestClock.adjust("31 seconds");
        yield* Deferred.await(done);
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provideMerge(Sqlite.layerFromPath(dir + "/history.sqlite")),
            Layer.provide(
              Layer.succeed(ChatControls.ChatControls, {
                ...ChatControls.make().store,
                needsActivityIndex: () => true,
              }),
            ),
            Layer.provide(
              Layer.mock(SubagentRankings.SubagentRankings)({
                attachPending: () => Effect.succeed({ attached: 0, remaining: 0 }),
                record: () => Effect.void,
              }),
            ),
          ),
        ),
        Effect.withTracer(tracer),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      assert.deepEqual(Object.fromEntries(connections), {
        "subagents with their original run": "reader",
        "hours with activity": "reader",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts what a chat did since the last visit on the reader", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = Sqlite.layerFromPath(dir + "/catch-up.sqlite");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:catch-up");
      const { thread } = idleThreadProjection(liveThreadShell(threadId));
      yield* store.apply({
        id: EventId.make("event:catch-up"),
        type: "thread.created",
        threadId,
        occurredAt: thread.updatedAt,
        payload: thread,
      });
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('answer', ${threadId}, 'assistant', 0, '2026-08-01T00:00:00.000Z',
          '2026-08-01T00:00:00.000Z', '{"text":"Done"}')`;
      const connections: Array<unknown> = [];
      const messageReads: string[] = [];
      const tracer = Tracer.make({
        span: (options) =>
          Object.assign(new Tracer.NativeSpan(options), {
            attribute: (key: string, value: unknown) => {
              if (key === "db.connection") connections.push(value);
              if (
                key === "db.query.text" &&
                typeof value === "string" &&
                value.includes("orchestration_v2_projection_messages")
              )
                messageReads.push(value);
            },
          }),
      });
      const activity = yield* readThreadCatchUp(sql, {
        threadId,
        since: "2026-01-01T00:00:00.000Z",
        through: "2026-12-01T00:00:00.000Z",
      }).pipe(
        Effect.withTracer(tracer),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      );
      // One transaction, so all its reads run where it began.
      assert.deepEqual(connections, ["reader"]);
      assert.equal(activity.replies, 1);
      assert.deepEqual(activity.updates, [{ at: "2026-08-01T00:00:00.000Z", text: "Done" }]);
      assert.lengthOf(messageReads, 1, "the excerpts already include every reply");
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads a Workstation turn start's run, the live runs and their activity on the reader",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = Sqlite.layerFromPath(dir + "/workstation-reads.sqlite");
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        // Every turn start reads its run's model; Workstation's slot lines read the live runs and
        // their attempts. None of them should queue behind the writer.
        const runId = RunId.make("run:workstation-reads");
        yield* Effect.all([
          store.getRunModel(ThreadId.make("thread:workstation-reads"), runId),
          store.getLiveThreadRuns(),
          store.getRunActivity([runId]),
        ]).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
        const connections = spans
          .filter((span) => span.name === "sqlite")
          .map((span) => span.attributes.get("db.connection"));
        assert.lengthOf(connections, 4);
        assert.deepEqual([...new Set(connections)], ["reader"]);
      }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads the full shell's rows and reply previews on the reader, and a finished reply once",
  () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const database = Sqlite.layerFromPath(dir + "/shell.sqlite");
      yield* Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const instanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId, model: "gpt-5.1-codex" };
        const driver = ProviderDriverKind.make("codex");
        const threadId = ThreadId.make("thread:reader-shell");
        const runId = RunId.make("run:reader-shell");
        const rootNodeId = NodeId.make("node:reader-shell");
        const run = {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:reader-shell"),
          rootNodeId,
          activeAttemptId: null,
          status: "completed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* store.apply({
          id: EventId.make("event:reader-shell:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:reader-shell"),
            title: "Reader shell",
            providerInstanceId: instanceId,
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
          },
        });
        yield* store.apply({
          id: EventId.make("event:reader-shell:run"),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: run,
        });
        const reply = {
          id: EventId.make("event:reader-shell:reply"),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            threadId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            id: TurnItemId.make("item:reader-shell:reply"),
            ordinal: 1,
            status: "completed",
            type: "assistant_message",
            messageId: MessageId.make("message:reader-shell:reply"),
            text: "All done.",
            streaming: false,
          },
        } satisfies OrchestrationV2DomainEvent;
        yield* store.apply(reply);
        // A nested shell read sees the write, but it must not seed Home's completed reply cache.
        const sql = yield* SqlClient.SqlClient;
        const rolledBack = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* store.apply({
                ...reply,
                id: EventId.make("event:reader-shell:uncommitted"),
                payload: { ...reply.payload, text: "Never committed." },
              });
              assert.equal(
                (yield* store.getThreadShell(threadId))?.replyPreview,
                "Never committed.",
              );
              const nested = yield* store.getShellSnapshot();
              assert.equal(
                nested.threads.find((row) => row.id === threadId)?.replyPreview,
                "Never committed.",
              );
              return yield* Effect.fail("roll back" as const);
            }),
          )
          .pipe(Effect.flip);
        assert.equal(rolledBack, "roll back");
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        const shell = () =>
          store
            .getShellSnapshot()
            .pipe(
              Effect.withTracer(tracer),
              Effect.provideService(Statement.SpanPropagationEnabled, true),
            );
        const first = yield* shell();
        assert.equal(first.threads.find((row) => row.id === threadId)?.replyPreview, "All done.");
        const transactions = spans.filter((span) => span.name === "sql.transaction");
        // One transaction for the rows, one for the session boxes; neither on the writer.
        assert.isAtLeast(transactions.length, 2);
        assert.deepEqual(
          [...new Set(transactions.map((span) => span.attributes.get("db.connection")))],
          ["reader"],
        );
        assert.notInclude(
          spans
            .filter((span) => span.name === "sqlite")
            .map((span) => span.attributes.get("db.connection")),
          "writer",
        );
        const replyReads = () =>
          spans.filter((span) =>
            String(span.attributes.get("db.query.text")).includes("reply_tail"),
          ).length;
        assert.equal(replyReads(), 1);
        const transactionsAfterFirst = transactions.length;
        const second = yield* shell();
        assert.equal(second.threads.find((row) => row.id === threadId)?.replyPreview, "All done.");
        assert.equal(replyReads(), 1);
        // Second connect reuses cached replies and requests, so it skips the second box transaction.
        assert.equal(
          spans.filter((span) => span.name === "sql.transaction").length,
          transactionsAfterFirst + 1,
        );
        // A family read with no box data left to read stays in one reader transaction.
        const transactionsBeforeFamily = spans.filter(
          (span) => span.name === "sql.transaction",
        ).length;
        yield* store
          .getShellSnapshot({ location: "active", subagentFamilyOf: threadId })
          .pipe(
            Effect.withTracer(tracer),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
          );
        assert.equal(
          spans.filter((span) => span.name === "sql.transaction").length,
          transactionsBeforeFamily + 1,
        );
      }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** A chat and, with a reply, the one finished turn that gave it. */
const applyChat = Effect.fn("applyChat")(function* (chat: {
  readonly id: ThreadId;
  readonly parentThreadId?: ThreadId;
  readonly reply?: string;
  readonly working?: boolean;
  readonly taskId?: NodeId;
}) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const instanceId = ProviderInstanceId.make("codex");
  const modelSelection = { instanceId, model: "gpt-5.1-codex" };
  const driver = ProviderDriverKind.make("codex");
  const { id: threadId, parentThreadId = null } = chat;
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: parentThreadId === null ? "user" : "agent",
      creationSource: parentThreadId === null ? "web" : "mcp",
      id: threadId,
      projectId: ProjectId.make("project:family-box"),
      title: threadId,
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId,
        relationshipToParent: parentThreadId === null ? null : "subagent",
        rootThreadId: parentThreadId ?? threadId,
      },
      forkedFrom: chat.taskId === undefined ? null : { type: "node", nodeId: chat.taskId },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  if (chat.reply === undefined) return;
  const runId = RunId.make(`run:${threadId}`);
  const nodeId = NodeId.make(`node:${threadId}`);
  yield* store.apply({
    id: EventId.make(`event:run:${threadId}`),
    type: "run.created",
    threadId,
    runId,
    nodeId,
    driver,
    providerInstanceId: instanceId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:task:${threadId}`),
      rootNodeId: nodeId,
      activeAttemptId: null,
      status: chat.working === true ? "running" : "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: chat.working === true ? null : now,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* store.apply({
    id: EventId.make(`event:reply:${threadId}`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    driver,
    occurredAt: now,
    payload: {
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      id: TurnItemId.make(`item:reply:${threadId}`),
      ordinal: 1,
      status: "completed",
      type: "assistant_message",
      messageId: MessageId.make(`message:reply:${threadId}`),
      text: chat.reply,
      streaming: false,
    },
  });
});

it.effect("keeps an idle subagent's reply preview on a family read", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = Sqlite.layerFromPath(dir + "/family.sqlite");
    yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const rootId = ThreadId.make("thread:family-box:root");
      const childId = ThreadId.make("thread:family-box:child");
      yield* applyChat({ id: rootId });
      yield* applyChat({ id: childId, parentThreadId: rootId, reply: "Child finished." });

      // The slim shell leaves the idle child to its family, whose row then stands in for it.
      const slim = yield* store.getShellSnapshot({ location: "active", omitIdleSubagents: "all" });
      assert.notInclude(
        slim.threads.map((thread) => thread.id),
        childId,
      );
      const family = yield* store.getShellSnapshot({
        location: "active",
        subagentFamilyOf: rootId,
      });
      assert.equal(
        family.threads.find((thread) => thread.id === childId)?.replyPreview,
        "Child finished.",
      );
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("finds a pinned reply in an idle subagent after reopening the database", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = Sqlite.layerFromPath(dir + "/pins.sqlite");
    const layer = ProjectionStore.layer.pipe(Layer.provideMerge(database));
    const rootId = ThreadId.make("thread:pins:root");
    const threadId = ThreadId.make("thread:pins:child");
    const messageId = MessageId.make(`message:reply:${threadId}`);
    const pin = (pinned: boolean | "copied from the lead") =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { thread } = yield* store.getThreadProjection(threadId);
        const now = yield* DateTime.now;
        yield* store.apply({
          id: EventId.make(`event:pin:${pinned}`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: now,
          payload: {
            ...thread,
            pinnedMessages: pinned
              ? [
                  {
                    messageId,
                    pinnedAt:
                      pinned === true ? now : DateTime.subtract(thread.createdAt, { days: 1 }),
                    preview: "Receipt",
                  },
                ]
              : [],
          },
        });
      });
    yield* Effect.gen(function* () {
      yield* applyChat({ id: rootId });
      yield* applyChat({ id: threadId, parentThreadId: rootId, reply: "Receipt" });
      yield* pin(true);
    }).pipe(Effect.provide(layer));
    yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const read = store
        .getShellSnapshot({ location: "active", omitIdleSubagents: "all" })
        .pipe(Effect.map(({ threads }) => threads.find((chat) => chat.id === threadId)));
      assert.equal((yield* read)?.pinnedMessages?.[0]?.messageId, messageId);
      yield* pin(false);
      assert.isUndefined(yield* read);
      yield* pin("copied from the lead");
      assert.isUndefined(yield* read);
      // Apps from before the slim list leave out only what a harness started by itself.
      const { thread } = yield* store.getThreadProjection(threadId);
      yield* store.apply({
        id: EventId.make("event:native"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: yield* DateTime.now,
        payload: { ...thread, creationSource: "provider" },
      });
      const older = yield* store.getShellSnapshot({
        location: "active",
        omitIdleSubagents: "provider",
      });
      assert.deepEqual(
        older.threads.map((chat) => chat.id),
        [rootId],
      );
      assert.isUndefined((yield* store.getThreadShell(threadId))?.pinnedMessages);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists a finished subagent while its own subagent's result is on its way", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const rootId = ThreadId.make("thread:delivery:root");
    const childId = ThreadId.make("thread:delivery:child");
    const grandchildId = ThreadId.make("thread:delivery:grandchild");
    yield* applyChat({ id: rootId });
    yield* applyChat({ id: childId, parentThreadId: rootId, reply: "Started a subagent." });
    yield* applyChat({ id: grandchildId, parentThreadId: childId, reply: "All checked." });
    const now = yield* DateTime.now;
    const taskId = NodeId.make("node:delivery:task");
    const report = (state: "pending" | "claimed" | "delivered") =>
      store.apply({
        id: EventId.make(`event:delivery:${state}`),
        type: "subagent.updated",
        threadId: childId,
        nodeId: taskId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: childId,
          runId: RunId.make(`run:${childId}`),
          parentNodeId: NodeId.make(`node:${childId}`),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: grandchildId,
          nativeTaskRef: null,
          prompt: "Check it",
          title: null,
          model: null,
          status: "completed",
          completionDelivery: { state, observedByRunId: null },
          result: "All checked.",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
    const listed = store
      .getShellSnapshot({ location: "active", omitIdleSubagents: "all" })
      .pipe(Effect.map(({ threads }) => threads.map((thread) => thread.id).toSorted()));
    for (const state of ["pending", "claimed"] as const) {
      yield* report(state);
      assert.deepEqual(yield* listed, [childId, rootId]);
    }
    yield* report("delivered");
    assert.deepEqual(yield* listed, [rootId]);
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("lists the finished subagent a chat still waits for", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const rootId = ThreadId.make("thread:named-wait:root");
    const childId = ThreadId.make("thread:named-wait:child");
    const taskId = NodeId.make("node:named-wait:task");
    const now = yield* DateTime.now;
    yield* applyChat({ id: rootId, reply: "Waiting.", working: true });
    yield* applyChat({ id: childId, parentThreadId: rootId, taskId, reply: "All checked." });
    yield* applyChat({
      id: ThreadId.make("thread:named-wait:other"),
      parentThreadId: rootId,
      reply: "Also done.",
    });
    yield* store.apply({
      id: EventId.make("event:named-wait:task"),
      type: "subagent.updated",
      threadId: rootId,
      nodeId: taskId,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId: rootId,
        runId: RunId.make(`run:${rootId}`),
        parentNodeId: NodeId.make(`node:${rootId}`),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Check it",
        title: null,
        model: null,
        status: "completed",
        result: "All checked.",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
    const wait = (threadId: string, status: "running" | "completed") =>
      store.apply({
        id: EventId.make(`event:named-wait:${threadId}:${status}`),
        type: "turn-item.updated",
        threadId: rootId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("item:named-wait"),
          threadId: rootId,
          runId: RunId.make(`run:${rootId}`),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status,
          title: null,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
          updatedAt: now,
          type: "dynamic_tool",
          toolName: "mcp__t3-code__t3_thread_wait",
          input: { threadId },
        },
      });
    const listed = store
      .getShellSnapshot({ location: "active", omitIdleSubagents: "all" })
      .pipe(Effect.map(({ threads }) => threads.map((thread) => thread.id).toSorted()));
    for (const reference of [childId, `t3-thread://v1/${childId}`, delegatedTaskHandle(taskId)]) {
      yield* wait(reference, "running");
      assert.deepEqual(yield* listed, [childId, rootId]);
    }
    yield* wait(childId, "completed");
    assert.deepEqual(yield* listed, [rootId]);
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("Overview does not classify replies older than its digest window", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* applyChat({ id: ThreadId.make("older"), reply: "Already delivered." });
    yield* TestClock.adjust("3 hours");
    yield* applyChat({ id: ThreadId.make("recent"), reply: "Just finished." });
    yield* applyChat({ id: ThreadId.make("working"), reply: "Still working.", working: true });
    const classify = vi.spyOn(SessionBoxes, "sessionBoxAttention");
    yield* Effect.addFinalizer(() => Effect.sync(() => classify.mockRestore()));
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const digest = yield* readOverviewDigest(
      store,
      { list: () => Effect.succeed({ items: [] }) },
      now,
    );
    assert.deepEqual(
      classify.mock.calls.map(([reply]) => reply),
      ["Just finished."],
    );
    assert.include(digest.text, "Just finished.");
    assert.include(digest.text, "Still working.");
    const full = yield* store.getShellSnapshot();
    assert.deepEqual(digest, overviewSummaryDigest(full.threads, [], now));
    assert.equal(
      full.threads.find((row) => row.id === "older")?.replyPreview,
      "Already delivered.",
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(Sqlite.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("lets other work run while the first list after a start sorts every chat's reply", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = Sqlite.layerFromPath(dir + "/replies.sqlite");
    yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const chats = 170;
      for (let n = 0; n < chats; n++)
        yield* applyChat({ id: ThreadId.make(`thread:reply:${n}`), reply: "Shall I go on?" });
      const sort = vi.spyOn(SessionBoxes, "sessionBoxAttention");
      yield* Effect.addFinalizer(() => Effect.sync(() => sort.mockRestore()));
      // Each reply takes a millisecond here, so the time others may be kept waiting is soon up.
      const now = performance.now.bind(performance);
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now() + sort.mock.calls.length);
      yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()));
      // Other work: it takes every turn it gets and notes how many replies were sorted since.
      let longest = 0;
      const other = yield* Effect.gen(function* () {
        let seen = 0;
        while (true) {
          longest = Math.max(longest, sort.mock.calls.length - seen);
          seen = sort.mock.calls.length;
          yield* Effect.yieldNow;
        }
      }).pipe(Effect.forkChild);
      const { threads } = yield* store.getShellSnapshot();
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(other);
      assert.lengthOf(threads, chats);
      assert.isTrue(threads.every((thread) => thread.replyAttention !== null));
      assert.lengthOf(sort.mock.calls, chats);
      assert.isAtMost(longest, SNAPSHOT_BATCH_SIZE);
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
// An idle chat an agent created over MCP, whose row previews the agent's latest reply.
const withMcpChatPreview = <A, E>(
  use: (chat: {
    readonly threadId: ThreadId;
    readonly store: ProjectionStore.ProjectionStoreV2["Service"];
    readonly sql: SqlClient.SqlClient;
    readonly reply: (text: string) => OrchestrationV2DomainEvent;
    readonly shellPreview: Effect.Effect<
      string | undefined,
      ProjectionStore.ProjectionStoreV2Error
    >;
    readonly threadPreview: Effect.Effect<
      string | undefined,
      ProjectionStore.ProjectionStoreV2Error
    >;
  }) => Effect.Effect<A, E, ProjectionStore.ProjectionStoreV2 | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const database = Sqlite.layerFromPath(dir + "/box-race.sqlite");
    return yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const instanceId = ProviderInstanceId.make("codex");
      const threadId = ThreadId.make("thread:box-race");
      const messageId = MessageId.make("message:box-race:reply");
      yield* store.apply({
        id: EventId.make("event:box-race:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "mcp",
          id: threadId,
          projectId: ProjectId.make("project:box-race"),
          title: "Box race",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.1-codex" },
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
        },
      });
      // Every edit keeps the cache key: no new run, no new item.
      const reply = (text: string): OrchestrationV2DomainEvent => ({
        id: EventId.make(`event:box-race:${text}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply(reply("First draft"));
      return yield* use({
        threadId,
        store,
        sql,
        reply,
        shellPreview: store
          .getShellSnapshot()
          .pipe(
            Effect.map(
              (snapshot) =>
                snapshot.threads.find((thread) => thread.id === threadId)?.createdChatPreview,
            ),
          ),
        threadPreview: store
          .getThreadShell(threadId)
          .pipe(Effect.map((shell) => shell?.createdChatPreview)),
      });
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database))));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect(
  "keeps turn startup and the pull request sweep off the writer and out of message history",
  () =>
    withMcpChatPreview(({ threadId, store, sql }) =>
      Effect.gen(function* () {
        const spans: Tracer.NativeSpan[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
          },
        });
        yield* Effect.all([
          store.getTurnStartContext(threadId, RunId.make("first")),
          store.getTurnStartHistory(threadId),
          store.getThreadsWithPullRequests(),
        ]).pipe(
          Effect.withTracer(tracer),
          Effect.provideService(Statement.SpanPropagationEnabled, true),
        );
        const connections = spans
          .filter((span) => span.name === "sql.transaction" || span.name === "sqlite")
          .flatMap((span) => span.attributes.get("db.connection") ?? []);
        assert.isAtLeast(connections.length, 3);
        assert.deepEqual([...new Set(connections)], ["reader"]);

        const statements = spans.flatMap((span) => {
          const query = span.attributes.get("db.query.text");
          return typeof query === "string" ? [query] : [];
        });
        for (const [needle, lookups] of [
          [
            "Messages of those runs",
            ["messages_1 (message_id=?)", "messages_compact_idx (thread_id=?)"],
          ],
          ["$.attachments", ["messages_latest_user_idx (thread_id=?)"]],
          ["$.pullRequests", ["threads_pull_requests_idx"]],
        ] as const) {
          const query = statements.find((text) => text.includes(needle));
          assert.isDefined(query, needle);
          const plan = (yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
            .map((row) => row.detail)
            .join(", ");
          for (const lookup of lookups) assert.include(plan, lookup);
          assert.notInclude(plan, "SCAN orchestration_v2_projection_messages");
        }
      }),
    ),
);

it.effect("keeps the latest visible reply on a created chat card after two withdrawals", () =>
  withMcpChatPreview(({ store, threadId, reply, shellPreview, threadPreview }) =>
    Effect.gen(function* () {
      const draft = reply("");
      if (draft.type !== "message.updated") throw new Error("Expected a message");
      for (const i of [1, 2]) {
        const at = DateTime.add(draft.occurredAt, { seconds: i });
        yield* store.apply({
          ...draft,
          id: EventId.make(`withdrawn:${i}`),
          occurredAt: at,
          payload: {
            ...draft.payload,
            id: MessageId.make(`draft:${i}`),
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const projection = yield* store.getThreadProjection(threadId);
      assert.deepEqual(
        [
          yield* shellPreview,
          yield* threadPreview,
          ProjectionStore.threadShellFromProjection(projection).createdChatPreview,
        ],
        ["First draft", "First draft", "First draft"],
      );
    }),
  ),
);

it.effect(
  "does not keep a chat preview a reader cached while a message write was uncommitted",
  () =>
    withMcpChatPreview(({ store, sql, reply, shellPreview }) =>
      Effect.gen(function* () {
        // Forked outside the write transaction, so it reads on the reader worker, which
        // sees only committed rows. It runs and caches while the edit below is open.
        const go = yield* Deferred.make<void>();
        const read = yield* Effect.forkChild(Deferred.await(go).pipe(Effect.andThen(shellPreview)));
        const edit = reply("Final answer");
        const afterCommit = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* store.apply(edit);
            // EventSink prepares this inside the transaction and runs it after commit.
            const invalidate = yield* store.prepareMessageBoxInvalidation!([edit]);
            yield* Deferred.succeed(go, undefined);
            assert.equal(yield* Fiber.join(read), "First draft");
            return invalidate;
          }),
        );
        yield* afterCommit;
        assert.equal(yield* shellPreview, "Final answer");
      }),
    ),
);

it.effect("does not cache a chat preview read inside a write that rolls back", () =>
  withMcpChatPreview(({ store, sql, reply, threadPreview }) =>
    Effect.gen(function* () {
      const rolledBack = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* store.apply(reply("Never committed"));
            // Nested in the write, this read sees the uncommitted edit.
            assert.equal(yield* threadPreview, "Never committed");
            return yield* Effect.fail("roll back" as const);
          }),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "roll back");
      assert.equal(yield* threadPreview, "First draft");
    }),
  ),
);
