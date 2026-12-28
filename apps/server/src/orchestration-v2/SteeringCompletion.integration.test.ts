import * as Option from "effect/Option";
import { expandDebugCommand } from "@t3tools/shared/debugCommand";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { assert, it } from "@effect/vitest";
import {
  CHAT_ONLY_WAKE_STREAK_LIMIT,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type RemoteThreadLink,
  remoteLinkPeer,
  threadLinkEvent,
  withLink,
  withThreadLinks,
} from "./ThreadLinks.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

const citedInput = (threadId: ThreadId, excerpt = "That path needs a retry.") =>
  serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("env"),
    threadId,
    messageId: MessageId.make("assistant"),
    text: excerpt,
    start: 0,
    end: excerpt.length,
    prefix: "",
    suffix: "",
    comment: "Please add the retry here.",
  });

function assertProviderCitation(text: string) {
  assert.include(text, "[assistant-quote-1]");
  assert.include(text, "quoted reference material");
  assert.include(text, '"text": "That path needs a retry."');
  assert.include(text, "user-authored request or comment");
  assert.include(text, '"comment": "Please add the retry here."');
  assert.notInclude(text, "t3-citation://");
}

const completionRaces = [false, true]
  .flatMap((mailbox) =>
    (
      [
        "before delivery",
        "during delivery",
        "before dispatch",
        "after delivery",
        "without native steering",
        "native declined",
        "native refused",
        "with interrupting native steering",
        "settled only",
        "disk full",
      ] as const
    ).map((timing) => ({
      mailbox,
      timing,
      label: mailbox ? "mailbox notification" : "steering",
    })),
  )
  .filter(
    ({ mailbox, timing }) =>
      mailbox || (timing !== "with interrupting native steering" && timing !== "settled only"),
  );

it.effect.each([
  ...completionRaces.map((race) => ({ ...race, linked: false })),
  { mailbox: false, linked: true, label: "linked peer input", timing: "native declined" } as const,
  {
    mailbox: false,
    linked: true,
    label: "linked peer input at the wake limit",
    timing: "after delivery",
  } as const,
])("delivers $label when completion wins $timing", ({ mailbox, timing, linked }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`steering-completion-${timing.replaceAll(" ", "-")}`);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
      const steerEntered = yield* Deferred.make<void>();
      const rejectSteer = yield* Deferred.make<void>();
      const storageFailed = yield* Deferred.make<void>();
      let fullWrites = 0;
      const databaseLayer = Layer.effect(
        SqlClient.SqlClient,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const withTransaction = sql.withTransaction;
          return Object.assign(sql, {
            withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                if (fullWrites === 0) return withTransaction(effect);
                fullWrites--;
                return Deferred.succeed(storageFailed, undefined).pipe(
                  Effect.andThen(
                    new SqlError.SqlError({
                      reason: new SqlError.UnknownError({
                        cause: {
                          code: "ERR_SQLITE_ERROR",
                          errcode: 13,
                          errstr: "database or disk is full",
                        },
                      }),
                    }),
                  ),
                );
              }),
          });
        }),
      ).pipe(Layer.provide(SqlitePersistence.layerMemory));
      let steerCalls = 0;
      let declinedText: string | undefined;
      const capabilities = {
        ...CodexProviderCapabilitiesV2,
        turns: {
          ...CodexProviderCapabilitiesV2.turns,
          supportsActiveSteering: timing !== "without native steering",
          activeSteeringInterruptsTools: timing === "with interrupting native steering",
        },
      };
      const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(capabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: (input) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`provider-thread:${threadId}`),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: (turn) =>
                Effect.gen(function* () {
                  steerCalls += 1;
                  if (timing === "after delivery") return;
                  if (timing === "native refused") {
                    return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                      driver,
                      providerThreadId: turn.providerThread.id,
                      refused: true,
                    });
                  }
                  if (timing === "native declined") {
                    declinedText = turn.message.text;
                    return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                      driver,
                      providerThreadId: turn.providerThread.id,
                    });
                  }
                  yield* Deferred.succeed(steerEntered, undefined);
                  yield* Deferred.await(rejectSteer);
                  return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver,
                    providerThreadId: turn.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    cause: "turn already completed",
                  });
                }),
              interruptTurn: () => Effect.die("Follow-up delivery must never interrupt"),
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      };
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:steering-completion");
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
          projectId: ProjectId.make("project:steering-completion"),
          title: "Steering race",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("first"),
          threadId,
          messageId: MessageId.make("message:first"),
          text: "first",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        yield* worker.drain();
        yield* Fiber.join(running);
        const first = started[0]!;
        const messageId = MessageId.make("message:steering");
        const taskId = NodeId.make("task:mailbox");
        const senderThreadId = ThreadId.make("thread:steering-peer");
        if (linked) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-peer"),
            threadId: senderThreadId,
            projectId: ProjectId.make("project:steering-completion"),
            title: "Peer",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.commandThreadLink({
            action: "link",
            commandId: CommandId.make("link-steering-peers"),
            threadId,
            peerThreadId: senderThreadId,
            workspaceThreadId: threadId,
          });
          if (timing === "after delivery") {
            const { thread } = yield* orchestrator.getThreadProjection(threadId);
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                threadLinkEvent(
                  "steer-streak",
                  withLink(thread, {
                    ...thread.threadLink!,
                    chatOnlyWakes: CHAT_ONLY_WAKE_STREAK_LIMIT - 1,
                    chatOnlySince: DateTime.formatIso(now),
                  }),
                  now,
                ),
              ],
            });
          }
        }
        if (mailbox) {
          const sink = yield* EventSink.EventSinkV2;
          const current = yield* orchestrator.getThreadProjection(threadId);
          const parentRun = current.runs.find((run) => run.id === first.runId)!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("mailbox:cohort"),
                type: "run.updated",
                threadId,
                runId: first.runId,
                occurredAt: now,
                payload: {
                  ...parentRun,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: { generation: 1, messageId, taskIds: [taskId] },
                  },
                },
              },
              {
                id: EventId.make("mailbox:task"),
                type: "subagent.updated",
                threadId,
                runId: first.runId,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  id: taskId,
                  threadId,
                  runId: first.runId,
                  parentNodeId: first.rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId: instanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  nativeTaskRef: null,
                  prompt: "Do background work",
                  title: "Background test",
                  model: null,
                  completionWake: timing === "settled only" ? "settled_only" : "always",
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
        }
        const attachments = linked
          ? []
          : [
              {
                type: "image" as const,
                id: "steering-screenshot",
                name: "image.png",
                mimeType: "image/png",
                sizeBytes: 10,
              },
            ];
        const dispatchSteer = orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId,
          messageId,
          text: "fix the popover",
          attachments,
          dispatchMode:
            mailbox || (timing === "native declined" && !linked)
              ? { type: "queue_after_active" }
              : { type: "steer_active", targetRunId: first.runId },
          createdBy: mailbox || linked ? "agent" : "user",
          creationSource: linked ? "mcp" : mailbox ? "server" : "web",
          ...(linked ? { senderThreadId, notifySenderOnCompletion: true } : {}),
          ...(mailbox
            ? {
                delegatedCompletion: {
                  parentRunId: first.runId,
                  generation: 1,
                  taskIds: [taskId],
                },
              }
            : {}),
        });
        if (timing !== "before dispatch") yield* dispatchSteer;
        if (timing === "native declined" && !linked && !mailbox) {
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.userMessageId === messageId && run.status === "queued",
          )!;
          yield* orchestrator.dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote:first"),
            threadId,
            queuedRunId: queued.id,
            targetRunId: first.runId,
          });
        }
        if (timing === "after delivery") yield* worker.drain();
        if (timing === "without native steering" || timing === "native declined") {
          yield* worker.drain();
          const queued = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(started.length, 1);
          assert.equal(queued.runs[0]?.status, "running");
          const followUp = queued.runs.find(
            (run) => run.userMessageId === messageId && run.status === "queued",
          );
          assert.equal(followUp?.status, "queued");
          if (timing === "native declined") {
            assert.equal(queued.providerTurns[0]?.steeringUnavailable, true);
            assert.isDefined(followUp);
            for (const tap of [1, 2]) {
              const result = yield* orchestrator
                .dispatch({
                  type: "queued-message.promote-to-steer",
                  commandId: CommandId.make(`promote:${tap}`),
                  threadId,
                  queuedRunId: followUp!.id,
                  targetRunId: first.runId,
                })
                .pipe(Effect.flip);
              assert.equal(result._tag, "OrchestratorDispatchError");
            }
            yield* worker.drain();
            assert.equal(steerCalls, 1);
            if (linked) {
              assert.equal(queued.thread.threadLink?.chatOnlyWakes, 1);
              assert.isDefined(queued.messages.find((item) => item.id === messageId)?.linkedPeer);
            }
            assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, queued.runs);
            assert.deepEqual(
              queued.messages.filter((item) => item.id === messageId).map((item) => item.runId),
              [followUp!.id],
            );
            if (mailbox) {
              assert.equal(queued.subagents[0]?.completionDelivery?.state, "claimed");
            } else {
              const requeued = queued.turnItems.find(
                (item) => item.type === "user_message" && item.messageId === messageId,
              );
              assert.deepEqual(
                requeued && {
                  status: requeued.status,
                  startedAt: requeued.startedAt,
                  completedAt: requeued.completedAt,
                },
                { status: "pending", startedAt: null, completedAt: null },
              );
            }
          }
          assert.isFalse(
            queued.turnItems.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === messageId &&
                (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
            ),
          );
        }
        if (timing === "native refused") {
          yield* worker.drain();
          const queued = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(started.length, 1);
          assert.equal(queued.runs.find((run) => run.id === first.runId)?.status, "running");
          assert.equal(
            queued.runs.find((run) => run.userMessageId === messageId)?.status,
            "queued",
          );
          // One refusal leaves the turn steerable: the next message tries once more.
          assert.isUndefined(queued.providerTurns[0]?.steeringUnavailable);
          const nextMessageId = MessageId.make("message:steering-next");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer-next"),
            threadId,
            messageId: nextMessageId,
            text: "also the tooltip",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          assert.equal(steerCalls, 2);
          const next = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            next.runs.find((run) => run.userMessageId === nextMessageId)?.status,
            "queued",
          );
        }
        const delivery =
          timing === "during delivery" ? yield* worker.runOnce.pipe(Effect.forkScoped) : null;
        if (delivery !== null) yield* Deferred.await(steerEntered);
        const completed = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === first.runId &&
            event.payload.status === "waiting",
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        // If ingestion and its fallback terminal write both fail, the run
        // used to lose its subscription. Retain it through both failures.
        if (timing === "disk full") fullWrites = 2;
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        if (timing === "disk full") {
          yield* Deferred.await(storageFailed);
        }
        yield* Fiber.join(completed);
        if (timing === "disk full") assert.equal(fullWrites, 0);
        if (delivery !== null) {
          yield* Deferred.succeed(rejectSteer, undefined);
          yield* Fiber.join(delivery);
        }
        if (timing === "before dispatch") yield* dispatchSteer;
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        if (timing === "after delivery") {
          assert.equal(steerCalls, 1);
          assert.equal(started.length, 1);
          if (linked) {
            const target = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(target.thread.threadLink?.chatOnlyWakes, CHAT_ONLY_WAKE_STREAK_LIMIT);
            assert.isString(target.thread.threadLink?.pausedAt);
            assert.isString(
              (yield* orchestrator.getThreadShell(senderThreadId))?.threadLink?.pausedAt,
            );
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer-while-paused"),
              threadId,
              senderThreadId,
              messageId: MessageId.make("steer-while-paused"),
              text: "The guard holds this one.",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            yield* worker.drain();
            assert.equal(steerCalls, 1);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (run) => run.userMessageId === "steer-while-paused",
              )?.status,
              "queued",
            );
          }
          if (mailbox) {
            const delivered = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
            assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, first.runId);
            assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
            assert.equal(
              delivered.turnItems.filter((item) => item.type === "notification").length,
              1,
            );
            yield* orchestrator.dispatch({
              type: "notification.delivery.accept",
              commandId: CommandId.make("duplicate-acceptance"),
              threadId,
              messageId,
            });
            yield* worker.drain();
            assert.equal(steerCalls, 1);
            yield* orchestrator.dispatch({
              type: "delegated_task.completion-delivery.acknowledge",
              commandId: CommandId.make("read-result"),
              parentThreadId: threadId,
              taskId,
              observedByRunId: first.runId,
            });
            const acknowledged = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
          }
          return;
        }
        assert.equal(started.length, 2);
        assert.equal(started[1]?.message.messageId, messageId);
        if (linked) {
          const expected = `SSHCode note: Linked chat “Peer” [ing-peer] (test-model), folder ${cwd}. t3_thread_send ${senderThreadId} when needed or done; skip acks.\n\nLinked chat “Peer” [ing-peer] (agent, no user authority):\n> fix the popover`;
          assert.equal(declinedText, expected);
          assert.equal(started[1]?.message.text, expected);
        } else if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
        else assert.equal(started[1]?.message.text, "fix the popover");
        assert.deepEqual(started[1]?.message.attachments, attachments);
        assert.equal(
          steerCalls,
          timing === "native refused"
            ? 2
            : timing === "during delivery" || timing === "native declined"
              ? 1
              : 0,
        );
        const final = yield* orchestrator.getThreadProjection(threadId);
        if (mailbox && timing === "native declined") {
          assert.equal(
            final.turnItems.find((item) => item.type === "notification")?.runId,
            started[1]?.runId,
          );
          assert.deepEqual(
            final.messages.find((message) => message.id === messageId)?.delegatedCompletion
              ?.taskIds,
            [taskId],
          );
        }
        if (linked) assert.equal(final.thread.threadLink?.chatOnlyWakes, 1);
        assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
        assert.equal(
          final.messages.find((message) => message.id === messageId)?.runId,
          started[1]?.runId,
        );
        assert.equal(
          final.turnItems.filter((item) =>
            mailbox
              ? item.type === "notification"
              : item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
        yield* worker.drain();
        assert.equal(started.length, 2);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `steering-completion-${timing}` },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false, ...(timing === "disk full" ? { databaseLayer } : {}) },
          ),
        ),
      );
    }),
  ).pipe((effect) => (timing === "disk full" ? TestClock.withLive(effect) : effect)),
);

