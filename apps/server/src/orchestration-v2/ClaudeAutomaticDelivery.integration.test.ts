import * as ScheduledTaskStateTest from "../scheduledTasks/ScheduledTaskState.testkit.ts";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  type RunId,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Crypto from "effect/Crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as E2eDeviceStore from "../e2e/E2eDeviceStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import { asksForConversation, conversationIsThere } from "./Adapters/ClaudeAdapterV2.testkit.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX } from "./NotificationMailbox.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

const sessionId = "automatic-delivery-session";
const settings = Schema.decodeSync(ClaudeSettings)({});
const decodeScheduledTask = Schema.decodeEffect(ScheduledTaskUpsertInput);
const refusal =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const statusIds = ["status-1", "status-2", "status-3", "status-4"];
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};

// Native frames match the captured Bash/status batch and tool_result_meta shape.
// The external SDK boundary is replayed; the adapter and durable dispatch are real.
function frame(value: unknown): SDKMessage {
  return value as SDKMessage;
}

const batch = frame({
  type: "assistant",
  uuid: "batch",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    id: "tool-batch",
    role: "assistant",
    type: "message",
    model: modelSelection.model,
    content: [
      { type: "tool_use", id: "build", name: "Bash", input: { command: "make" } },
      ...statusIds.map((id) => ({
        type: "tool_use",
        id,
        name: "mcp__t3-code__task_status",
        input: { taskId: id },
      })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

const toolResult = (id: string, cancelled: boolean) =>
  frame({
    type: "user",
    uuid: `result-${id}`,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: cancelled,
          content: cancelled ? refusal : id === "build" ? "build OK" : "Task completed normally",
        },
      ],
    },
    ...(cancelled ? { tool_result_meta: [{ id, non_execution_kind: "cancelled" }] } : {}),
  });

const result = (uuid: string, aborted: boolean) =>
  frame({
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: aborted ? "aborted_tools" : "completed",
    permission_denials: [],
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  });

it.effect.each(["child completion", "scheduled message", "user steering"] as const)(
  "delivers %s at Claude's tool boundary without cancelling pending tools",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-automatic-delivery");
        const sdkMessages = yield* Queue.unbounded<SDKMessage>();
        const offers: SDKUserMessage[] = [];
        const nativeQueue: SDKUserMessage[] = [];
        const batchAbort = new AbortController();
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          crypto: yield* Crypto.Crypto,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: () =>
              Effect.succeed({
                messages: Stream.fromQueue(sdkMessages),
                offer: (message) =>
                  Effect.sync(() => {
                    offers.push(message);
                    nativeQueue.push(message);
                    // Claude Code 2.1.289's queue watcher aborts when a now-priority
                    // command arrives, including while Bash blocks pending reads.
                    if (nativeQueue.some((command) => command.priority === "now")) {
                      batchAbort.abort({ kind: "interrupt" });
                    }
                  }),
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                stopTask: () => Effect.void,
                interrupt: Effect.die("automatic delivery must never interrupt"),
                close: Effect.void,
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:automatic-delivery");
          const projectId = ProjectId.make("project:automatic-delivery");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            title: "Automatic delivery",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            threadId,
            messageId: MessageId.make("first"),
            text: "Build and check all four tasks.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
          const pending = yield* watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.nativeItemRef?.nativeId === "status-4",
          );
          yield* Queue.offer(sdkMessages, batch);
          yield* Fiber.join(pending);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(before.turnItems.filter((item) => item.status === "running").length, 5);
          const parent = before.runs[0]!;
          if (parent.rootNodeId === null) return yield* Effect.die("parent has no root node");
          const secretCardId = TurnItemId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}automatic`);
          yield* orchestrator.dispatch({
            type: "secret_request.record",
            commandId: CommandId.make("ask-secret"),
            threadId,
            runId: parent.id,
            nodeId: parent.rootNodeId,
            turnItemId: secretCardId,
            label: "Test API key",
            reason: "Needed for this test",
            secretStatus: "pending",
          });
          const messageId = MessageId.make("automatic-notice");
          if (delivery === "child completion") {
            const taskId = NodeId.make("completed-child");
            const now = yield* DateTime.now;
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("cohort"),
                  type: "run.updated",
                  threadId,
                  runId: parent.id,
                  occurredAt: now,
                  payload: {
                    ...parent,
                    delegatedCompletion: {
                      disposition: "open",
                      nextGeneration: 2,
                      delivery: { generation: 1, messageId, taskIds: [taskId] },
                    },
                  },
                },
                {
                  id: EventId.make("child"),
                  type: "subagent.updated",
                  threadId,
                  runId: parent.id,
                  nodeId: taskId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId,
                    runId: parent.id,
                    parentNodeId: parent.rootNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
                    providerInstanceId: modelSelection.instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Background work",
                    title: "Child",
                    model: null,
                    completionWake: "always",
                    completionDelivery: { state: "claimed", observedByRunId: null },
                    status: "completed",
                    result: "done",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            const command = {
              type: "message.dispatch" as const,
              commandId: CommandId.make("completion"),
              threadId,
              messageId,
              text: "Child completed",
              attachments: [],
              dispatchMode: { type: "queue_after_active" as const },
              createdBy: "agent" as const,
              creationSource: "server" as const,
              delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
            };
            yield* orchestrator.dispatch(command);
            yield* orchestrator.dispatch(command);
            yield* orchestrator.recoverDelegatedTasks;
          } else if (delivery === "scheduled message") {
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const { task } = yield* service.upsert(
                yield* decodeScheduledTask({
                  title: "Status check",
                  prompt: "Check the four tasks.",
                  enabled: true,
                  schedule: { type: "interval", everyMs: 60_000 },
                  projectId,
                  threadId,
                  workspaceStrategy: { type: "root" },
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                }),
              );
              const ran = yield* service.runNow({ id: task.id });
              assert.equal(ran.task.lastRunStatus, "succeeded");
            }).pipe(
              Effect.provide(
                ScheduledTaskService.layer.pipe(Layer.provide(ScheduledTaskStateTest.layer)).pipe(
                  Layer.provide(ThreadManagementService.layer),
                  Layer.provide(ServerSettings.layerTest()),
                  Layer.provide(
                    Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
                      ensureTranscript: () =>
                        Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
                    }),
                  ),
                  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
                  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
                  Layer.provide(
                    Layer.mock(E2eDeviceStore.E2eDeviceStore)({
                      requireState: Effect.succeed("off"),
                    }),
                  ),
                  Layer.provide(
                    CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
                  ),
                  Layer.provide(
                    Layer.mergeAll(
                      NodeCrypto.layer,
                      Scheduler.layer,
                      SqlitePersistence.layerMemory,
                    ),
                  ),
                ),
              ),
            );
          } else {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer"),
              threadId,
              messageId,
              text: "Change direction now.",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: parent.id },
              createdBy: "user",
              creationSource: "web",
            });
          }
          yield* worker.drain();
          const afterDelivery = yield* orchestrator.getThreadProjection(threadId);
          const card = afterDelivery.turnItems.find((item) => item.id === secretCardId);
          assert.equal(card?.type === "secret_request" && card.secretStatus, "pending");
          // A user steer and a child's completion join the running turn with Claude
          // Code's "next" priority, landing at the next tool boundary instead of
          // aborting the batch. A scheduled message still waits for its own run.
          const joinsTurn = delivery !== "scheduled message";
          assert.equal(batchAbort.signal.aborted, false);
          assert.equal(offers.length, joinsTurn ? 2 : 1);
          if (joinsTurn) assert.equal(offers[1]?.priority, "next");
          const finished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parent.id &&
              event.payload.status === "waiting",
          );
          // Bash finishes before the pending status reads, as in the capture.
          yield* Queue.offer(sdkMessages, toolResult("build", false));
          for (const id of statusIds) yield* Queue.offer(sdkMessages, toolResult(id, false));
          yield* Queue.offer(sdkMessages, result("completed", false));
          yield* Fiber.join(finished);
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          if (!joinsTurn) {
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
            const noticeFinished = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === queued.id &&
                event.payload.status === "waiting",
            );
            yield* Queue.offer(sdkMessages, result("notice-completed", false));
            yield* Fiber.join(noticeFinished);
            yield* worker.drain();
          }
          const after = yield* orchestrator.getThreadProjection(threadId);
          const reads = after.turnItems.filter((item) =>
            statusIds.includes(item.nativeItemRef?.nativeId ?? ""),
          );
          assert.equal(reads.length, 4);
          for (const read of reads) {
            assert.equal(read.status, "completed");
            assert.equal(read.toolNonExecutionKind, undefined);
            assert.equal(read.type === "dynamic_tool" && read.output === refusal, false);
          }
          assert.equal(offers.length, 2);
          assert.equal(offers.filter((offer) => offer.priority === "now").length, 0);
          assert.equal(after.runs.length, joinsTurn ? 1 : 2);
          if (delivery === "child completion") {
            assert.equal(after.messages.filter((message) => message.id === messageId).length, 1);
            assert.equal(after.subagents[0]?.completionDelivery?.state, "delivered");
          } else if (delivery === "scheduled message") {
            assert.equal(
              after.messages.filter((message) => message.scheduledTaskId !== undefined).length,
              1,
            );
          }
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.equal(offers.length, 2);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-automatic-delivery" },
              ProviderAdapterRegistry.layerSingle(adapter),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
);

// A steer Claude never read runs as the next turn, between the messages sent before and after
// it, even when they share a millisecond and the later one picks another model.
it.effect.each([
  "a new send beats the run-end listener",
  "Claude cancels it twice",
  "the Claude process exits",
  "the turn ends well before the worker offers it",
  "Claude exits before the worker offers a second steer",
  "a restart continuation carries it",
  "Claude confirms the original while restart dispatch is pending",
  "a restart continuation declines to run",
  "the chat moves to another account with the steer model",
  "the new account does not offer the steer model",
  "the new account disappears before restore",
  "only the steer was pending at restart",
  "the server restarts",
  "Claude cancels it and the user stops",
] as const)("handles an unread steer when %s", (outcome) =>
  Effect.gen(function* () {
    const other = {
      instanceId: ProviderInstanceId.make("claudeAgent_other"),
      model: "claude-opus-4-1",
    };
    const onNewAccount =
      outcome === "the chat moves to another account with the steer model" ||
      outcome === "the new account does not offer the steer model" ||
      outcome === "the new account disappears before restore";
    const matching = outcome === "the chat moves to another account with the steer model";
    const removed = outcome === "the new account disappears before restore";
    const cwd = yield* checkpointWorkspace("claude-unread-steer");
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const offers: SDKUserMessage[] = [];
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      crypto: yield* Crypto.Crypto,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(sdkMessages),
            offer: (message) => Effect.sync(() => void offers.push(message)),
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            stopTask: () => Effect.void,
            interrupt: Queue.shutdown(sdkMessages),
            close: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:unread-steer");
      const steerId = MessageId.make("steer");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const settled = (runId: RunId, status: "waiting") =>
        watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === runId &&
            event.payload.status === status,
        );
      const pending = () =>
        watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "user_message" &&
            event.payload.messageId === steerId &&
            event.payload.status === "pending",
        );
      const answer = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            ...(result(`result-${offer.uuid}`, false) as object),
            user_message_uuid: offer.uuid,
          }),
        );
      const cancel = (offer: SDKUserMessage) =>
        Queue.offer(
          sdkMessages,
          frame({
            type: "command_lifecycle",
            command_uuid: offer.uuid,
            state: "cancelled",
            uuid: `cancelled-${offer.uuid}`,
            session_id: sessionId,
          }),
        );
      const offeredText = (offer: SDKUserMessage | undefined) =>
        JSON.stringify(offer?.message.content ?? null);
      const queued = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
        projection.runs
          .filter((run) => run.status === "queued")
          .toSorted(
            (left, right) =>
              (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
          ),
      );
      const queuedOrder = Effect.map(queued, (runs) =>
        runs.map((run) => [run.userMessageId, run.queueHeld === true]),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:unread-steer"),
        title: "Unread steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      const send = (
        id: string,
        dispatchMode:
          | { readonly type: "start_immediately" | "queue_after_active" }
          | { readonly type: "steer_active"; readonly targetRunId: RunId },
        model?: string,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: `Message ${id}`,
          attachments: [],
          ...(model === undefined ? {} : { modelSelection: { ...modelSelection, model } }),
          dispatchMode,
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("first", { type: "start_immediately" });
      yield* worker.drain();
      yield* Fiber.join(running);
      const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const alone = outcome === "only the steer was pending at restart";
      if (!alone) yield* send("before", { type: "queue_after_active" });
      if (outcome === "the turn ends well before the worker offers it") {
        // An earlier Stop holds the queue. Scheduled work and agents start turns beside it.
        const held = (yield* queued)[0]!;
        const now = yield* DateTime.now;
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("held-by-an-earlier-stop"),
          type: "run.updated",
          threadId,
          runId: held.id,
          occurredAt: now,
          payload: { ...held, queueHeld: true, queueHoldReason: { kind: "manual" } },
        });
        yield* send("steer", { type: "steer_active", targetRunId: parent.id });
        const ended = yield* settled(parent.id, "waiting");
        yield* answer(offers[0]!);
        yield* Fiber.join(ended);
        yield* worker.drain();
        // The person wrote after the Stop, so they are back and nothing stays held.
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), false],
          [steerId, false],
        ]);
        return;
      }
      const unread = yield* pending();
      yield* send("steer", { type: "steer_active", targetRunId: parent.id });
      yield* worker.drain();
      yield* Fiber.join(unread);
      const lateOffer = outcome === "Claude exits before the worker offers a second steer";
      // Commit the message, but leave its delivery in the outbox until after the failure.
      if (lateOffer) yield* send("second", { type: "steer_active", targetRunId: parent.id });
      if (!alone) yield* send("after", { type: "queue_after_active" }, "claude-opus-4-1");
      assert.deepEqual(
        offers.map((offer) => offer.priority),
        [undefined, "next"],
      );

      if (outcome === "a new send beats the run-end listener") {
        // The terminal is visible to dispatch, but its after-commit reaction has not run.
        const now = yield* DateTime.now;
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("ended-with-pending-steer"),
          type: "run.updated",
          threadId,
          runId: parent.id,
          occurredAt: now,
          payload: { ...parent, status: "completed", completedAt: now },
        });
        yield* send("later", { type: "queue_after_active" });
        assert.deepEqual(yield* queuedOrder, [
          [steerId, false],
          [MessageId.make("after"), false],
          [MessageId.make("later"), false],
        ]);
        return;
      }

      if (outcome === "Claude cancels it twice") {
        const ended = yield* settled(parent.id, "waiting");
        // The checkpoint worker can drain before the run-end listener enqueues the new start.
        const starting = (messageId: MessageId) =>
          watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === messageId &&
              event.payload.status === "starting",
          );
        const nextStart = yield* starting(MessageId.make("before"));
        const nextRunning = yield* watch(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.runAttemptId !== parent.activeAttemptId,
        );
        yield* answer(offers[0]!);
        yield* cancel(offers[1]!);
        yield* Fiber.join(ended);
        yield* worker.drain();
        yield* Fiber.join(nextStart);
        yield* worker.drain();
        yield* Fiber.join(nextRunning);
        // The older message runs first; the steer waits right behind it on its own model.
        const behind = yield* queued;
        assert.deepEqual(
          behind.map((run) => run.userMessageId),
          [steerId, MessageId.make("after")],
        );
        assert.deepEqual(behind[0]?.modelSelection, modelSelection);
        assert.include(offeredText(offers[2]), "Message before");
        // Promoted into that run, Claude drops it again; it is queued again, then reaches Claude.
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.userMessageId === MessageId.make("before"),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: behind[0]!.id,
          targetRunId: before.id,
        });
        yield* worker.drain();
        assert.equal(offers[3]?.priority, "next");
        const followUpStart = yield* starting(steerId);
        const beforeEnded = yield* settled(before.id, "waiting");
        yield* answer(offers[2]!);
        yield* cancel(offers[3]!);
        yield* Fiber.join(beforeEnded);
        yield* worker.drain();
        yield* Fiber.join(followUpStart);
        yield* worker.drain();
        assert.deepEqual(yield* queuedOrder, [[MessageId.make("after"), false]]);
        const delivered = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(
          delivered.messages.filter((message) => message.id === steerId),
          1,
        );
        assert.lengthOf(
          delivered.runs.filter(
            (run) => run.userMessageId === steerId && run.status !== "cancelled",
          ),
          1,
        );
        assert.equal(offers.length, 5);
        assert.equal(offers[4]?.priority, undefined);
        assert.include(offeredText(offers[4]), "Message steer");
        return;
      }

      if (outcome === "the Claude process exits" || lateOffer) {
        const requeued = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === steerId &&
            event.payload.status === "queued",
        );
        yield* Queue.shutdown(sdkMessages);
        yield* Fiber.join(requeued);
        yield* worker.drain();
        // The provider failure holds the queue, the follow-up included, until someone resumes it.
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          [steerId, true],
          ...(lateOffer ? [[MessageId.make("second"), true]] : []),
          [MessageId.make("after"), true],
        ]);
        assert.deepEqual(
          (yield* queued).map((run) => run.queueHoldReason),
          Array.from({ length: lateOffer ? 4 : 3 }, () => ({
            kind: "failure" as const,
            sourceRunId: parent.id,
          })),
        );
        assert.equal(offers.length, 2);
        return;
      }

      if (outcome === "Claude cancels it and the user stops") {
        yield* cancel(offers[1]!);
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: parent.id,
          holdQueue: true,
        });
        // A process exit can lose the adapter's final cancellation. Stop's persisted
        // interrupt must decide this pending user item even without a live process.
        const now = yield* DateTime.now;
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("stop-before-process-loss"),
          type: "run.updated",
          threadId,
          runId: parent.id,
          occurredAt: now,
          payload: { ...parent, status: "interrupted", completedAt: now },
        });
        yield* orchestrator.recoverDelegatedTasks;
        const after = yield* orchestrator.getThreadProjection(threadId);
        // The native offer above was cancelled. Neither a new run, a continuation
        // prompt nor a second offer can deliver the correction after Stop.
        const deliveries = after.runs.filter(
          (run) =>
            run.userMessageId === steerId ||
            after.messages.some(
              (message) =>
                message.id === run.userMessageId && message.text.includes("Message steer"),
            ),
        );
        assert.lengthOf(deliveries, 0);
        assert.lengthOf(offers.slice(2), 0);
        assert.equal(
          after.turnItems.find((item) => item.type === "user_message" && item.messageId === steerId)
            ?.status,
          "cancelled",
        );
        assert.deepEqual(yield* queuedOrder, [
          [MessageId.make("before"), true],
          [MessageId.make("after"), true],
        ]);
        return;
      }

      // Recovery cancels the run, holds the queue and leaves the unread steer pending.
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      const continuing = !onNewAccount && !alone && outcome !== "the server restarts";
      const restartHold = {
        kind: "restart" as const,
        sourceRunId: parent.id,
        worktreePath: projection.thread.worktreePath,
        requiresWorktree: false,
      };
      if (onNewAccount) {
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("switch-account-before-restore"),
          type: "thread.provider-switched",
          threadId,
          providerInstanceId: other.instanceId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            modelSelection: other,
            providerInstanceId: other.instanceId,
          },
        });
      }
      if (continuing) {
        // As at startup, the restart intent is durable before the run-end listener can act.
        yield* (yield* EffectOutbox.EffectOutboxV2).enqueue([
          {
            id: `effect:restart-continuation:${parent.id}`,
            commandId: CommandId.make("command:runtime-reconcile:startup:unread-steer"),
            threadId,
            request: { type: "provider-runtime.continue", sourceRunId: parent.id },
          },
        ]);
      }
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:runtime-reconcile:startup:unread-steer"),
        events: projection.runs.map((run, index) => ({
          id: EventId.make(`recovered-run-${index}`),
          type: "run.updated" as const,
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === parent.id
              ? { ...run, status: "cancelled" as const, completedAt: now }
              : {
                  ...run,
                  queueHeld: true,
                  queueHoldReason: continuing ? restartHold : { kind: "manual" as const },
                },
        })),
      });
      yield* orchestrator.recoverDelegatedTasks;
      if (alone) {
        yield* orchestrator.resumeQueuedRuns;
        const held = yield* queued;
        assert.lengthOf(held, 1);
        assert.equal(held[0]?.userMessageId, steerId);
        assert.deepEqual(held[0]?.queueHoldReason, { kind: "manual" });
        return;
      }
      if (onNewAccount) {
        yield* orchestrator.recoverDelegatedTasks;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const restored = after.runs.filter((candidate) => candidate.userMessageId === steerId);
        assert.deepEqual(after.thread.modelSelection, other);
        if (removed) {
          const failed = after.turnItems.find(
            (entry) => entry.type === "user_message" && entry.messageId === steerId,
          );
          assert.equal(failed?.status, "failed");
          assert.lengthOf(
            after.turnItems.filter(
              (entry) =>
                entry.type === "error" && entry.failure.code === "unread_steer_restore_failed",
            ),
            1,
          );
          const restorationError = after.turnItems.find(
            (entry) =>
              entry.type === "error" && entry.failure.code === "unread_steer_restore_failed",
          );
          // A failed follow-up must not replace a usage-limit or failure on the original root.
          assert.isNull(restorationError?.nodeId);
          assert.lengthOf(restored, 0);
        } else {
          assert.lengthOf(restored, 1);
          assert.equal(restored[0]?.providerInstanceId, other.instanceId);
          assert.deepEqual(
            restored[0]?.modelSelection,
            matching ? { ...modelSelection, instanceId: other.instanceId } : other,
          );
          assert.isTrue(restored[0]?.queueHeld);
        }
        return;
      }
      if (continuing) {
        assert.isFalse((yield* queued).some((run) => run.userMessageId === steerId));
        const lateRead =
          outcome === "Claude confirms the original while restart dispatch is pending";
        const declined = outcome === "a restart continuation declines to run";
        let nativeReads = 0;
        const restart = continueRestartedRun({ threadId, sourceRunId: parent.id }).pipe(
          Effect.provide(
            Layer.merge(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: !declined }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                recoverDelegatedTask: orchestrator.recoverDelegatedTask,
                dispatch: (command) =>
                  Effect.gen(function* () {
                    // The worker already prepared its prompt. A provider read can still win admission.
                    if (lateRead && nativeReads === 0) {
                      const read = yield* watch(
                        (event) =>
                          event.type === "turn-item.updated" &&
                          event.payload.type === "user_message" &&
                          event.payload.messageId === steerId &&
                          event.payload.status === "completed",
                      );
                      yield* Queue.offer(
                        sdkMessages,
                        frame({
                          type: "command_lifecycle",
                          command_uuid: offers[1]!.uuid,
                          state: "started",
                          uuid: "late-read",
                          session_id: sessionId,
                        }),
                      );
                      yield* Fiber.join(read);
                      nativeReads++;
                    }
                    return yield* orchestrator.dispatch(command);
                  }).pipe(Effect.scoped),
              }),
            ),
          ),
        );
        yield* restart;
        yield* restart;
        yield* orchestrator.recoverDelegatedTasks;
        const restored = yield* orchestrator.getThreadProjection(threadId);
        const deliveries = restored.runs.filter((run) => run.userMessageId === steerId);
        const continuations = restored.runs.filter(
          (run) => run.restartContinuationOfRunId === parent.id,
        );
        const prompts = restored.messages.filter((message) =>
          continuations.some((run) => run.userMessageId === message.id),
        );
        const embedded = prompts.flatMap((message) => message.text.match(/Message steer/g) ?? []);
        assert.equal(nativeReads + deliveries.length + embedded.length, 1);
        assert.lengthOf(continuations, declined ? 0 : 1);
        assert.lengthOf(deliveries, declined ? 1 : 0);
        const item = restored.turnItems.find(
          (entry) => entry.type === "user_message" && entry.messageId === steerId,
        );
        for (const run of yield* queued) {
          assert.deepEqual(run.queueHoldReason, declined ? { kind: "manual" } : restartHold);
        }
        assert.equal(item?.status, declined ? "pending" : "completed");
        if (!declined) {
          assert.equal(
            item?.type === "user_message" ? item.steerDeliveryRunId : undefined,
            lateRead ? parent.id : continuations[0]?.id,
          );
        }
        if (outcome === "a restart continuation carries it") {
          // Success releases that restart's own queue, with no second copy of the steer.
          const next = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.status === "starting" &&
              event.payload.userMessageId === MessageId.make("before"),
          );
          const carrier = continuations[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                type: "run.updated",
                id: EventId.make("restart-continuation-finished"),
                threadId,
                runId: carrier.id,
                occurredAt: now,
                payload: { ...carrier, status: "completed", completedAt: now },
              },
            ],
          });
          yield* Fiber.join(next);
          assert.deepEqual(yield* queuedOrder, [[MessageId.make("after"), false]]);
        }
        return;
      }
      yield* worker.drain();
      assert.deepEqual(yield* queuedOrder, [
        [MessageId.make("before"), true],
        [steerId, true],
        [MessageId.make("after"), true],
      ]);
      assert.equal(offers.length, 2);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-unread-steer" },
            !onNewAccount || removed
              ? ProviderAdapterRegistry.layerSingle(adapter)
              : ProviderAdapterRegistry.layerFromAdapters([
                  adapter,
                  { ...adapter, instanceId: other.instanceId },
                ]),
            {
              runEffectWorker: false,
              accountProviders:
                onNewAccount && !removed
                  ? [
                      {
                        driver: adapter.driver,
                        instanceId: other.instanceId,
                        displayName: "Other",
                        enabled: true,
                        installed: true,
                        version: null,
                        status: "ready",
                        auth: { status: "authenticated" },
                        checkedAt: "2026-01-01T00:00:00.000Z",
                        models: [other.model, ...(matching ? [modelSelection.model] : [])].map(
                          (slug) => ({ slug, name: slug, isCustom: false, capabilities: null }),
                        ),
                        slashCommands: [],
                        skills: [],
                      },
                    ]
                  : [],
            },
          ),
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

// Another chat's answer joins the turn that is running. Claude can drop it unread, and nothing
// else tells the agent about it.
it.effect.each([
  "Claude cancels it",
  "the Claude process exits",
  "the user stops",
  "the server restarts",
  "a restart continuation carries on",
] as const)("handles news that joined a turn unread when %s", (outcome) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("claude-unread-news");
    const sdkMessages = yield* Queue.unbounded<SDKMessage>();
    const offers: SDKUserMessage[] = [];
    const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
      instanceId: modelSelection.instanceId,
      settings,
      environment: {},
      attachmentsDir: cwd,
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      crypto: yield* Crypto.Crypto,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      queryRunner: {
        allocateSessionId: Effect.succeed(sessionId),
        open: () =>
          Effect.succeed({
            messages: Stream.fromQueue(sdkMessages),
            offer: (message) => Effect.sync(() => void offers.push(message)),
            setModel: () => Effect.void,
            applyFlagSettings: () => Effect.void,
            setPermissionMode: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            stopTask: () => Effect.void,
            interrupt: Queue.shutdown(sdkMessages),
            close: Effect.void,
          }),
        forkSession: () => Effect.die("unused"),
        subagentLaunchToolUseId: () => Effect.succeed(null),
        assertComplete: Effect.void,
      },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:unread-news");
      const newsId = MessageId.make(`${THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX}peer`);
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const newsRuns = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.filter((run) => run.userMessageId === newsId),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:unread-news"),
        title: "Unread news",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("first"),
        text: "Message first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(running);
      const parent = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const unread = yield* watch(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "notification" &&
          event.payload.status === "pending",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("news"),
        threadId,
        messageId: newsId,
        text: "The peer answered",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "The peer answered",
        },
      });
      yield* worker.drain();
      yield* Fiber.join(unread);
      assert.deepEqual(
        offers.map((offer) => offer.priority),
        [undefined, "next"],
      );

      if (outcome === "Claude cancels it" || outcome === "the Claude process exits") {
        const requeued = yield* watch(
          (event) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.userMessageId === newsId,
        );
        if (outcome === "Claude cancels it") {
          const ended = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parent.id &&
              event.payload.status === "waiting",
          );
          yield* Queue.offer(
            sdkMessages,
            frame({
              ...(result(`result-${offers[0]!.uuid}`, false) as object),
              user_message_uuid: offers[0]!.uuid,
            }),
          );
          yield* Queue.offer(
            sdkMessages,
            frame({
              type: "command_lifecycle",
              command_uuid: offers[1]!.uuid,
              state: "cancelled",
              uuid: "cancelled-news",
              session_id: sessionId,
            }),
          );
          yield* Fiber.join(ended);
          yield* worker.drain();
        } else {
          yield* Queue.shutdown(sdkMessages);
        }
        yield* Fiber.join(requeued);
        yield* worker.drain();
        assert.lengthOf(yield* newsRuns, 1);
        assert.lengthOf(
          (yield* orchestrator.getThreadProjection(threadId)).messages.filter(
            (message) => message.id === newsId,
          ),
          1,
        );
        return;
      }

      const now = yield* DateTime.now;
      if (outcome === "the user stops") {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: parent.id,
        });
        yield* (yield* ProjectionStore.ProjectionStoreV2).apply({
          id: EventId.make("stop-before-process-loss"),
          type: "run.updated",
          threadId,
          runId: parent.id,
          occurredAt: now,
          payload: { ...parent, status: "interrupted", completedAt: now },
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.isEmpty(yield* newsRuns);
        return;
      }

      // Recovery cancels the run and leaves the unread news pending.
      const continuing = outcome === "a restart continuation carries on";
      if (continuing) {
        yield* (yield* EffectOutbox.EffectOutboxV2).enqueue([
          {
            id: `effect:restart-continuation:${parent.id}`,
            commandId: CommandId.make("command:runtime-reconcile:startup:unread-news"),
            threadId,
            request: { type: "provider-runtime.continue", sourceRunId: parent.id },
          },
        ]);
      }
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:runtime-reconcile:startup:unread-news"),
        events: [
          {
            id: EventId.make("recovered-run"),
            type: "run.updated",
            threadId,
            runId: parent.id,
            occurredAt: now,
            payload: { ...parent, status: "cancelled", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      if (continuing) {
        const restart = continueRestartedRun({ threadId, sourceRunId: parent.id }).pipe(
          Effect.provide(
            Layer.merge(
              ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                getThreadRecords: orchestrator.getThreadRecords,
                recoverDelegatedTask: orchestrator.recoverDelegatedTask,
                dispatch: orchestrator.dispatch,
              }),
            ),
          ),
        );
        yield* restart;
        yield* restart;
      }
      yield* orchestrator.recoverDelegatedTasks;
      const after = yield* orchestrator.getThreadProjection(threadId);
      const continuations = after.runs.filter(
        (run) => run.restartContinuationOfRunId === parent.id,
      );
      assert.lengthOf(continuations, continuing ? 1 : 0);
      const embedded = after.messages.filter(
        (message) => message.id !== newsId && message.text.includes("The peer answered"),
      );
      assert.equal((yield* newsRuns).length + embedded.length, 1);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "claude-unread-news" },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

// Claude reports every background shell exit to the agent. A killed query can
// disappear silently, or send its final frames in either order before closing.
it.effect.each(["abrupt", "stopped first", "empty first", "empty only", "subagent"] as const)(
  "wakes Claude once when an idle process loses the work it waited for (%s)",
  (signal) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-idle-exit-awaited-task");
        const processes: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
        const offers: SDKUserMessage[] = [];
        const taskId = "b8sleep180";
        const registry = Layer.unwrap(
          Effect.gen(function* () {
            const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
              instanceId: modelSelection.instanceId,
              settings,
              environment: {},
              attachmentsDir: cwd,
              fileSystem: yield* FileSystem.FileSystem,
              path: yield* Path.Path,
              crypto: yield* Crypto.Crypto,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              continuationRequests: {
                offer: () => Effect.die("a stopped shell cannot also start a native wake"),
              },
              queryRunner: {
                allocateSessionId: Effect.succeed(sessionId),
                open: ({ options }) =>
                  Effect.gen(function* () {
                    if (asksForConversation(options)) return conversationIsThere;
                    const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                    processes.push(sdkMessages);
                    return {
                      messages: Stream.fromQueue(sdkMessages),
                      offer: (message: SDKUserMessage) =>
                        Effect.sync(() => void offers.push(message)),
                      setModel: () => Effect.void,
                      applyFlagSettings: () => Effect.void,
                      setPermissionMode: () => Effect.void,
                      backgroundTasks: () => Effect.succeed(false),
                      stopTask: () => Effect.void,
                      interrupt: Effect.void,
                      close: Queue.shutdown(sdkMessages),
                    };
                  }),
                forkSession: () => Effect.die("unused"),
                subagentLaunchToolUseId: () => Effect.succeed(null),
                assertComplete: Effect.void,
              },
            });
            return ProviderAdapterRegistry.layerSingle(adapter);
          }),
        ).pipe(
          Layer.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer, NodeCrypto.layer)),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:idle-exit-awaited-task");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkChild({ startImmediately: true }),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId: ProjectId.make("project:idle-exit-awaited-task"),
            title: "Idle exit",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            threadId,
            messageId: MessageId.make("first"),
            text: "Sleep 180 seconds in the background and wait for it.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
          const firstProcess = processes[0]!;
          const rostered = yield* watch((event) =>
            signal === "subagent"
              ? event.type === "subagent.updated" && event.payload.status === "running"
              : event.type === "provider-thread.updated" &&
                event.payload.pendingBackgroundTasks?.some((task) => task.taskId === taskId) ===
                  true,
          );
          yield* Queue.offer(
            firstProcess,
            frame(
              signal === "subagent"
                ? {
                    type: "system",
                    subtype: "task_started",
                    task_id: taskId,
                    tool_use_id: "toolu-agent",
                    task_type: "local_agent",
                    subagent_type: "general-purpose",
                    is_backgrounded: true,
                    description: "Audit the commits",
                    prompt: "Audit the last five commits.",
                    uuid: "started",
                    session_id: sessionId,
                  }
                : {
                    type: "system",
                    subtype: "background_tasks_changed",
                    tasks: [{ task_id: taskId, task_type: "local_bash", description: "sleep 180" }],
                    uuid: "roster",
                    session_id: sessionId,
                  },
            ),
          );
          yield* Fiber.join(rostered);
          const settled = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              (event.payload.status === "waiting" || event.payload.status === "completed"),
          );
          yield* Queue.offer(firstProcess, result("waiting-on-sleep", false));
          yield* Fiber.join(settled);
          yield* worker.drain();
          const beforeExit = yield* orchestrator.getThreadProjection(threadId);
          const firstRun = beforeExit.runs[0]!;
          if (signal !== "subagent")
            assert.deepEqual(
              beforeExit.providerThreads[0]?.pendingBackgroundTasks?.map((task) => [
                task.taskId,
                task.kind === "command" && task.wakesAgent,
              ]),
              [[taskId, true]],
            );

          const recorded = yield* watch((event) => event.type === "run.background-work-cancelled");
          const woken = yield* watch(
            (event) => event.type === "run.updated" && event.payload.id !== firstRun.id,
          );
          if (signal !== "abrupt" && signal !== "subagent") {
            const notification = frame({
              type: "system",
              subtype: "task_notification",
              task_id: taskId,
              status: "stopped",
              output_file: "",
              summary: "sleep 180",
              uuid: "stopped",
              session_id: sessionId,
            });
            const emptyRoster = frame({
              type: "system",
              subtype: "background_tasks_changed",
              tasks: [],
              uuid: "roster-empty",
              session_id: sessionId,
            });
            const killed = frame({
              type: "system",
              subtype: "task_updated",
              task_id: taskId,
              patch: { status: "killed", end_time: 1 },
              uuid: "killed",
              session_id: sessionId,
            });
            yield* Queue.offerAll(
              firstProcess,
              signal === "empty only"
                ? [emptyRoster]
                : signal === "stopped first"
                  ? [notification, killed, emptyRoster]
                  : [emptyRoster, notification, killed],
            );
          }
          // The CLI exits while the thread is idle, after its last frames; the T3 server keeps running.
          yield* Queue.end(firstProcess);
          yield* Fiber.join(recorded);
          yield* worker.drain();

          const afterExit = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            afterExit.runs
              .find((run) => run.id === firstRun.id)
              ?.restartCancelledBackgroundWork?.map((work) => work.id),
            [taskId],
            "the run must record the awaited task the exited process took with it",
          );
          // Drained effects already dispatched any wake, so a missing one fails here instead of hanging.
          assert.equal(
            afterExit.runs.some((run) => run.id !== firstRun.id),
            true,
            "the agent should resume without a user message",
          );
          yield* Fiber.join(woken);
          yield* worker.drain();
          const afterWake = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(
            afterWake.runs.filter((run) => run.id !== firstRun.id),
            1,
            "the agent must be woken exactly once",
          );
          assert.lengthOf(offers.slice(1), 1);
          assert.include(
            JSON.stringify(offers[1]?.message),
            taskId,
            "the wake must carry a note naming the lost task",
          );
          assert.equal(
            afterWake.messages.filter((message) => message.createdBy === "user").length,
            1,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-idle-exit-awaited-task" },
              registry,
              { runEffectWorker: false, continueThreadsAfterServerUpdate: true },
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
);

// Stop cancels a wake run that waits behind the stopped run. Claude's next wake needs its own.
it.effect.each(["answering", "starting"] as const)(
  "wakes Claude for later background work after Stop cancelled a wake waiting behind a run that was %s",
  (stage) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("claude-wake-after-stop");
      const processes: Array<Queue.Queue<SDKMessage, Cause.Done>> = [];
      // Holds the second message just before it reaches Claude.
      const modelChanging = yield* Deferred.make<void>();
      const modelChanged = yield* Deferred.make<void>();
      const registry = Layer.unwrap(
        Effect.gen(function* () {
          const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
            instanceId: modelSelection.instanceId,
            settings,
            environment: {},
            attachmentsDir: cwd,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            crypto: yield* Crypto.Crypto,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
            queryRunner: {
              allocateSessionId: Effect.succeed(sessionId),
              open: ({ options }) =>
                Effect.gen(function* () {
                  if (asksForConversation(options)) return conversationIsThere;
                  const sdkMessages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                  processes.push(sdkMessages);
                  return {
                    messages: Stream.fromQueue(sdkMessages),
                    offer: () => Effect.void,
                    setModel: () =>
                      Deferred.succeed(modelChanging, undefined).pipe(
                        Effect.andThen(Deferred.await(modelChanged)),
                      ),
                    applyFlagSettings: () => Effect.void,
                    setPermissionMode: () => Effect.void,
                    backgroundTasks: () => Effect.succeed(false),
                    stopTask: () => Effect.void,
                    interrupt: Effect.void,
                    close: Queue.end(sdkMessages),
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
          return ProviderAdapterRegistry.layerSingle(adapter);
        }),
      ).pipe(
        Layer.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:wake-after-stop");
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
        /** The next run after this many. */
        const runAfter = (count: number) =>
          watch((event) => event.type === "run.created" && event.payload.ordinal > count);
        const runStatus = (status: "waiting" | "interrupted") =>
          watch((event) => event.type === "run.updated" && event.payload.status === status);
        const reached = watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        const send = (id: string, model = modelSelection.model) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: `Message ${id}`,
            attachments: [],
            modelSelection: { ...modelSelection, model },
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        const roster = (taskId: string, open: boolean) =>
          frame({
            type: "system",
            subtype: "background_tasks_changed",
            tasks: open ? [{ task_id: taskId, task_type: "local_bash", description: taskId }] : [],
            uuid: `roster-${taskId}-${open}`,
            session_id: sessionId,
          });
        /** Claude starts a command in the background, and its turn ends. */
        const leaveRunning = Effect.fnUntraced(function* (taskId: string) {
          const listed = yield* watch(
            (event) =>
              event.type === "provider-thread.updated" &&
              event.payload.pendingBackgroundTasks?.some((task) => task.taskId === taskId) === true,
          );
          yield* Queue.offer(processes.at(-1)!, roster(taskId, true));
          yield* Fiber.join(listed);
          const settled = yield* runStatus("waiting");
          yield* Queue.offer(processes.at(-1)!, result(`left-${taskId}`, false));
          yield* Fiber.join(settled);
        });
        /** The command ends, and Claude wakes on its own. */
        const wake = (taskId: string) =>
          Queue.offerAll(processes.at(-1)!, [
            frame({
              type: "system",
              subtype: "task_notification",
              task_id: taskId,
              status: "completed",
              output_file: "",
              summary: `${taskId} is done`,
              uuid: `done-${taskId}`,
              session_id: sessionId,
            }),
            roster(taskId, false),
            frame({
              type: "system",
              subtype: "init",
              uuid: `init-${taskId}`,
              session_id: sessionId,
            }),
          ]);

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create"),
          threadId,
          projectId: ProjectId.make("project:wake-after-stop"),
          title: "Wake after Stop",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const first = yield* reached;
        yield* send("first");
        yield* Fiber.join(first);
        yield* leaveRunning("build");
        // The next message is accepted, and the wake begins before that message reaches Claude.
        yield* send("second", "claude-opus-5-5");
        yield* Deferred.await(modelChanging);
        const behind = yield* runAfter(2);
        yield* wake("build");
        yield* Fiber.join(behind);
        if (stage === "answering") {
          const answering = yield* reached;
          yield* Deferred.succeed(modelChanged, undefined);
          yield* Fiber.join(answering);
        }
        const stopped = yield* runStatus("interrupted");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop"),
          threadId,
          stopDelegatedTasks: false,
        });
        yield* Fiber.join(stopped);
        yield* Deferred.succeed(modelChanged, undefined);

        const third = yield* reached;
        yield* send("third");
        yield* Fiber.join(third);
        yield* leaveRunning("tests");
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.length;
        const woken = yield* runAfter(before);
        yield* wake("tests");
        yield* Fiber.join(woken);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, before + 1);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name: "claude-wake-after-stop" }, registry, {
            runContinuationWorker: true,
          }),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          McpProviderSessions.layer,
          NodeServices.layer,
          NodeCrypto.layer,
        ),
      ),
    ),
);
