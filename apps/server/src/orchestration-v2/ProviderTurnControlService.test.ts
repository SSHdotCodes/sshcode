import { assert, it } from "@effect/vitest";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

function makeProjection(input: {
  readonly now: DateTime.Utc;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId: RunAttemptId;
}): OrchestrationV2ThreadProjection {
  const runId = RunId.make("run:restart-session");
  const nodeId = NodeId.make("node:restart-session");
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project:restart-session"),
      title: "Restart session",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [
      {
        id: input.attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId: input.providerThread.id,
        providerTurnId: input.providerTurnId,
        reason: "initial",
        status: "superseded",
        startedAt: input.now,
        completedAt: input.now,
      },
    ],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [input.providerThread],
    providerTurns: [
      {
        id: input.providerTurnId,
        providerThreadId: input.providerThread.id,
        nodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: {
          driver,
          nativeId: "native-turn:restart-session",
          strength: "strong",
        },
        ordinal: 1,
        status: "running",
        startedAt: input.now,
        completedAt: null,
      },
    ],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: input.now,
  };
}

it.effect(
  "interrupts the historical session only for the exact committed restart replacement",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-session");
      const oldSessionId = ProviderSessionId.make("provider-session:restart-session:old");
      const replacementSessionId = ProviderSessionId.make(
        "provider-session:restart-session:replacement",
      );
      const unrelatedSessionId = ProviderSessionId.make(
        "provider-session:restart-session:unrelated",
      );
      const providerThreadId = ProviderThreadId.make("provider-thread:restart-session");
      const providerTurnId = ProviderTurnId.make("provider-turn:restart-session");
      const attemptId = RunAttemptId.make("run-attempt:restart-session");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        // The restart command has already projected this replacement binding
        // before the process-bound restart effect executes.
        providerSessionId: replacementSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:restart-session",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const projection = yield* Ref.make(
        makeProjection({ now, threadId, providerThread, providerTurnId, attemptId }),
      );
      const interruptedThread = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
      const providerSession = {
        id: oldSessionId,
        driver,
        providerInstanceId,
        status: "running" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId: oldSessionId,
        providerSession,
        events: Stream.empty,
        ensureThread: () => Effect.die("unused ensureThread"),
        resumeThread: () => Effect.die("unused resumeThread"),
        startTurn: () => Effect.die("unused startTurn"),
        steerTurn: () => Effect.die("unused steerTurn"),
        interruptTurn: ({ providerThread: target }) =>
          Effect.all(
            [
              Ref.set(interruptedThread, target),
              Ref.update(projection, (current) => ({
                ...current,
                providerTurns: current.providerTurns.map((turn) =>
                  turn.id === providerTurnId
                    ? { ...turn, status: "interrupted" as const, completedAt: now }
                    : turn,
                ),
              })),
            ],
            { discard: true },
          ),
        respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: () => Effect.die("unused forkThread"),
      };
      const layerProjection = Layer.succeed(
        ProjectionStore.ProjectionStoreV2,
        ProjectionStore.ProjectionStoreV2.of({
          getRunFinalReply: () => Effect.die("unexpected final reply read"),
          getDelegatedCompletionActivity: () => Effect.die("unused getDelegatedCompletionActivity"),
          getSubagentActivityState: () => Effect.die("unused getSubagentActivityState"),
          getUsageBindings: () => Effect.die("Unexpected getUsageBindings"),
          getUsageCompactions: () => Effect.die("Unexpected getUsageCompactions"),
          getUsageSubagentRuns: () => Effect.die("Unexpected getUsageSubagentRuns"),
          countSubagentsElsewhere: () => Effect.die("Unexpected countSubagentsElsewhere"),
          findNativeSessionThreads: () => Effect.die("unused native session lookup"),
          apply: () => Effect.void,
          getMessageDispatchProjection: () => Effect.die("unused getMessageDispatchProjection"),
          getProviderRetryCandidates: () => Effect.die("unused getProviderRetryCandidates"),
          getIdleDelegatedTaskThreadIds: () => Effect.die("unused getIdleDelegatedTaskThreadIds"),
          getSubagentTakeoverSources: () => Effect.die("unused getSubagentTakeoverSources"),
          getSubagentOwnerThreadId: () => Effect.die("unused getSubagentOwnerThreadId"),
          getOwnSubagentIds: () => Effect.die("unused getOwnSubagentIds"),
          getLimitRecoveryCandidates: () => Effect.die("unused getLimitRecoveryCandidates"),
          getSignedOutStops: () => Effect.die("unused getSignedOutStops"),
          getPhoneAlertBaseline: () => Effect.die("unused getPhoneAlertBaseline"),
          getShellSnapshot: () => Effect.die("unused getShellSnapshot"),
          getThreadWorkspaces: () => Effect.die("unused getThreadWorkspaces"),
          getChatFolders: () => Effect.die("unused getChatFolders"),
          getChatVisitSnapshot: () => Effect.die("unused getChatVisitSnapshot"),
          getLiveThreadModels: () => Effect.die("unused getLiveThreadModels"),
          getLiveThreadRuns: () => Effect.die("unused getLiveThreadRuns"),
          getRunActivity: () => Effect.die("unused getRunActivity"),
          getRunModel: () => Effect.die("unused getRunModel"),
          readShellSnapshot: () => Effect.die("unused readShellSnapshot"),
          getThreadShell: () => Effect.die("unused getThreadShell"),
          getThread: () => Ref.get(projection).pipe(Effect.map((state) => state.thread)),
          getSettlementCandidates: () => Effect.die("unused getSettlementCandidates"),
          getThreadsWithPullRequests: () => Effect.die("unused getThreadsWithPullRequests"),
          getExecutionResources: () => Effect.succeed([]),
          getSubagentThreadsWithLiveWork: () => Effect.succeed(new Set()),
          getThreadWorktreePaths: () => Effect.die("unused getThreadWorktreePaths"),
          getThreadProjection: () => Effect.die("control effects must not load transcript"),
          getTurnStartContext: () => Effect.die("unused"),
          getInheritedBackgroundTurnItems: () => Effect.die("unused"),
          getTurnStartHistory: () => Effect.die("unused"),
          sumTurnStartHistory: () => Effect.die("unused"),
          getRuntimeRecoveryProjection: () => Effect.die("unused getRuntimeRecoveryProjection"),
          getRunAttemptState: () => Effect.die("unused getRunAttemptState"),
          getPlan: () => Effect.die("unused"),
          getOpenProposedPlans: () => Effect.die("unused"),
          hasUnpairedRunInterruptRequest: () => Effect.die("unused interrupt read"),
          getThreadAttachmentIds: () => Effect.die("Unused attachment lookup"),
          searchThread: () => Effect.die("unused"),
          searchThreadStream: () => Stream.empty,
          getThreadHistoryPage: () => Effect.die("unused"),
          getThreadMediaPage: () => Effect.die("unused"),
          getTimelinePage: () => Effect.die("Unused timeline read"),
          hasMessages: () => Effect.die("unused hasMessages"),
          hasStartedRunAfter: () => Effect.die("unused hasStartedRunAfter"),
          getMessageCount: () => Effect.die("unused message count"),
          getLatestProviderTurnOrdinal: () => Effect.die("unused provider ordinal read"),
          getNextTurnItemOrdinal: () => Effect.die("unused ordinal read"),
          getTurnItem: () => Effect.die("unused turn item read"),
          getThreadRecords: () => Effect.die("unused record read"),
          getRunProviderRecords: () => Effect.die("unused provider record read"),
          getRuntimeRequest: () => Effect.die("unused getRuntimeRequest"),
          getPendingChildQuestions: () => Effect.die("unused getPendingChildQuestions"),
          getOpenSecretRequests: Effect.die("unused getOpenSecretRequests"),
          getRunningTurnContext: () => Effect.die("unused getRunningTurnContext"),
          getThreadProviderContext: () => Effect.die("unused getThreadProviderContext"),
          getRuntimeResponseContext: () => Effect.die("unused getRuntimeResponseContext"),
          getPendingNativeUserInputs: () => Effect.die("unused getPendingNativeUserInputs"),
          getProviderControlContext: (_threadId, target) =>
            Ref.get(projection).pipe(
              Effect.map((current) => ({
                providerThread: current.providerThreads.find(
                  (thread) => thread.id === target.providerThreadId,
                ),
                providerTurn: current.providerTurns.find(
                  (turn) => turn.id === target.providerTurnId,
                ),
                attempt: current.attempts.find((attempt) => attempt.id === target.attemptId),
                message: undefined,
                run: undefined,
              })),
            ),
          getCheckpointContext: () => Effect.die("not used"),
          getCheckpointCaptureContext: () => Effect.die("not used"),
          getRunMessage: () => Effect.die("not used"),
          isNodeStored: () => Effect.die("not used"),
          canStartQueuedRun: () => Effect.die("not used"),
          getRecoveryThreadIds: () => Effect.die("unused getRecoveryThreadIds"),
          getOpenQuestionThreadIds: () => Effect.die("unused getOpenQuestionThreadIds"),
          getUnreadableThreadIds: () => Effect.die("unused getUnreadableThreadIds"),
          getThreadSnapshot: () => Effect.die("unused getThreadSnapshot"),
          getThreadSnapshotWindow: () => Effect.die("unused getThreadSnapshotWindow"),
          getPullRequestSnapshot: () => Effect.die("unused getPullRequestSnapshot"),
        }),
      );
      const layerSessionManager = Layer.succeed(
        ProviderSessionManager.ProviderSessionManagerV2,
        ProviderSessionManager.ProviderSessionManagerV2.of({
          holdForTurnStart: (_input, effect) => effect,
          shutdown: Effect.void,
          open: () => Effect.die("unused open"),
          get: (providerSessionId) =>
            Effect.succeed(
              providerSessionId === oldSessionId ? Option.some(runtime) : Option.none(),
            ),
          isLive: (providerSessionId) => Effect.succeed(providerSessionId === oldSessionId),
          close: () => Effect.void,
          closeInstance: () => Effect.void,
          release: () => Effect.void,
          detach: () => Effect.void,
        }),
      );
      const layerControl = ProviderTurnControlService.layer.pipe(
        Layer.provide(Layer.merge(layerProjection, layerSessionManager)),
      );

      const [ordinaryInterrupt, unrelatedRestart] = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const ordinary = yield* Effect.exit(
          control.interrupt({
            threadId,
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
          }),
        );
        const unrelated = yield* Effect.exit(
          control.interruptAndAwaitTerminal({
            threadId,
            providerSessionId: oldSessionId,
            replacementProviderSessionId: unrelatedSessionId,
            providerThreadId,
            providerTurnId,
            interruptedAttemptId: attemptId,
          }),
        );
        return [ordinary, unrelated] as const;
      }).pipe(Effect.provide(layerControl));

      assert.isTrue(Exit.isFailure(ordinaryInterrupt));
      assert.isTrue(Exit.isFailure(unrelatedRestart));
      assert.isNull(yield* Ref.get(interruptedThread));

      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        yield* control.interruptAndAwaitTerminal({
          threadId,
          providerSessionId: oldSessionId,
          replacementProviderSessionId: replacementSessionId,
          providerThreadId,
          providerTurnId,
          interruptedAttemptId: attemptId,
        });
      }).pipe(Effect.provide(layerControl));

      const interrupted = yield* Ref.get(interruptedThread);
      assert.isNotNull(interrupted);
      assert.equal(interrupted?.providerSessionId, oldSessionId);
      assert.equal(interrupted?.id, providerThreadId);
      assert.equal(interrupted?.nativeThreadRef?.nativeId, "native-thread:restart-session");
    }),
);

