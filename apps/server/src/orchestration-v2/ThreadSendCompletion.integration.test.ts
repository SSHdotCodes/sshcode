import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";

const sender = ThreadId.make("peer-sender");
const target = ThreadId.make("peer-target");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const messageId = MessageId.make("peer-send");

it.live.each(["live", "archived", "deleted"] as const)(
  "recovers a peer run and checks its %s sender before delivering the result",
  (state) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("peer-completion");
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
          Layer.provide(NodeServices.layer),
        );
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const adapter = makeTestAdapter({
          driver: ProviderDriverKind.make("codex"),
          instanceId: selection.instanceId,
          capabilities: CodexProviderCapabilitiesV2,
          modelSelection: selection,
          capturedTurns,
          responseByRunOrdinal: { 2: "Recovered final reply." },
        });
        const runtime = (recoverOnStartup: boolean) =>
          ProviderReplayHarness.layerWithRegistry(
            { name: "peer-completion-restart", runtimePolicyOverride: { cwd } },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer: database,
              runEffectWorker: recoverOnStartup,
              recoverOnStartup,
              continueThreadsAfterServerUpdate: true,
            },
          );

        // Close the first server with the message committed, before its provider starts.
        const sourceRunId = yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          for (const threadId of [sender, target]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              title: threadId,
              projectId: ProjectId.make("peers"),
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              branch: null,
              worktreePath: cwd,
            });
          }
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send"),
            threadId: target,
            messageId,
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Report the result.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
          });
          if (state !== "live") {
            yield* orchestrator.dispatch({
              type: state === "archived" ? "thread.archive" : "thread.delete",
              commandId: CommandId.make(state),
              threadId: sender,
            });
          }
          return (yield* orchestrator.getThreadProjection(target)).runs[0]!.id;
        }).pipe(Effect.provide(runtime(false)));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const awaitCompletion = (threadId: ThreadId) =>
            orchestrator
              .streamStoredEventsFrom({
                threadId,
                eventType: "run.updated",
                afterSequence: 0,
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "completed",
                ),
                Stream.take(1),
                Stream.runDrain,
              );
          yield* awaitCompletion(target);
          if (state === "live") yield* awaitCompletion(sender);
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          const runs = (yield* orchestrator.getThreadProjection(target)).runs;
          assert.equal(runs.length, 2);
          assert.equal(runs[1]?.restartContinuationOfRunId, sourceRunId);
          const original = (yield* orchestrator.getThreadProjection(target)).messages.find(
            (message) => message.id === messageId,
          );
          assert.equal(original?.text, "Report the result.");
          assert.isUndefined(original?.linkedPeer);
          assert.isTrue(original?.notifySenderOnCompletion);
          const prompts = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === sender,
          );
          assert.deepEqual(
            prompts.map((turn) => turn.text),
            state === "live" ? [`Thread ${target} run 2 completed\nRecovered final reply.`] : [],
          );
        }).pipe(Effect.provide(runtime(true)));

        if (state !== "live") return;
        // Model a crash after the recipient's dispatch committed but before the worker acknowledged it.
        // Drive recovery and replay to completion with the background worker stopped.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const replay = yield* sql`
            UPDATE orchestration_v2_effect_outbox SET status = 'running'
            WHERE effect_type = 'thread-send.complete' AND status = 'succeeded'
            RETURNING effect_id
          `;
          assert.isNotEmpty(replay);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.equal((yield* outbox.reconcileAfterProcessLoss).requeued, replay.length);
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          assert.isAtLeast(yield* worker.drain(), replay.length);
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          assert.lengthOf((yield* orchestrator.getThreadProjection(sender)).runs, 1);
          assert.lengthOf(
            (yield* Ref.get(capturedTurns)).filter((turn) => turn.threadId === sender),
            1,
          );
        }).pipe(
          Effect.provide(
            Layer.merge(runtime(false), EffectOutbox.layer.pipe(Layer.provideMerge(database))),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

const makeSteerableTargetAdapter = (input: {
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly targetThreadId: ThreadId;
  readonly releaseTargetRun1: Deferred.Deferred<void>;
  readonly onSteer: (steerInput: {
    readonly providerThreadId: ProviderThreadId;
    readonly text: string;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const driver = ProviderDriverKind.make("codex");
  const base = makeTestAdapter({
    driver,
    instanceId: selection.instanceId,
    capabilities: CodexProviderCapabilitiesV2,
    modelSelection: selection,
    capturedTurns: input.capturedTurns,
    responseByRunOrdinal: input.responseByRunOrdinal,
  });
  return {
    ...base,
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const runtime = yield* base.openSession(sessionInput);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          ...runtime,
          events: Stream.merge(runtime.events, Stream.fromPubSub(events)),
          startTurn: (turnInput) => {
            if (turnInput.threadId !== input.targetThreadId || turnInput.runOrdinal !== 1) {
              return runtime.startTurn(turnInput);
            }
            return Effect.gen(function* () {
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  modelSelection: turnInput.modelSelection,
                  text: turnInput.message.text,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                },
              ]);
              const startedAt = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              const nativeTurnRef = {
                driver,
                nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                strength: "strong" as const,
              };
              yield* PubSub.publish(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turnInput.providerThread.id,
                  nodeId: turnInput.rootNodeId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef,
                  ordinal: turnInput.runOrdinal,
                  status: "running",
                  startedAt,
                  completedAt: null,
                },
              });
              // Return from startTurn immediately (like a real provider adapter) so the
              // per-thread effect worker can process provider-turn.steer while run 1 is active.
              yield* Effect.forkDetach(
                Effect.gen(function* () {
                  yield* Deferred.await(input.releaseTargetRun1);
                  const completedAt = yield* DateTime.now;
                  const response =
                    input.responseByRunOrdinal[turnInput.runOrdinal] ??
                    `response for run ${turnInput.runOrdinal}`;
                  for (const event of [
                    {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: providerTurnId,
                        providerThreadId: turnInput.providerThread.id,
                        nodeId: turnInput.rootNodeId,
                        runAttemptId: turnInput.attemptId,
                        nativeTurnRef,
                        ordinal: turnInput.runOrdinal,
                        status: "completed",
                        startedAt,
                        completedAt,
                      },
                    },
                    {
                      type: "turn_item.updated",
                      driver,
                      turnItem: {
                        id: TurnItemId.make(
                          `turn-item:${driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                        ),
                        threadId: turnInput.threadId,
                        runId: turnInput.runId,
                        nodeId: turnInput.rootNodeId,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: turnInput.runOrdinal * 100 + 1,
                        status: "completed",
                        title: null,
                        startedAt: completedAt,
                        completedAt,
                        updatedAt: completedAt,
                        type: "assistant_message",
                        messageId: MessageId.make(
                          `message:${driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                        ),
                        text: response,
                        streaming: false,
                      },
                    },
                    {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      runOrdinal: turnInput.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    },
                  ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) {
                    yield* PubSub.publish(events, event);
                  }
                }),
              );
            });
          },
          steerTurn: (steerInput) =>
            input.onSteer({
              providerThreadId: steerInput.providerThread.id,
              text: steerInput.message.text,
            }),
        };
      }),
  };
};

it.live(
  "deduplicates multiple sends/steers from the same sender into one run while keeping distinct senders and follow-up runs independent",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const senderTwo = ThreadId.make("peer-sender-two");
        const cwd = yield* checkpointWorkspace("peer-completion-dedupe");
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
          Layer.provide(NodeServices.layer),
        );
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const releaseTargetRun1 = yield* Deferred.make<void>();
        const steersSeen = yield* Ref.make(0);
        const bothSteersDelivered = yield* Deferred.make<void>();
        const adapter = makeSteerableTargetAdapter({
          capturedTurns,
          targetThreadId: target,
          releaseTargetRun1,
          responseByRunOrdinal: {
            1: "Run 1 result.",
            2: "Run 2 result.",
          },
          onSteer: () =>
            Ref.updateAndGet(steersSeen, (count) => count + 1).pipe(
              Effect.tap((count) =>
                count === 2 ? Deferred.succeed(bothSteersDelivered, undefined) : Effect.void,
              ),
              Effect.asVoid,
            ),
        });
        const runtime = ProviderReplayHarness.layerWithRegistry(
          { name: "peer-completion-dedupe", runtimePolicyOverride: { cwd } },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: database,
            runEffectWorker: true,
            recoverOnStartup: false,
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const awaitCompletedRuns = (threadId: ThreadId, count: number) =>
            orchestrator
              .streamStoredEventsFrom({
                threadId,
                eventType: "run.updated",
                afterSequence: 0,
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "completed",
                ),
                Stream.take(count),
                Stream.runDrain,
              );

          for (const threadId of [sender, senderTwo, target]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              title: threadId,
              projectId: ProjectId.make("peers"),
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              branch: null,
              worktreePath: cwd,
            });
          }

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run1-initial"),
            threadId: target,
            messageId: MessageId.make("m-run1-initial"),
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Start run 1.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
          });

          // Wait until target's provider turn is running so steer_active attaches to run 1.
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: target,
              eventType: "provider-turn.updated",
              afterSequence: 0,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          const run1 = (yield* orchestrator.getThreadProjection(target)).runs[0]!;

          // Same sender steers into the same active run; a second sender also steers in.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run1-steer-same"),
            threadId: target,
            messageId: MessageId.make("m-run1-steer-same"),
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Extra detail for run 1.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "steer_active", targetRunId: run1.id },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run1-steer-other"),
            threadId: target,
            messageId: MessageId.make("m-run1-steer-other"),
            senderThreadId: senderTwo,
            notifySenderOnCompletion: true,
            text: "Question from sender two.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "steer_active", targetRunId: run1.id },
          });

          yield* Deferred.await(bothSteersDelivered);
          yield* Deferred.succeed(releaseTargetRun1, undefined);

          yield* awaitCompletedRuns(target, 1);
          yield* awaitCompletedRuns(sender, 1);
          yield* awaitCompletedRuns(senderTwo, 1);
          yield* worker.drain();

          const targetProjection = yield* orchestrator.getThreadProjection(target);
          assert.lengthOf(targetProjection.runs, 1);
          assert.deepEqual(
            targetProjection.messages
              .filter((message) => message.role === "user")
              .map((message) => message.runId),
            [run1.id, run1.id, run1.id],
          );

          // Sender 1 sent 2 messages into run 1, but must only be woken ONCE.
          assert.lengthOf((yield* orchestrator.getThreadProjection(sender)).runs, 1);
          assert.lengthOf((yield* orchestrator.getThreadProjection(senderTwo)).runs, 1);
          assert.deepEqual(
            (yield* Ref.get(capturedTurns))
              .filter((turn) => turn.threadId === sender)
              .map((turn) => turn.text),
            [`Thread ${target} run 1 completed\nRun 1 result.`],
          );
          assert.deepEqual(
            (yield* Ref.get(capturedTurns))
              .filter((turn) => turn.threadId === senderTwo)
              .map((turn) => turn.text),
            [`Thread ${target} run 1 completed\nRun 1 result.`],
          );

          // A subsequent run on target still notifies sender 1 independently.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run2"),
            threadId: target,
            messageId: MessageId.make("m-run2"),
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Start run 2.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
          });
          yield* awaitCompletedRuns(target, 2);
          yield* awaitCompletedRuns(sender, 2);
          yield* worker.drain();

          assert.deepEqual(
            (yield* Ref.get(capturedTurns))
              .filter((turn) => turn.threadId === sender)
              .map((turn) => turn.text),
            [
              `Thread ${target} run 1 completed\nRun 1 result.`,
              `Thread ${target} run 2 completed\nRun 2 result.`,
            ],
          );
          assert.lengthOf((yield* orchestrator.getThreadProjection(senderTwo)).runs, 1);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.live(
  "still delivers both run completions when a same-sender steer is rejected into a follow-up run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("peer-completion-rejected-steer");
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
          Layer.provide(NodeServices.layer),
        );
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const releaseTargetRun1 = yield* Deferred.make<void>();
        const steerAttempted = yield* Deferred.make<void>();
        const adapter = makeSteerableTargetAdapter({
          capturedTurns,
          targetThreadId: target,
          releaseTargetRun1,
          responseByRunOrdinal: {
            1: "Run 1 result.",
            2: "Follow-up run 2 result.",
          },
          onSteer: ({ providerThreadId }) =>
            Deferred.succeed(steerAttempted, undefined).pipe(
              Effect.andThen(
                Effect.fail(
                  new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                    driver: ProviderDriverKind.make("codex"),
                    providerThreadId,
                  }),
                ),
              ),
            ),
        });
        const runtime = ProviderReplayHarness.layerWithRegistry(
          { name: "peer-completion-rejected-steer", runtimePolicyOverride: { cwd } },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: database,
            runEffectWorker: true,
            recoverOnStartup: false,
          },
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const awaitCompletedRuns = (threadId: ThreadId, count: number) =>
            orchestrator
              .streamStoredEventsFrom({
                threadId,
                eventType: "run.updated",
                afterSequence: 0,
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "completed",
                ),
                Stream.take(count),
                Stream.runDrain,
              );

          for (const threadId of [sender, target]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              title: threadId,
              projectId: ProjectId.make("peers"),
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              createdBy: "user",
              creationSource: "web",
              branch: null,
              worktreePath: cwd,
            });
          }

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run1-initial"),
            threadId: target,
            messageId: MessageId.make("m-run1-initial"),
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Start run 1.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "start_immediately" },
          });

          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: target,
              eventType: "provider-turn.updated",
              afterSequence: 0,
            })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              ),
              Stream.take(1),
              Stream.runDrain,
            );
          const run1 = (yield* orchestrator.getThreadProjection(target)).runs[0]!;

          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send-run1-steer-declined"),
            threadId: target,
            messageId: MessageId.make("m-run1-steer-declined"),
            senderThreadId: sender,
            notifySenderOnCompletion: true,
            text: "Steer declined into follow-up.",
            attachments: [],
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "steer_active", targetRunId: run1.id },
          });

          yield* Deferred.await(steerAttempted);
          // Wait until the rejected steer has been re-dispatched as queued run 2.
          yield* orchestrator
            .streamStoredEventsFrom({
              threadId: target,
              eventType: "run.created",
              afterSequence: 0,
            })
            .pipe(Stream.take(2), Stream.runDrain);
          yield* Deferred.succeed(releaseTargetRun1, undefined);

          yield* awaitCompletedRuns(target, 2);
          yield* awaitCompletedRuns(sender, 2);
          yield* worker.drain();

          assert.deepEqual(
            (yield* Ref.get(capturedTurns))
              .filter((turn) => turn.threadId === sender)
              .map((turn) => turn.text),
            [
              `Thread ${target} run 1 completed\nRun 1 result.`,
              `Thread ${target} run 2 completed\nFollow-up run 2 result.`,
            ],
          );
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