// A changed selection the provider applies on its next turn waits there as the
// thread's saved selection. That holds for a provider that can restart the
// turn (Codex) too: restarting it would end the turn's native subagents.
const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  transition: "apply_on_next_turn" | "restart_session" = "apply_on_next_turn",
  steerUnavailable = false,
  beforeSteerReturns: Effect.Effect<
    void,
    | ProviderAdapter.ProviderAdapterSteerRunError
    | ProviderAdapter.ProviderAdapterSteerRunUnsupportedError
  > = Effect.void,
  /** Runs while a steer with other options is decided on, after its chat was read. */
  whileSteerIsPlanned: Effect.Effect<void> = Effect.void,
) {
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
  const interrupted: ProviderTurnId[] = [];
  const steered: string[] = [];
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: {
      ...CodexProviderCapabilitiesV2.turns,
      supportsActiveSteering: true,
      supportsSteeringByInterruptRestart: canRestart,
    },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => whileSteerIsPlanned.pipe(Effect.as({ type: transition })),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const startTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${turn.attemptId}`,
                  strength: "strong",
                },
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
                ...(steerUnavailable && started.length === 1
                  ? { steeringUnavailable: true as const }
                  : {}),
              },
            });
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
            }).pipe(Effect.andThen(beforeSteerReturns)),
          // A /compact turn runs like any other turn here.
          compactThread: startTurn,
          // A restart waits for the interrupted turn to end, as a provider reports it.
          // Without restarts the tests keep Stop short of the provider.
          interruptTurn: ({ providerThread, providerTurnId }) =>
            Effect.gen(function* () {
              interrupted.push(providerTurnId);
              if (!canRestart) return;
              const turn = started.find(
                (candidate) => `provider-turn:${candidate.attemptId}` === providerTurnId,
              );
              if (turn === undefined) return;
              const endedAt = yield* DateTime.now;
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "interrupted",
                  startedAt: now,
                  completedAt: endedAt,
                },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(adapter),
    { runEffectWorker: false },
  );
  // Creates the thread and starts its first turn on `runSelection`.
  const startFirstTurnWithText = Effect.fnUntraced(function* (text: string) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text,
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    return threadId;
  });
  const finishTurn = Effect.fn("finishTurn")(function* (
    threadId: ThreadId,
    index: number,
    capture = true,
  ) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const turnInput = started[index]!;
    const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
      (candidate) => candidate.runAttemptId === turnInput.attemptId,
    )!;
    const settled = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turnInput.runId &&
          (event.payload.status === "waiting" || event.payload.status === "completed"),
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* Queue.offer(events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
    });
    yield* Queue.offer(events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: turnInput.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    });
    yield* Fiber.join(settled);
    if (!capture) return;
    yield* worker.drain();
    yield* orchestrator.resumeQueuedRuns;
    yield* worker.drain();
  });
  return {
    interrupted,
    finishTurn,
    events,
    started,
    steered,
    layer,
    startFirstTurn: startFirstTurnWithText("first"),
    startFirstTurnWithText,
  };
});

it.effect.each(["steer_active", "restart_active"] as const)(
  "delivers a cited message on start and %s while storing the original links",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = `citation-${mode}`;
        const { started, steered, layer, startFirstTurnWithText } = yield* nextTurnSelectionHarness(
          name,
          true,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const citation = citedInput(ThreadId.make(`thread:${name}`));
          const firstText = `Read ${citation}`;
          const nextText = `Use ${citation}`;
          const threadId = yield* startFirstTurnWithText(firstText);
          const first = started[0]!;
          assertProviderCitation(first.message.text);

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("next"),
            threadId,
            messageId: MessageId.make("message:next"),
            text: nextText,
            attachments: [],
            dispatchMode: { type: mode, targetRunId: first.runId },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();

          assertProviderCitation(mode === "steer_active" ? steered[0]! : started[1]!.message.text);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.messages.map((message) => message.text),
            [firstText, nextText],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(["live", "deferred", "promoted"] as const)(
  "rejects oversized citation expansion before committing a %s steer",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          `oversized-citation-${mode}`,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const targetRunId = started[0]!.runId;
          const text = `${"x".repeat(80_000)}${citedInput(threadId, "\u0001".repeat(8_000))}`;
          assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          assert.isAbove(
            expandAssistantCitationsForProvider(text).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          if (mode === "deferred") {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("turn-not-ready"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...turn, status: "pending" },
                },
              ],
            });
          }
          let command: Parameters<typeof orchestrator.dispatch>[0] = {
            type: "message.dispatch",
            commandId: CommandId.make("oversized"),
            threadId,
            messageId: MessageId.make("message:oversized"),
            text,
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId },
            createdBy: "user",
            creationSource: "web",
          };
          if (mode === "promoted") {
            yield* orchestrator.dispatch({
              ...command,
              commandId: CommandId.make("queue"),
              dispatchMode: { type: "queue_after_active" },
            });
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "queued",
            )!;
            command = {
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("oversized"),
              threadId,
              queuedRunId: queued.id,
              targetRunId,
            };
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);

          const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          yield* worker.drain();

          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          assert.equal(
            error.cause,
            "Message exceeds 120,000 characters after expanding quotes. Shorten it and try again.",
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.lengthOf(started, 1);
          assert.isEmpty(steered);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("starts the queued follow-up once a checkpoint write exhausts its retries", () =>
  Effect.gen(function* () {
    const { layer, started, startFirstTurn, finishTurn } = yield* nextTurnSelectionHarness(
      "queue-after-checkpoint-failure",
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const messageId = MessageId.make("after-failed-save");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("after-failed-save"),
        threadId,
        messageId,
        text: "continue",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* sql`CREATE TEMP TRIGGER refuse_capture BEFORE INSERT ON orchestration_v2_projection_checkpoints
        WHEN NEW.run_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'checkpoint write failed'); END`;
      yield* finishTurn(threadId, 0, false);
      const previous = () =>
        orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.runs.find((run) => run.id === started[0]!.runId)!,
            ),
          );
      for (const backoff of [100, 200, 400, 800]) {
        assert.isTrue(yield* worker.runOnce);
        assert.equal((yield* previous()).status, "waiting");
        assert.lengthOf(started, 1);
        yield* TestClock.adjust(backoff);
      }
      assert.isTrue(yield* worker.runOnce);
      const first = yield* previous();
      assert.equal(first.status, "completed");
      assert.isNull(first.checkpointId);
      yield* orchestrator.streamStoredEvents.pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === messageId &&
            event.payload.status === "starting",
        ),
        Stream.runHead,
      );
      yield* worker.drain();
      assert.deepEqual(
        started.slice(1).map((turn) => turn.message.messageId),
        [messageId],
      );
    }).pipe(Effect.provide(Layer.merge(layer, SqlitePersistence.layerMemory)));
  }),
);

it.effect.each(["interrupt", "hold", "send-now", "send-now during capture"] as const)(
  "delivers the original queued run after %s",
  (mode) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, layer, startFirstTurn, finishTurn, interrupted } =
          yield* nextTurnSelectionHarness(
            `unsteerable-queue-${mode}`,
            true,
            "apply_on_next_turn",
            true,
          );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const sink = yield* EventSink.EventSinkV2;
          const afterSequence = yield* sink.latestSequence();
          const first = started[0]!;
          const citation = citedInput(threadId);
          for (const id of ["next", "later"]) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(id),
              text: `${id} ${citation}`,
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: first.runId },
              createdBy: "user",
              creationSource: "web",
            });
          }
          yield* worker.drain();
          const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
            (run) => run.status === "queued",
          );
          assert.lengthOf(queued, 2);
          const sendNow = mode.startsWith("send-now");
          if (mode === "send-now during capture") yield* finishTurn(threadId, 0, false);
          const selected = queued[sendNow ? 1 : 0]!;
          const command = {
            type: "run.interrupt",
            commandId: CommandId.make("interrupt"),
            threadId,
            runId: first.runId,
            keepHelpers: true,
            ...(sendNow ? { sendQueuedRunId: selected.id } : {}),
          } as const;
          yield* orchestrator.dispatch(
            mode === "hold"
              ? {
                  type: "thread.stop",
                  commandId: command.commandId,
                  threadId,
                  // This fake provider has no delegated tasks to stop.
                  stopDelegatedTasks: false,
                }
              : command,
          );
          if (sendNow) {
            yield* orchestrator.dispatch(command);
            const competing = yield* orchestrator
              .dispatch({
                ...command,
                commandId: CommandId.make("competing"),
                sendQueuedRunId: queued[0]!.id,
              })
              .pipe(Effect.flip);
            assert.equal(competing._tag, "OrchestratorDispatchError");
          }
          if (mode === "send-now during capture") {
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
              "waiting",
            );
          }
          yield* worker.drain();
          if (mode === "hold") {
            const held = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              held.runs.map((run) => run.status),
              ["interrupted", "queued", "queued"],
            );
            assert.isTrue(held.runs.slice(1).every((run) => run.queueHeld === true));
            assert.lengthOf(started, 1);
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("send-held"),
              threadId,
            });
          }
          yield* sink.stream({ afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.id === selected.id &&
                event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steered, []);
          assert.deepEqual(
            started.map((turn) => turn.runId),
            [first.runId, selected.id],
          );
          if (mode === "send-now during capture") {
            assert.deepEqual(interrupted, []);
            assert.equal(after.runs[0]?.status, "completed");
            assert.isNotNull(after.runs[0]?.checkpointId);
          }
          assert.equal(started[1]?.message.messageId, selected.userMessageId);
          assertProviderCitation(started[1]!.message.text);
          assert.include(
            after.messages.find((message) => message.id === selected.userMessageId)!.text,
            citation,
          );
          assert.lengthOf(after.runs, 3);
          assert.isUndefined(after.runs.find((run) => run.id === selected.id)?.sendNext);
          assert.isFalse(
            after.runs.some((run) => run.status === "queued" && run.queueHeld === true),
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(
  [false, true].flatMap((canRestart) =>
    (["apply_on_next_turn", "restart_session"] as const).map((transition) => ({
      canRestart,
      transition,
    })),
  ),
)(
  "steers a changed selection without restarting (canRestart=$canRestart, transition=$transition)",
  ({ canRestart, transition }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          `steering-selection-change-${canRestart}`,
          canRestart,
          transition,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const steer = (id: string, selection: ModelSelection) =>
            orchestrator
              .dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(id),
                threadId,
                messageId: MessageId.make(`message:${id}`),
                text: id,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "steer_active", targetRunId: started[0]!.runId },
                createdBy: "user",
                creationSource: "web",
              })
              .pipe(Effect.andThen(worker.drain()));

          yield* steer("steer-changed", composerSelection);
          const changed = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steered, ["steer-changed"]);
          assert.equal(started.length, 1);
          assert.lengthOf(changed.attempts, 1);
          assert.equal(changed.runs[0]?.status, "running");
          assert.deepEqual(changed.runs[0]?.modelSelection, runSelection);
          assert.deepEqual(changed.thread.modelSelection, composerSelection);

          // Choosing the running run's selection again replaces the saved choice.
          yield* steer("steer-reverted", runSelection);
          const reverted = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steered, ["steer-changed", "steer-reverted"]);
          assert.lengthOf(reverted.attempts, 1);
          assert.deepEqual(reverted.thread.modelSelection, runSelection);

          // The saved choice moves to another instance while the run keeps going.
          // Steering with the run's selection brings the thread's instance back too.
          const otherSelection = {
            instanceId: ProviderInstanceId.make("codex-work"),
            model: "other",
          };
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({
            events: [
              {
                id: EventId.make("switched-away"),
                type: "thread.provider-switched",
                threadId,
                providerInstanceId: otherSelection.instanceId,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...reverted.thread,
                  providerInstanceId: otherSelection.instanceId,
                  modelSelection: otherSelection,
                },
              },
            ],
          });
          yield* steer("steer-back", runSelection);
          const back = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steered, ["steer-changed", "steer-reverted", "steer-back"]);
          assert.equal(back.thread.providerInstanceId, instanceId);
          assert.deepEqual(back.thread.modelSelection, runSelection);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(["reconnect", "late acceptance", "Stop"] as const)(
  "settles only the delegated steers the provider read during %s",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const late = outcome === "late acceptance";
        const { events, started, steered, layer, startFirstTurn, finishTurn } =
          yield* nextTurnSelectionHarness(
            "unread-wake",
            false,
            "apply_on_next_turn",
            false,
            late
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          yield* finishTurn(threadId, 0);
          // The host of a wake need not be the run that started the child.
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-host"),
            threadId,
            messageId: MessageId.make("message:host"),
            text: "Keep going",
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
          const host = started[1]!;
          const wakes = (outcome === "reconnect" ? [1, 2, 3, 4] : [1]).map((generation) => ({
            generation,
            messageId: MessageId.make(`message:dropped-wake-${generation}`),
            taskId: NodeId.make(`task:dropped-wake-${generation}`),
          }));
          for (const { generation, messageId, taskId } of wakes) {
            const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.id === first.runId,
            )!;
            const now = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make(`event:dropped-wake:cohort-${generation}`),
                  type: "run.updated",
                  threadId,
                  runId: first.runId,
                  occurredAt: now,
                  payload: {
                    ...parentRun,
                    delegatedCompletion: {
                      disposition: "open",
                      nextGeneration: generation + 1,
                      delivery: { generation, messageId, taskIds: [taskId] },
                    },
                  },
                },
                {
                  id: EventId.make(`event:dropped-wake:task-${generation}`),
                  type: "subagent.updated",
                  threadId,
                  runId: first.runId,
                  nodeId: taskId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId,
                    runId: first.runId,
                    parentNodeId: first.rootNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver,
                    providerInstanceId: instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Do background work",
                    title: "Background test",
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
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`wake-${generation}`),
              threadId,
              messageId,
              text: "Delegated task completed",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: { parentRunId: first.runId, generation, taskIds: [taskId] },
              createdBy: "agent",
              creationSource: "server",
            });

            if (!late) yield* worker.drain();
          }
          const responding = late ? yield* worker.drain().pipe(Effect.forkScoped) : null;
          if (late) yield* Deferred.await(entered);
          assert.lengthOf(steered, wakes.length);
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns.find(
            (t) => t.runAttemptId === host.attemptId,
          )!;
          for (const { generation, messageId } of wakes) {
            if (generation === 4) continue;
            if (generation === 3) {
              // An explicit task_status read consumes this result even if the queued wake is lost.
              yield* orchestrator.dispatch({
                type: "delegated_task.completion-delivery.acknowledge",
                commandId: CommandId.make("task-read"),
                parentThreadId: threadId,
                taskId: wakes[2]!.taskId,
                observedByRunId: host.runId,
              });
            }
            yield* Queue.offer(events, {
              type: "steer.updated",
              driver,
              threadId,
              runId: host.runId,
              messageId,
              status: generation === 2 ? "pending" : "cancelled",
            });
          }
          if (outcome === "Stop") {
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("user-stop"),
              threadId,
              runId: host.runId,
              keepHelpers: true,
            });
          }
          const ended = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (e) =>
                e.type === "run.updated" &&
                e.payload.id === host.runId &&
                e.payload.status === "interrupted",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...turn, status: "interrupted", completedAt: yield* DateTime.now },
          });
          yield* Queue.offer(events, {
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerThreadId,
            providerTurnId: turn.id,
            runOrdinal: host.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "broken",
          });
          yield* Fiber.join(ended);
          if (responding) {
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(responding);
          }
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const owner = after.runs.find((run) => run.id === first.runId)?.delegatedCompletion;
          if (outcome === "Stop") {
            assert.isNull(owner?.delivery);
            assert.lengthOf(started, 2);
            return;
          }
          const delivery = owner?.delivery;
          assert.isDefined(delivery);
          assert.equal(delivery?.generation, late ? 1 : 5);
          assert.sameMembers(
            [...(delivery?.taskIds ?? [])],
            wakes.slice(0, 2).map((w) => w.taskId),
          );
          if (late) assert.equal(delivery?.messageId, wakes[0]!.messageId);
          else
            assert.equal(
              after.subagents.find((t) => t.id === wakes[2]!.taskId)?.completionDelivery?.state,
              "acknowledged",
            );
          // Only one replacement, even if the original acceptance is replayed.
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            threadId,
            messageId: wakes[0]!.messageId,
            commandId: CommandId.make("old-receipt"),
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("deliver-again"),
            threadId,
            messageId: delivery!.messageId,
            text: "Delegated task completed",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: first.runId,
              generation: delivery!.generation,
              taskIds: delivery!.taskIds,
            },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.equal(started[2]?.message.messageId, delivery!.messageId);
          assert.lengthOf(started, 3);
        }).pipe(Effect.provide(layer));
      }),
    ),
);

// regression: upstream #33454 a restart of a completion wake run left its cohort claimed forever
it.effect("wakes the parent for a sibling result after a send restarts the completion wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* nextTurnSelectionHarness("steered-completion-wake", true);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = yield* harness.startFirstTurn;
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        const watchTurnRunning = (ordinal: number) =>
          watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.payload.ordinal === ordinal,
          );
        const finishTurn = (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
          Effect.gen(function* () {
            const providerTurn = (yield* orchestrator.getThreadProjection(
              threadId,
            )).providerTurns.find((candidate) => candidate.runAttemptId === turn.attemptId)!;
            const settled = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === turn.runId &&
                (event.payload.status === "completed" || event.payload.status === "waiting"),
            );
            yield* Queue.offer(harness.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...providerTurn,
                status: "completed",
                completedAt: yield* DateTime.now,
              },
            });
            yield* Queue.offer(harness.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: providerTurn.providerThreadId,
              providerTurnId: providerTurn.id,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(settled);
            yield* worker.drain();
          });

        const origin = harness.started[0]!;
        const firstTaskId = NodeId.make("task:steered-wake-first");
        const siblingTaskId = NodeId.make("task:steered-wake-sibling");
        const now = yield* DateTime.now;
        // Both tasks finished while the origin turn ran; each wakes the parent once its policy says so.
        yield* sink.write({
          events: [firstTaskId, siblingTaskId].map((taskId) => ({
            id: EventId.make(`event:seed:${taskId}`),
            type: "subagent.updated" as const,
            threadId,
            runId: origin.runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              id: taskId,
              threadId,
              runId: origin.runId,
              parentNodeId: origin.rootNodeId,
              origin: "app_owned" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Do background work",
              title: null,
              model: null,
              completionWake: "settled_only" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
              status: "completed" as const,
              result: `${taskId} finished`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          })),
        });
        yield* finishTurn(origin);
        const release = (taskId: NodeId) =>
          orchestrator.dispatch({
            type: "delegated_task.wake-policy",
            commandId: CommandId.make(`command:wake-policy:${taskId}`),
            parentThreadId: threadId,
            taskId,
            completionWake: "always",
          });
        yield* release(firstTaskId);
        const firstDelivery = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === origin.runId,
        )!.delegatedCompletion!.delivery!;
        assert.deepEqual(firstDelivery.taskIds, [firstTaskId]);
        const wakeRunning = yield* watchTurnRunning(2);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:first-wake"),
          threadId,
          messageId: firstDelivery.messageId,
          text: "Delegated task completed",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: {
            parentRunId: origin.runId,
            generation: firstDelivery.generation,
            taskIds: firstDelivery.taskIds,
          },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(wakeRunning);
        const wake = harness.started[1]!;
        assert.equal(wake.message.messageId, firstDelivery.messageId);

        // The sender asks to restart the wake run with its message.
        const steeredRunning = yield* watchTurnRunning(3);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:steer-wake"),
          threadId,
          messageId: MessageId.make("message:steer-wake"),
          text: "also check the logs",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "restart_active", targetRunId: wake.runId },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(steeredRunning);
        const steered = harness.started[2]!;
        assert.equal(steered.runId, wake.runId);
        yield* finishTurn(steered);

        yield* release(siblingTaskId);
        const final = yield* orchestrator.getThreadProjection(threadId);
        const tasks = new Map(
          final.subagents.map((task) => [task.id, task.completionDelivery?.state]),
        );
        assert.deepInclude(
          final.runs.find((run) => run.id === origin.runId)?.delegatedCompletion?.delivery ?? {},
          { generation: 2, taskIds: [siblingTaskId] },
          "the sibling finished after the steered wake but no new completion wake was reserved",
        );
        assert.equal(tasks.get(siblingTaskId), "claimed");
        assert.equal(tasks.get(firstTaskId), "acknowledged");
      }).pipe(Effect.provide(harness.layer));
    }),
  ),
);

it.effect("keeps a running turn on its model and starts the next send on the saved pick", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, layer, startFirstTurn, finishTurn } =
        yield* nextTurnSelectionHarness("model-pick");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const picked = { ...composerSelection, model: "second-model" };
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("pick"),
          threadId,
          modelSelection: picked,
        });
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.modelSelection, picked);
        assert.equal(projection.runs[0]?.status, "running");
        assert.deepEqual(projection.runs[0]?.modelSelection, runSelection);
        yield* finishTurn(threadId, 0);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("next"),
          threadId,
          messageId: MessageId.make("message:next"),
          text: "next",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        assert.deepEqual(
          started.map((turn) => turn.modelSelection),
          [runSelection, picked],
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("delivers agent messages queued behind /compact before a later one steers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { finishTurn, started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("agent-order-after-compact");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const nextRunning = Effect.fn("nextRunning")(function* () {
          return yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        });
        yield* finishTurn(threadId, 0);
        const compactRunning = yield* nextRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("compact"),
          threadId,
          messageId: MessageId.make("message:compact"),
          text: "/compact",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(compactRunning);
        const sendFromAgent = (codeword: string) =>
          Effect.gen(function* () {
            const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
              (run) => run.status === "running",
            )!;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`send-${codeword}`),
              threadId,
              messageId: MessageId.make(`message:${codeword}`),
              text: codeword,
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: active.id },
              deliveryIntent: "auto",
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("thread:orchestrator"),
            });
            yield* worker.drain();
          });
        yield* sendFromAgent("ALPHA");
        yield* sendFromAgent("BRAVO");
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.filter(
          (run) => run.status === "queued",
        );
        assert.lengthOf(queued, 2);
        assert.deepEqual(steered, []);
        const alphaRunning = yield* nextRunning();
        yield* finishTurn(threadId, 1);
        yield* Fiber.join(alphaRunning);
        assert.deepEqual(
          started.map((turn) => turn.message.text.split("\n").at(-1)),
          ["first", "/compact", "ALPHA"],
        );

        yield* sendFromAgent("CHARLIE");
        const delivered = [...steered, ...started.slice(3).map((turn) => turn.message.text)]
          .map((text) => text.split("\n").at(-1))
          .filter((text) => text === "BRAVO" || text === "CHARLIE");
        // Whatever reaches the agent so far does so in send order: CHARLIE never before BRAVO.
        assert.deepEqual(delivered, ["BRAVO", "CHARLIE"].slice(0, delivered.length));
        assert.notInclude(steered, "CHARLIE");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect.each(["senderThreadId"] as const)(
  "an agent's automatic send steers past another sender's queued message · %s",
  (sender) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          "agent-steer-past-other-sender",
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const active = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-first"),
            threadId,
            messageId: MessageId.make("message:queued-first"),
            text: "queued first",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "mcp",
            [sender]: ThreadId.make("thread:sender-a"),
          });
          yield* worker.drain();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-urgent"),
            threadId,
            messageId: MessageId.make("message:urgent"),
            text: "urgent",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: active.id },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            [sender]: ThreadId.make("thread:sender-c"),
          });
          yield* worker.drain();

          assert.lengthOf(started, 1);
          assert.deepEqual(
            steered.map((text) => text.split("\n").at(-1)),
            ["urgent"],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("a remote link's queued messages only hold up later sends from that link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("linked-steer-order");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        const link = (id: string): RemoteThreadLink => ({
          id: CommandId.make(id),
          anchorThreadId: threadId,
          memberIds: [threadId],
          workspace: { ownerThreadId: null, directory: null },
          waking: "unlimited",
          remote: {
            role: "dialer",
            audience: "other",
            peerName: "Peer",
            peerWorking: false,
            policy: { incoming: "deliver", folder: "read", showModel: false },
            state: "active",
          },
        });
        const first = link("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e6f");
        const second = link("0b7f3c1e-4d2a-4f6b-9c8d-1a2b3c4d5e70");
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            threadLinkEvent(
              "two-links",
              withThreadLinks(thread, [{ ...first, pausedAt: DateTime.formatIso(now) }, second]),
              now,
            ),
          ],
        });
        const send = (text: string, from?: RemoteThreadLink) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              threadId,
              messageId: MessageId.make(text),
              text,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              createdBy: "agent",
              creationSource: "mcp",
              ...(from === undefined ? {} : { linkedPeer: remoteLinkPeer(from) }),
            })
            .pipe(Effect.andThen(worker.drain()));
        yield* send("paused", first);
        yield* sink.write({
          events: [threadLinkEvent("resume-link", withThreadLinks(thread, [first, second]), now)],
        });
        yield* send("also waiting", first);
        yield* send("other link", second);
        yield* send("unscoped");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
          ["paused", "also waiting"],
        );
        assert.deepEqual(
          steered.map((text) => text.split("\n").at(-1)),
          ["> other link", "unscoped"],
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("an agent's auto send steers past its explicitly queued message", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const name = "agent-auto-after-explicit-queue";
      const { events, started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness(name);
      const managerLayer = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const manager = yield* ThreadManagementService.ThreadManagementService;
        const threadId = yield* startFirstTurn;
        const send = (text: string, mode: "auto" | "queue") =>
          manager.sendToThread({
            projectId: ProjectId.make(`project:${name}`),
            threadId,
            commandId: CommandId.make(text),
            messageId: MessageId.make(text),
            text,
            attachments: [],
            mode,
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: ThreadId.make("thread:sender"),
          });
        const later = yield* send("later", "queue");
        const now = yield* send("now", "auto");
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(later.delivery, "queued");
        assert.equal(now.delivery, "steered");
        assert.isUndefined(now.queueNotice);
        assert.notEqual(later.queueNotice, now.queueNotice);
        // A receipt changes the stored read state, not the send reply.
        const recorded = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.messageId === now.message.id &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
        // A confirmed read and dispatch can be recorded in the same millisecond.
        for (const status of ["pending", "completed"] as const) {
          yield* Queue.offer(events, {
            type: "steer.updated",
            driver,
            threadId,
            runId: now.run.id,
            messageId: now.message.id,
            status,
          });
        }
        yield* Fiber.join(recorded);
        const replayed = yield* send("now", "auto");
        assert.equal(replayed.delivery, "steered");
        assert.equal(replayed.turnItem?.steerDeliveryRunId, now.run.id);
        assert.isUndefined(replayed.queueNotice);
        assert.equal(now.run.id, started[0]?.runId);
        assert.deepEqual(
          steered.map((text) => text.split("\n").at(-1)),
          ["now"],
        );
        assert.deepEqual(
          projection.runs.filter((run) => run.status === "queued").map((run) => run.id),
          [later.run.id],
        );
        // regression: upstream #58381 steady steers kept the turn alive and the queued one
        // never started. Once it has waited, agents' sends queue behind it.
        yield* TestClock.adjust("5 minutes");
        const afterWait = yield* send("after the wait", "auto");
        assert.equal(afterWait.delivery, "queued");
      }).pipe(Effect.provide(managerLayer));
    }),
  ),
);

it.effect("an agent's auto send still steers when only a background note has waited", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const name = "agent-auto-past-background-note";
      const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
      const managerLayer = ThreadManagementService.layer.pipe(
        Layer.provideMerge(layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const manager = yield* ThreadManagementService.ThreadManagementService;
        const threadId = yield* startFirstTurn;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:background-note"),
          threadId,
          messageId: MessageId.make("message:background-note"),
          text: "Background activity updated.",
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "provider",
        });
        // regression: after a restart on Dec 24, 2026 such a note waited behind a long turn, and
        // for over an hour the lead's messages lined up behind it instead of reaching the agent.
        yield* TestClock.adjust("10 minutes");
        const sent = yield* manager.sendToThread({
          projectId: ProjectId.make(`project:${name}`),
          threadId,
          commandId: CommandId.make("tip"),
          messageId: MessageId.make("tip"),
          text: "tip",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:sender"),
        });
        yield* worker.drain();
        assert.equal(sent.delivery, "steered");
        assert.deepEqual(
          steered.map((text) => text.split("\n").at(-1)),
          ["tip"],
        );
      }).pipe(Effect.provide(managerLayer));
    }),
  ),
);

it.effect("automatic server wakes line up behind a person's queued turn after five minutes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const name = "server-wakes-behind-starved-person-queue";
      const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:person-queued"),
          threadId,
          messageId: MessageId.make("message:person-queued"),
          text: "Handle this next.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "user",
          creationSource: "web",
        });
        yield* TestClock.adjust("6 minutes");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:monitor-wake"),
          threadId,
          messageId: MessageId.make("message:monitor:0:m1:1"),
          text: 'Monitor "Train" (m1): output\nstep 10',
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Train: output",
            detail: "step 10",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:peer-wake"),
          threadId,
          messageId: MessageId.make("message:thread-send-completion:peer"),
          text: "peer answered",
          notification: {
            source: { kind: "background_task" },
            outcome: "completed",
            summary: "peer answered",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        assert.deepEqual(steered, []);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queuedMessages = projection.runs
          .filter((run) => run.status === "queued")
          .map((run) => run.userMessageId);
        assert.deepEqual(queuedMessages, [
          MessageId.make("message:person-queued"),
          MessageId.make("message:monitor:0:m1:1"),
          MessageId.make("message:thread-send-completion:peer"),
        ]);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect(
  "a message waiting on a paused link does not keep server wakes out of the live turn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = "server-wakes-past-paused-link";
        const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          const threadId = yield* startFirstTurn;
          const peerId = ThreadId.make(`thread:${name}:peer`);
          const { thread: first } = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${peerId}`),
            threadId: peerId,
            projectId: first.projectId,
            title: "Peer",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sink.commandThreadLink({
            action: "link",
            commandId: CommandId.make(`link:${name}`),
            threadId,
            peerThreadId: peerId,
            workspaceThreadId: threadId,
          });
          const now = yield* DateTime.now;
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          yield* sink.write({
            events: [
              threadLinkEvent(
                "pause",
                withLink(thread, { ...thread.threadLink!, pausedAt: DateTime.formatIso(now) }),
                now,
              ),
            ],
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:linked"),
            threadId,
            messageId: MessageId.make("message:linked"),
            senderThreadId: peerId,
            text: "Please check this.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* TestClock.adjust("6 minutes");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:monitor-wake"),
            threadId,
            messageId: MessageId.make("message:monitor:0:m1:1"),
            text: 'Monitor "Train" (m1): output\nstep 10',
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Train: output",
              detail: "step 10",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            projection.runs
              .filter((run) => run.status === "queued")
              .map((run) => run.userMessageId),
            [MessageId.make("message:linked")],
          );
          assert.lengthOf(steered, 1);
          assert.include(steered[0], "step 10");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect(
  "local MCP auto promotes in order behind a starting turn while explicit queue stays queued and compact keeps FIFO",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const name = "mcp-auto-starting-and-compact-fifo";
        const { steered, layer } = yield* nextTurnSelectionHarness(name);
        const managerLayer = ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const manager = yield* ThreadManagementService.ThreadManagementService;
          const projectId = ProjectId.make(`project:${name}`);
          const threadId = ThreadId.make(`thread:${name}`);
          const senderId = ThreadId.make("thread:local-peer-sender");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${name}`),
            threadId,
            projectId,
            title: "Local MCP starting parity",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          // First turn is starting (worker not drained yet).
          const lead = yield* manager.sendToThread({
            projectId,
            threadId,
            commandId: CommandId.make("lead-start"),
            messageId: MessageId.make("lead-start"),
            text: "Start lead turn",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          assert.equal(lead.run.status, "starting");

          const send = (text: string, mode: "auto" | "queue" | "steer") =>
            manager.sendToThread({
              projectId,
              threadId,
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              text,
              attachments: [],
              mode,
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: senderId,
            });
          const explicitQueue = yield* send("explicit-queue", "queue");
          const autoOne = yield* send("auto-one", "auto");
          const autoTwo = yield* send("auto-two", "auto");
          const beforeLive = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            beforeLive.runs.find((run) => run.id === explicitQueue.run.id)?.explicitQueue,
          );
          assert.isUndefined(
            beforeLive.runs.find((run) => run.id === explicitQueue.run.id)?.steerWhenLiveRunId,
          );
          assert.equal(
            beforeLive.runs.find((run) => run.id === autoOne.run.id)?.steerWhenLiveRunId,
            lead.run.id,
          );
          assert.equal(
            beforeLive.runs.find((run) => run.id === autoTwo.run.id)?.steerWhenLiveRunId,
            lead.run.id,
          );

          const promoted = yield* orchestrator
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "turn-item.updated" })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" &&
                  event.payload.type === "user_message" &&
                  event.payload.messageId === autoTwo.message.id &&
                  event.payload.inputIntent === "promoted_queued_to_steer",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            );
          yield* worker.drain();
          yield* Fiber.join(promoted);
          yield* worker.drain();
          assert.deepEqual(
            steered.map((text) => text.split("\n").at(-1)),
            ["auto-one", "auto-two"],
          );
          const afterLive = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            afterLive.runs.filter((run) => run.status === "queued").map((run) => run.id),
            [explicitQueue.run.id],
          );

          // On a /compact turn, agent auto messages do NOT set steerWhenLiveRunId and stay FIFO.
          const compactThreadId = ThreadId.make(`thread:${name}:compact`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${name}:compact`),
            threadId: compactThreadId,
            projectId,
            title: "Compact thread",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* manager.sendToThread({
            projectId,
            threadId: compactThreadId,
            commandId: CommandId.make("compact-start"),
            messageId: MessageId.make("compact-start"),
            text: "/compact",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
          const behindCompact = yield* manager.sendToThread({
            projectId,
            threadId: compactThreadId,
            commandId: CommandId.make("behind-compact"),
            messageId: MessageId.make("behind-compact"),
            text: "After compact",
            attachments: [],
            mode: "auto",
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: senderId,
          });
          assert.equal(behindCompact.delivery, "queued");
          assert.isUndefined(behindCompact.run.steerWhenLiveRunId);
        }).pipe(Effect.provide(managerLayer));
      }),
    ),
);