it.effect.each(["failed", "interrupted", "cancelled"] as const)(
  "queues a steer that never reached a %s provider turn",
  (status) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:terminal-steer");
      const providerSessionId = ProviderSessionId.make("session:terminal-steer");
      const providerThreadId = ProviderThreadId.make("thread:terminal-steer:provider");
      const providerTurnId = ProviderTurnId.make("turn:terminal-steer");
      const attemptId = RunAttemptId.make("attempt:terminal-steer");
      const providerThread = {
        id: providerThreadId,
        providerSessionId,
      } as OrchestrationV2ProviderThread;
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const providerTurn = { ...projection.providerTurns[0]!, status, completedAt: now };
      const layer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getProviderControlContext: () =>
                Effect.succeed({
                  providerThread,
                  providerTurn,
                  message: undefined,
                  run: undefined,
                  attempt: undefined,
                }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () => Effect.die("the adapter must not be called"),
            }),
          ),
        ),
      );
      const error = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* control
          .steer({
            threadId,
            providerSessionId,
            providerThreadId,
            providerTurnId,
            messageId: MessageId.make("message:terminal-steer"),
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      assert.isTrue(error.queueFollowUp);
      assert.isFalse(error.turnCompleted);
    }),
);

it.effect.each([false, true])(
  // A steer that fails while its turn completes becomes a follow-up turn: a rare
  // duplicate beats silently losing the user's message or a subagent wake.
  "reports a completed turn so a failed steer is delivered as a follow-up (unsupported: %s)",
  (unsupported) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:ambiguous-steer");
      const providerSessionId = ProviderSessionId.make("session:ambiguous-steer");
      const providerThreadId = ProviderThreadId.make("provider-thread:ambiguous-steer");
      const providerTurnId = ProviderTurnId.make("turn:ambiguous-steer");
      const attemptId = RunAttemptId.make("attempt:ambiguous-steer");
      const providerThread = {
        id: providerThreadId,
        providerSessionId,
      } as OrchestrationV2ProviderThread;
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const runId = RunId.make("run:ambiguous-steer");
      const messageId = MessageId.make("message:ambiguous-steer");
      let sent = false;
      const failure = unsupported
        ? new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({ driver, providerThreadId })
        : new ProviderAdapter.ProviderAdapterSteerRunError({
            driver,
            providerThreadId,
            providerTurnId,
            cause: new Error("control request timed out"),
          });
      const layer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getProviderControlContext: () =>
                Effect.sync(() => ({
                  providerThread,
                  providerTurn: {
                    ...projection.providerTurns[0]!,
                    ...(sent ? { status: "completed" as const, completedAt: now } : {}),
                  },
                  message: {
                    id: messageId,
                    threadId,
                    runId,
                    text: "follow up",
                    attachments: [],
                    role: "user" as const,
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    streaming: false,
                    nodeId: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                  run: { id: runId } as OrchestrationV2ThreadProjection["runs"][number],
                  attempt: undefined,
                })),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(
                  Option.some({
                    steerTurn: () =>
                      Effect.sync(() => {
                        sent = true;
                      }).pipe(Effect.andThen(Effect.fail(failure))),
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
                ),
            }),
          ),
        ),
      );
      const error = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* control
          .steer({ threadId, providerSessionId, providerThreadId, providerTurnId, messageId })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      assert.isTrue(sent);
      assert.isTrue(error.turnCompleted);
      assert.equal(error.queueFollowUp, unsupported);
    }),
);

