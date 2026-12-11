import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for admission"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-review" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.effect.each(["new", "held"] as const)(
  "cancels a %s obsolete Overview continuation at the queue boundary",
  (state) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("overview-stale-wake");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-overview-stale-wake"),
        threadId,
        projectId: ProjectId.make("project:overview-stale-wake"),
        title: "Overview",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("overview-briefing"),
        threadId,
        messageId: MessageId.make("overview-briefing"),
        text: "Brief me",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const obsoleteMessage = {
        type: "message.dispatch",
        commandId: CommandId.make("overview-obsolete-wake"),
        threadId,
        messageId: MessageId.make("overview-obsolete-wake"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
      } as const;
      // Create the queue record, then restore the origin written by the older server.
      const { notification, ...queuedMessage } = obsoleteMessage;
      yield* orchestrator.dispatch({
        ...queuedMessage,
        createdBy: "user",
        creationSource: "web",
      });
      const { runs, nodes, messages } = yield* store.getThreadRecords(threadId, [
        "runs",
        "nodes",
        "messages",
      ]);
      const [briefing, wake] = runs;
      assert.equal(briefing?.status, "starting");
      assert.equal(wake?.status, "queued");
      const now = yield* DateTime.now;
      const wakeMessage = messages.find(({ id }) => id === obsoleteMessage.messageId)!;
      yield* store.apply({
        id: EventId.make("overview-obsolete-wake-origin"),
        type: "message.updated",
        threadId,
        runId: wake!.id,
        occurredAt: now,
        payload: {
          ...wakeMessage,
          createdBy: obsoleteMessage.createdBy,
          creationSource: obsoleteMessage.creationSource,
          notification,
        },
      });
      const node = nodes.find((entry) => entry.id === briefing!.rootNodeId)!;
      const failedRun = {
        id: EventId.make("overview-start-failed"),
        type: "run.updated",
        threadId,
        runId: briefing!.id,
        occurredAt: now,
        payload: { ...briefing!, status: "failed", completedAt: now },
      } as const;
      if (state === "held") {
        // State written by an earlier build, before the queue recovery runs.
        yield* store.apply(failedRun);
        yield* store.apply({
          ...failedRun,
          id: EventId.make("overview-wake-held"),
          runId: wake!.id,
          payload: { ...wake!, queueHeld: true },
        });
        yield* orchestrator.resumeQueuedRuns;
      } else {
        const afterSequence = yield* sink.latestSequence();
        yield* sink.write({
          events: [
            {
              id: EventId.make("overview-start-error"),
              type: "turn-item.updated",
              threadId,
              runId: briefing!.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("overview-start-error"),
                threadId,
                runId: briefing!.id,
                nodeId: node.id,
                providerThreadId: briefing!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                title: "Provider error",
                type: "error",
                failure: {
                  class: "provider_error",
                  message: "Could not start",
                  code: null,
                  retryable: null,
                },
              },
            },
            failedRun,
          ],
        });
        yield* sink.stream({ afterSequence, eventType: "run.updated" }).pipe(
          Stream.filter(({ event }) => event.runId === wake!.id),
          Stream.runHead,
        );
      }
      const result = yield* store.getThreadRecords(threadId, ["runs", "nodes", "attempts"]);
      assert.equal(result.runs.find(({ id }) => id === wake!.id)?.status, "cancelled");
      assert.equal(result.nodes.find(({ id }) => id === wake!.rootNodeId)?.status, "cancelled");
      assert.equal(
        result.attempts.find(({ id }) => id === wake!.activeAttemptId)?.status,
        "cancelled",
      );
      yield* orchestrator.dispatch({
        ...obsoleteMessage,
        commandId: CommandId.make("overview-new-wake"),
        messageId: MessageId.make("overview-new-wake"),
      });
      assert.lengthOf((yield* store.getThreadRecords(threadId, ["runs"])).runs, 2);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an auto deferred start sees imported user history that has no runs", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:imported-history");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-imported-history"),
      threadId,
      projectId: ProjectId.make("project:imported-history"),
      title: "Imported history",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Session and cloud importers record user messages without runs.
    const now = yield* DateTime.now;
    yield* store.apply({
      id: EventId.make("imported-user-message"),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: MessageId.make("imported-user-message"),
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "imported prompt",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    });
    // The empty-thread exception for a deferred auto start must not apply:
    // the chat already has user messages, so the send starts immediately.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("agent-auto-deferred"),
      threadId,
      messageId: MessageId.make("agent-auto-deferred"),
      text: "continue",
      attachments: [],
      deliveryIntent: "auto",
      dispatchMode: { type: "defer_start" },
      createdBy: "agent",
      creationSource: "server",
    });
    const { runs } = yield* store.getThreadRecords(threadId, ["runs"]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["starting"],
    );
  }).pipe(Effect.provide(layerTest)),
);