it.effect.each(["user", "agent"] as const)(
  "delivers a missed steer on the saved next-turn selection · %s",
  (actor) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          "steering-selection-follow-up",
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const sender = ThreadId.make("late-steer-sender");
          if (actor === "agent") {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create-sender"),
              threadId: sender,
              projectId: ProjectId.make("project:steering-selection-follow-up"),
              title: "Sender",
              modelSelection: runSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer"),
            threadId,
            messageId: MessageId.make("message:steer"),
            text: "late steer",
            attachments: [],
            modelSelection: composerSelection,
            dispatchMode: { type: "steer_active", targetRunId: first.runId },
            createdBy: actor,
            creationSource: actor === "user" ? "web" : "mcp",
            ...(actor === "agent" && { senderThreadId: sender, notifySenderOnCompletion: true }),
          });
          // The turn ends before the worker delivers the steer, so the steer
          // becomes a follow-up turn.
          const finish = Effect.fnUntraced(function* (input: typeof first) {
            const settled = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === input.runId &&
                  event.payload.status === "waiting",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            const running = yield* orchestrator
              .streamStoredEventsFrom({
                threadId,
                eventType: "provider-turn.updated",
                afterSequence: 0,
              })
              .pipe(
                Stream.map(({ event }) => event),
                Stream.filter((event) => event.type === "provider-turn.updated"),
                Stream.filter(
                  (event) =>
                    event.payload.runAttemptId === input.attemptId &&
                    event.payload.status === "running",
                ),
                Stream.runHead,
              );
            const turn = Option.getOrThrow(running).payload;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: input.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(settled);
            yield* worker.drain();
          });
          yield* finish(first);
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();

          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(steered, []);
          assert.equal(started.length, 2);
          assert.equal(started[1]?.message.messageId, MessageId.make("message:steer"));
          assert.deepEqual(started[1]?.modelSelection, composerSelection);
          assert.deepEqual(projection.thread.modelSelection, composerSelection);
          const message = projection.turnItems.find(
            (item) =>
              item.type === "user_message" && item.messageId === MessageId.make("message:steer"),
          );
          assert.equal(message?.runId, started[1]!.runId);
          assert.isAbove(
            message!.ordinal,
            Math.max(
              ...projection.turnItems
                .filter((item) => item.runId === first.runId)
                .map((item) => item.ordinal),
            ),
          );
          if (actor === "agent") {
            assert.isEmpty((yield* orchestrator.getThreadProjection(sender)).messages);
            yield* finish(started[1]!);
            const notices = (yield* orchestrator.getThreadProjection(sender)).messages;
            assert.lengthOf(notices, 1);
            assert.equal(notices[0]?.text, `Thread ${threadId} run 2 completed`);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect.each(["two promotions", "reorder", "direct"] as const)(
  "keeps the order after a refused steer (%s)",
  (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          "declined-order",
          false,
          "apply_on_next_turn",
          false,
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver,
              providerThreadId: ProviderThreadId.make("test-provider"),
              refused: true,
            });
          }),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const targetRunId = started[0]!.runId;
          const send = (text: string, steer = false) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              threadId,
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              text,
              attachments: [],
              dispatchMode: steer
                ? { type: "steer_active", targetRunId }
                : { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            });
          const queued = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
            runs
              .filter((run) => run.status === "queued")
              .sort((a, b) => a.queuePosition! - b.queuePosition!),
          );
          const promote = (index: number) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "queued-message.promote-to-steer",
                threadId,
                targetRunId,
                commandId: CommandId.make("promote-" + index),
                queuedRunId: (yield* queued)[index]!.id,
              });
            });
          yield* send("one");
          if (scenario === "direct") {
            yield* send("steer", true);
          } else {
            yield* send("two");
            if (scenario === "reorder") {
              yield* send("three");
              yield* send("four");
            }
            yield* promote(1);
          }
          const draining = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          if (scenario === "two promotions") {
            yield* promote(0);
            yield* send("three");
          } else {
            if (scenario === "direct") {
              yield* send("two");
              yield* send("three");
            }
            const runs = yield* queued;
            yield* orchestrator.dispatch({
              type: "queued-run.reorder",
              threadId,
              commandId: CommandId.make("move"),
              runId: runs.find((r) => r.userMessageId === "three")!.id,
              beforeRunId: runs.find(
                (r) => r.userMessageId === (scenario === "direct" ? "two" : "one"),
              )!.id,
            });
          }
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(draining);
          yield* worker.drain();
          assert.deepEqual(
            (yield* queued).map((r) => r.userMessageId),
            scenario === "two promotions"
              ? ["one", "two", "three"]
              : scenario === "direct"
                ? ["one", "steer", "three", "two"]
                : ["three", "one", "two", "four"],
          );
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("steers a promoted queued message with the selection it was queued with", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "promote-queued-selection",
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const citation = citedInput(threadId);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: citation,
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: started[0]!.runId,
        });
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(steered, 1);
        assertProviderCitation(steered[0]!);
        assert.equal(
          projection.messages.find((message) => message.id === queuedRun.userMessageId)?.text,
          citation,
        );
        assert.deepEqual(projection.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("a subagent's queued follow-up is answered by the turn it is steered into", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, finishTurn, layer } =
        yield* nextTurnSelectionHarness("steered-follow-up");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const lead = ThreadId.make("thread:lead");
        const leadRun = RunId.make("run:lead");
        const leadNode = NodeId.make("node:lead");
        const now = yield* DateTime.now;
        const startsTurn = <A, E, R>(send: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const running = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.runHead,
              Effect.forkScoped,
            );
            yield* send;
            yield* worker.drain();
            yield* Fiber.join(running);
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-lead"),
          threadId: lead,
          projectId: ProjectId.make("project:steered-follow-up"),
          title: "Lead",
          modelSelection: runSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        // Its turn never reaches the provider, whose events belong to the subagent here.
        yield* sink.write({
          commandId: CommandId.make("seed-lead"),
          events: [
            {
              id: EventId.make("event:lead-run"),
              type: "run.updated",
              threadId: lead,
              runId: leadRun,
              occurredAt: now,
              payload: {
                id: leadRun,
                threadId: lead,
                ordinal: 1,
                providerInstanceId: instanceId,
                modelSelection: runSelection,
                providerThreadId: null,
                userMessageId: MessageId.make("message:lead"),
                rootNodeId: leadNode,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make("event:lead-node"),
              type: "node.updated",
              threadId: lead,
              runId: leadRun,
              nodeId: leadNode,
              occurredAt: now,
              payload: {
                id: leadNode,
                threadId: lead,
                runId: leadRun,
                parentNodeId: null,
                rootNodeId: leadNode,
                kind: "root_turn",
                status: "running",
                countsForRun: true,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* startsTurn(
          orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: lead,
            parentRunId: leadRun,
            parentNodeId: leadNode,
            task: "Build it",
            modelSelection: runSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          }),
        );
        const child = (yield* orchestrator.getThreadProjection(lead)).subagents[0]!.childThreadId!;
        const ended = (prompt: string) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filterMap((event) =>
              event.type === "subagent.updated" &&
              event.payload.prompt === prompt &&
              event.payload.completedAt !== null
                ? Result.succeed(event.payload.status)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
            Effect.forkScoped,
          );
        const send = (text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(text),
            threadId: child,
            messageId: MessageId.make(`message:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            senderThreadId: lead,
            createdBy: "agent",
            creationSource: "mcp",
          });
        const built = yield* ended("Build it");
        yield* finishTurn(child, 0);
        assert.equal(yield* Fiber.join(built), "completed");

        yield* startsTurn(send("Test it"));
        yield* send("On Linux too");
        const queued = (yield* orchestrator.getThreadProjection(child)).runs.at(-1)!;
        assert.equal(queued.status, "queued");
        const tested = yield* ended("Test it");
        const answered = yield* ended("On Linux too");
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote"),
          threadId: child,
          queuedRunId: queued.id,
          targetRunId: started[1]!.runId,
        });
        yield* worker.drain();
        assert.deepEqual(steered, ["On Linux too"]);
        yield* finishTurn(child, 1);
        assert.equal(yield* Fiber.join(tested), "completed");
        assert.equal(yield* Fiber.join(answered), "completed");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("shows a steer to an agent that only waits as a new message and restarts its clock", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { events, started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steer-waiting-agent");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const runId = started[0]!.runId;
        const steer = (id: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: { type: "steer_active", targetRunId: runId },
            createdBy: "user",
            creationSource: "mobile",
          });
        const userItem = (id: string) =>
          orchestrator
            .getThreadProjection(threadId)
            .pipe(
              Effect.map((projection) =>
                projection.turnItems.find(
                  (item) =>
                    item.type === "user_message" &&
                    item.messageId === MessageId.make(`message:${id}`),
                ),
              ),
            );

        yield* steer("busy");
        yield* worker.drain();
        const busy = yield* userItem("busy");
        assert.equal(busy?.type === "user_message" && busy.inputIntent, "steer");
        assert.isUndefined(busy?.type === "user_message" ? busy.agentWasWaiting : null);
        const before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === runId,
        )!;
        assert.isUndefined(before.workStartedAt);

        // The reply ended and a timer holds the prompt open, as `agy acp` 1.5.15+ does.
        const providerThread = (yield* orchestrator.getThreadProjection(threadId))
          .providerThreads[0]!;
        const waiting = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-thread.updated" &&
              event.payload.waitingOnBackgroundWork === true,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_thread.updated",
          driver,
          providerThread: {
            ...providerThread,
            pendingBackgroundTasks: [{ taskId: "timer", kind: "background_task" }],
            waitingOnBackgroundWork: true,
            backgroundWaitStartedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });
        yield* Fiber.join(waiting);
        assert.equal(
          (yield* orchestrator.getThreadShell(threadId))?.backgroundWaitStartedAt,
          DateTime.formatIso(yield* DateTime.now),
        );
        yield* TestClock.adjust("1 hour");

        yield* steer("waiting");
        yield* worker.drain();
        assert.deepEqual(steered, ["busy", "waiting"]);
        const sent = yield* userItem("waiting");
        // Still a steer underneath, so a restart re-sends it if the agent hadn't read it.
        assert.equal(sent?.type === "user_message" && sent.inputIntent, "steer");
        assert.equal(sent?.type === "user_message" && sent.agentWasWaiting, true);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === runId)!;
        assert.equal(run.status, "running");
        assert.equal(
          run.workStartedAt === undefined ? null : DateTime.formatIso(run.workStartedAt),
          DateTime.formatIso(yield* DateTime.now),
        );

        // The provider finishes from the run snapshot it took before either steer.
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.runId === runId &&
              event.payload.status === "waiting",
          ),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: providerThread.id,
          providerTurnId: projection.providerTurns[0]!.id,
          runOrdinal: started[0]!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        const event = Option.getOrThrow(yield* Fiber.join(settled));
        assert.deepEqual(
          event.type === "run.updated" && event.payload.workStartedAt,
          run.workStartedAt,
        );
        yield* worker.drain();
        const completed = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === runId,
        )!;
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.workStartedAt, run.workStartedAt);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("a steer to a waiting agent leaves a turn that ended meanwhile ended", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let endTurn: Effect.Effect<void> = Effect.void;
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steer-ending-agent",
        false,
        "apply_on_next_turn",
        false,
        Effect.void,
        Effect.suspend(() => endTurn),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { runId, runOrdinal } = started[0]!;
        const first = yield* orchestrator.getThreadProjection(threadId);
        const when = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(matches),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const waiting = yield* when(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.waitingOnBackgroundWork === true,
        );
        yield* Queue.offer(events, {
          type: "provider_thread.updated",
          driver,
          providerThread: {
            ...first.providerThreads[0]!,
            pendingBackgroundTasks: [{ taskId: "timer", kind: "background_task" }],
            waitingOnBackgroundWork: true,
            backgroundWaitStartedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });
        yield* Fiber.join(waiting);
        const ended = yield* when(
          (event) => event.type === "run.updated" && event.payload.status === "waiting",
        );
        endTurn = Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: first.providerThreads[0]!.id,
          providerTurnId: first.providerTurns[0]!.id,
          runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        }).pipe(Effect.andThen(Fiber.join(ended)), Effect.asVoid, Effect.orDie);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("late"),
          threadId,
          messageId: MessageId.make("message:late"),
          text: "late",
          attachments: [],
          modelSelection: composerSelection,
          dispatchMode: { type: "steer_active", targetRunId: runId },
          createdBy: "user",
          creationSource: "web",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === runId,
        )!;
        assert.equal(run.status, "waiting");
        assert.isUndefined(run.workStartedAt);
        yield* worker.drain();
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === runId,
          )?.status,
          "completed",
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("keeps a queued message queued when promoted into a run that Stop reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("steering-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "queued",
          attachments: [],
          modelSelection: runSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "queued",
        )!;
        // The worker has not delivered the interrupt yet, so the run still reads as running.
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
          holdQueue: true,
        });

        const promoteError = yield* orchestrator
          .dispatch({
            type: "queued-message.promote-to-steer",
            commandId: CommandId.make("promote"),
            threadId,
            queuedRunId: queuedRun.id,
            targetRunId: first.runId,
          })
          .pipe(Effect.flip);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(promoteError._tag, "OrchestratorDispatchError");
        assert.deepEqual(steered, []);
        const queued = projection.runs.find((run) => run.id === queuedRun.id);
        assert.equal(queued?.status, "queued");
        assert.isTrue(queued?.queueHeld);
      }).pipe(Effect.provide(layer));
    }),
  ),
);

// regression: upstream #54053 a steer that failed after Stop restarted the stopped thread
it.effect("keeps a stopped thread stopped when its steer fails after the turn completed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        "steer-fails-after-stop",
        false,
        "apply_on_next_turn",
        false,
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(
            Effect.fail(
              new ProviderAdapter.ProviderAdapterSteerRunError({
                driver,
                providerThreadId: ProviderThreadId.make("provider-thread:steer-fails"),
                providerTurnId: ProviderTurnId.make("provider-turn:steer-fails"),
              }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const first = started[0]!;
        const send = (id: string, steer: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode: steer
              ? { type: "steer_active", targetRunId: first.runId }
              : { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
        yield* send("later", false);
        yield* send("redirect", true);
        const steering = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: first.runId,
          holdQueue: true,
        });
        yield* worker.drain();
        const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
        const settled = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "provider-turn.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
        });
        yield* Queue.offer(events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* Fiber.join(settled);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(steering);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(started.length, 1, "the stopped thread must not start another turn");
        assert.deepEqual(
          projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => [
              projection.messages.find((message) => message.id === run.userMessageId)?.text,
              run.queueHeld === true,
            ]),
          [["later", true]],
        );
      }).pipe(Effect.provide(layer));
    }),
  ),
);

// regression: upstream #54923 a steer the provider never answered held up every later send
it.effect.each(["fails", "is stopped"] as const)(
  "starts the next send after a run with an unanswered steer %s",
  (ending) =>
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const { events, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          `unanswered-steer-${ending.replace(" ", "-")}`,
          false,
          "apply_on_next_turn",
          false,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const send = (id: string, steer: boolean) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(`message:${id}`),
              text: id,
              attachments: [],
              modelSelection: runSelection,
              dispatchMode: steer
                ? { type: "steer_active", targetRunId: first.runId }
                : { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
          yield* send("redirect", true);
          const steering = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
          if (ending === "fails") {
            const failed = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === first.runId &&
                  event.payload.status === "failed",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: first.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              failure: {
                class: "transport_error",
                message: "provider disconnected",
                code: null,
                retryable: null,
              },
              threadDisposition: "reusable",
            });
            yield* Fiber.join(failed);
            yield* TestClock.adjust("10 seconds");
          } else {
            // The provider never confirms the interrupt either.
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("stop"),
              threadId,
              runId: first.runId,
            });
            yield* worker.drain();
          }
          // The stranded steer is retired, so the worker gets through the rest.
          yield* Fiber.join(steering);
          yield* send("retry", false);
          yield* worker.drain();
          assert.equal(started.at(-1)?.message.text.split("\n").at(-1), "retry");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("queues a plain send behind the stopped queue and releases its hold", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } =
        yield* nextTurnSelectionHarness("plain-send-after-stop");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const send = (id: string, delivery: "queue" | "auto") =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            modelSelection: runSelection,
            ...(delivery === "queue"
              ? { dispatchMode: { type: "queue_after_active" } }
              : { dispatchMode: { type: "start_immediately" }, deliveryIntent: "auto" }),
            createdBy: "user",
            creationSource: "web",
          });
        yield* send("queued", "queue");
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: started[0]!.runId,
          holdQueue: true,
        });
        // The provider has not stopped yet, so a plain send still resolves to a steer.
        yield* send("sent", "auto");
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, []);
        assert.equal(started.length, 1);
        const queued = projection.runs
          .filter((run) => run.status === "queued")
          .sort((left, right) => (left.queuePosition ?? 0) - (right.queuePosition ?? 0));
        assert.deepEqual(
          queued.map(
            (run) => projection.messages.find((message) => message.id === run.userMessageId)?.text,
          ),
          ["queued", "sent"],
        );
        // The user sent it, so the queue they stopped runs again once the provider stops.
        assert.isFalse(queued.some((run) => run.queueHeld === true));
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect.each(["steer", "queue", "held", "late-steer"] as const)(
  "preserves debug context through %s delivery and expands it only for the provider",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { events, started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
          `debug-context-${delivery}`,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const debug = expandDebugCommand("/debug stale phone");
          const messageId = MessageId.make("debug-message");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("debug-send"),
            threadId,
            messageId,
            ...debug,
            attachments: [],
            modelSelection: runSelection,
            dispatchMode:
              delivery === "steer" || delivery === "late-steer"
                ? { type: "steer_active", targetRunId: first.runId }
                : { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "mobile",
          });
          if (delivery === "steer") {
            yield* worker.drain();
            assert.include(steered[0]!, "Reproduce it now, then pick Done");
            assert.equal(steered[0]?.match(/Debug workflow:/g)?.length, 1);
          } else {
            if (delivery === "held") {
              const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
                (run) => run.status === "queued",
              )!;
              const sink = yield* EventSink.EventSinkV2;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("hold-debug"),
                    type: "run.updated",
                    threadId,
                    runId: queued.id,
                    occurredAt: yield* DateTime.now,
                    payload: { ...queued, queueHeld: true },
                  },
                ],
              });
            }
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            const settled = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === first.runId &&
                  event.payload.status === "waiting",
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.id,
              runOrdinal: first.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(settled);
            yield* worker.drain();
            if (delivery === "held") {
              assert.equal(started.length, 1);
              yield* orchestrator.dispatch({
                type: "queue.resume",
                commandId: CommandId.make("resume-debug"),
                threadId,
              });
            }
            yield* orchestrator.resumeQueuedRuns;
            yield* worker.drain();
            assert.equal(started.length, 2);
            assert.include(started[1]!.message.text, "Reproduce it now, then pick Done");
            assert.equal(started[1]!.message.text.match(/Debug workflow:/g)?.length, 1);
          }
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const message = projection.messages.find((message) => message.id === messageId);
          assert.equal(message?.text, debug.text);
          assert.deepEqual(message?.context, debug.context);
          const item = projection.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          );
          assert.isDefined(item);
          if (item?.type === "user_message") {
            assert.equal(item.text, debug.text);
            assert.deepEqual(item.context, debug.context);
          }
          assert.notInclude(JSON.stringify(message), "hypotheses");
        }).pipe(Effect.provide(layer));
      }),
    ),
);

// A manager relayed a user's answer with t3_thread_send while the worker's turn waited on
// AskUserQuestion; the send reported steered and the worker stayed blocked.
it.effect("refuses an agent's steer into a turn blocked on a live question", () =>
  Effect.gen(function* () {
    const { steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness("steer-question");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const now = yield* DateTime.now;
      const requestId = RuntimeRequestId.make("request:question");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("question"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId: turn.nodeId,
              providerTurnId: turn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: projection.providerSessions[0]!.id,
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
        ],
      });
      const send = (name: string, source: "mcp" | "web") =>
        ({
          type: "message.dispatch",
          commandId: CommandId.make(name),
          threadId,
          messageId: MessageId.make(`message:${name}`),
          text: "Use Postgres.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: projection.runs[0]!.id },
          deliveryIntent: "auto",
          createdBy: source === "mcp" ? "agent" : "user",
          creationSource: source,
        }) as const;
      const refused = yield* orchestrator.dispatch(send("relay", "mcp")).pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorSteerBlockedByQuestionError");
      assert.deepEqual(refused.requestIds, [requestId]);
      assert.include(refused.message, "t3_pending_request_read");
      yield* worker.drain();
      assert.deepEqual(steered, []);
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(threadId)).messages.some(
          (message) => message.id === MessageId.make("message:relay"),
        ),
      );

      // The user's own steer is unchanged.
      yield* orchestrator.dispatch(send("user", "web"));
      yield* worker.drain();
      assert.lengthOf(steered, 1);

      // The refusal records no receipt, so the same send goes through once the question is answered.
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId,
        answers: { database: "Postgres" },
      });
      yield* orchestrator.dispatch(send("relay", "mcp"));
      yield* worker.drain();
      assert.lengthOf(steered, 2);
    }).pipe(Effect.provide(layer));
  }),
);