it.effect.each(["failed", "interrupted", "cancelled"] as const)(
  "queues a follow-up when a steer fails while its turn ends as %s",
  (status) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:ended-mid-steer");
      const providerSessionId = ProviderSessionId.make("session:ended-mid-steer");
      const providerThreadId = ProviderThreadId.make("provider-thread:ended-mid-steer");
      const providerTurnId = ProviderTurnId.make("turn:ended-mid-steer");
      const attemptId = RunAttemptId.make("attempt:ended-mid-steer");
      const providerThread = {
        id: providerThreadId,
        providerSessionId,
      } as OrchestrationV2ProviderThread;
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const runId = RunId.make("run:ended-mid-steer");
      const messageId = MessageId.make("message:ended-mid-steer");
      let sent = false;
      const layer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed(projection.thread),
              getProviderControlContext: () =>
                Effect.sync(() => ({
                  providerThread,
                  providerTurn: {
                    ...projection.providerTurns[0]!,
                    ...(sent ? { status, completedAt: now } : {}),
                  },
                  message: {
                    id: messageId,
                    threadId,
                    runId,
                    text: "follow up",
                    attachments: [],
                    role: "user" as const,
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    streaming: false,
                    nodeId: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                  run: { id: runId } as OrchestrationV2ThreadProjection["runs"][number],
                  attempt: undefined,
                })),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeed(
                  Option.some({
                    steerTurn: () =>
                      Effect.sync(() => {
                        sent = true;
                      }).pipe(
                        Effect.andThen(
                          Effect.fail(
                            new ProviderAdapter.ProviderAdapterSteerRunError({
                              driver,
                              providerThreadId,
                              providerTurnId,
                              cause: new Error("turn ended during steer"),
                            }),
                          ),
                        ),
                      ),
                  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
                ),
            }),
          ),
        ),
      );
      const error = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* control
          .steer({ threadId, providerSessionId, providerThreadId, providerTurnId, messageId })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(layer));
      assert.isTrue(sent);
      assert.isFalse(error.turnCompleted);
      assert.isTrue(error.queueFollowUp);
    }),
);
