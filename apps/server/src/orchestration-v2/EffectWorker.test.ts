import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexAppServerUnresponsiveError } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { EffectWorkerSlot } from "./EffectWorkerSlot.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadTitleRegenerationService from "./ThreadTitleRegenerationService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const oldSessionId = ProviderSessionId.make("provider-session:effect-worker-restart:old");
const replacementSessionId = ProviderSessionId.make(
  "provider-session:effect-worker-restart:replacement",
);
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const providerTurnId = ProviderTurnId.make("provider-turn:effect-worker-restart");
const attemptId = RunAttemptId.make("run-attempt:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");

const idleReservedLane = {
  awaitWork: Effect.never,
  awaitAvailable: Effect.never,
  runOnce: Effect.succeed(false),
  nextClaimableAt: Effect.succeedNone,
};
const idleReservedLanes = {
  "non-start": idleReservedLane,
  "interactive-start": idleReservedLane,
};

function restartEffect(
  now: DateTime.Utc,
  sessionTransition: NonNullable<
    Extract<
      EffectOutbox.OrchestrationEffectV2["request"],
      { readonly type: "provider-turn.restart" }
    >["sessionTransition"]
  >,
): EffectOutbox.OrchestrationEffectV2 {
  const timestamp = DateTime.formatIso(now);
  return {
    id: `effect:restart:${sessionTransition.type}`,
    commandId: CommandId.make(`command:restart:${sessionTransition.type}`),
    threadId,
    request: {
      type: "provider-turn.restart",
      providerSessionId: oldSessionId,
      providerThreadId,
      providerTurnId,
      interruptedAttemptId: attemptId,
      runId,
      sessionTransition,
    },
    status: "running",
    attemptCount: 1,
    availableAt: timestamp,
    leaseOwner: "test-worker",
    leaseExpiresAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    lastError: null,
  };
}

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly failFirstStart?: Ref.Ref<boolean>;
  readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly interrupt?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interrupt"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly stopBeforeRestart?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["interruptAndAwaitTerminal"];
  readonly start?: ProviderTurnStartService.ProviderTurnStartServiceV2Shape["start"];
}) {
  const record = (event: string) => Ref.update(input.events, (events) => [...events, event]);
  const layerDependencies = Layer.mergeAll(
    Layer.mock(EffectOutbox.EffectOutboxV2)({
      pendingRestartContinuation: () => Effect.succeed(undefined),
    }),
    Layer.succeed(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      ProviderTurnControlService.ProviderTurnControlServiceV2.of({
        interrupt: input.interrupt ?? (() => Effect.void),
        steer: input.steer ?? (() => Effect.void),
        interruptAndAwaitTerminal:
          input.stopBeforeRestart ??
          ((request) =>
            record(
              request.replacementProviderSessionId === undefined
                ? "interrupt"
                : `interrupt:${request.replacementProviderSessionId}`,
            )),
      }),
    ),
    Layer.succeed(
      ProviderSessionManager.ProviderSessionManagerV2,
      ProviderSessionManager.ProviderSessionManagerV2.of({
        holdForTurnStart: (_input, effect) => effect,
        shutdown: Effect.void,
        open: () => Effect.die("unused open"),
        get: () => Effect.succeed(Option.none()),
        isLive: () => Effect.succeed(false),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => record("release"),
        detach: () => record("detach"),
      }),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        start:
          input.start ??
          (() =>
            Effect.gen(function* () {
              yield* record("start");
              if (
                input.failFirstStart !== undefined &&
                (yield* Ref.getAndSet(input.failFirstStart, false))
              ) {
                return yield* new ProviderTurnStartService.ProviderTurnStartError({
                  runId,
                  cause: "simulated first start failure",
                });
              }
            })),
        abandon: (request) => record(`abandon:${request.runId}`),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({ execute: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      ThreadTitleRegenerationService.ThreadTitleRegenerationService,
      ThreadTitleRegenerationService.ThreadTitleRegenerationService.of({
        execute: () => Effect.void,
      }),
    ),
  );
  return EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDependencies,
        Layer.mock(ThreadManagementService.ThreadManagementService)(input.threads ?? {}),
        ServerSettings.layerTest(
          input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
        ),
      ),
    ),
  );
}

it("does not retry pure interrupt races where the turn is already gone", () => {
  assert.isTrue(
    EffectWorker.isNonRetryableProviderTurnControlFailure(
      "provider-turn.interrupt",
      "ProviderAdapterInterruptError: ... ACP provider turn provider-turn:x is not active",
    ),
  );
  assert.isTrue(
    EffectWorker.isNonRetryableProviderTurnControlFailure(
      "provider-turn.interrupt",
      "Provider session provider-session:x is not active.",
    ),
  );
  // Restart is compound (interrupt + detach + start). Do not swallow start failures.
  assert.isFalse(
    EffectWorker.isNonRetryableProviderTurnControlFailure(
      "provider-turn.restart",
      "Provider session provider-session:x is not active.",
    ),
  );
  assert.isFalse(
    EffectWorker.isNonRetryableProviderTurnControlFailure(
      "provider-turn.start",
      "Provider session provider-session:x is not active.",
    ),
  );
  assert.isFalse(
    EffectWorker.isNonRetryableProviderTurnControlFailure(
      "provider-turn.interrupt",
      "ACP hard teardown failed unexpectedly; the session is poisoned",
    ),
  );
});

it.effect("settles a stopped run when its adapter has already lost the native turn", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = layerExecutorFor({
      events,
      interrupt: () =>
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "interrupt",
          providerTurnId,
          cause: "Provider turn is not active.",
        }),
      threads: {
        dispatch: (command) =>
          Ref.update(events, (current) => [...current, command.type]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      },
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.interrupt",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
        },
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), ["thread.background-work.settle"]);
  }),
);

it.effect("ends what an idle agent left running when a project takes its chat with it", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (event: string) => Ref.update(events, (current) => [...current, event]);
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        ...restartEffect(yield* DateTime.now, { type: "detach" }),
        request: { type: "terminal.cleanup" },
      });
    }).pipe(
      Effect.provide(
        layerExecutorFor({ events }).pipe(
          Layer.provideMerge(
            Layer.mock(ResourceCleanupService.ResourceCleanupService)({
              cleanupTerminals: () => record("terminals"),
              trackThread: () => undefined,
            }),
          ),
        ),
      ),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        endLeft: (owner) => record("threadId" in owner ? owner.threadId : "account"),
      }),
    );
    assert.deepEqual(yield* Ref.get(events), ["terminals", threadId]);
  }),
);

it.effect("prepares the workspace of a run a restart starts over", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const restartedRunId = RunId.make("run:effect-worker-restart:started-over");
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        // The continuation was dispatched before a crash cut its preparation.
        getThreadRecords: () =>
          Effect.succeed({
            thread: { projectId: "project:effect-worker" },
            // The continuation reads its source run, as a real projection lists it.
            runs: [],
            messages: [{ id: `message:restart-continuation:${runId}`, runId: restartedRunId }],
          } as never),
        recoverDelegatedTask: () => Effect.void,
      },
    }).pipe(
      Layer.provideMerge(
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          prepareRun: (input) =>
            Ref.update(events, (current) => [
              ...current,
              `prepare:${input.runId}:${input.commandId}`,
            ]),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({
        id: `effect:restart-continuation:${runId}`,
        commandId: CommandId.make("command:restart-prepare"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
        status: "running",
        attemptCount: 1,
        availableAt: now,
        leaseOwner: "test-worker",
        leaseExpiresAt: now,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        lastError: null,
      });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(events), [
      `prepare:${restartedRunId}:command:restart-continuation:${runId}`,
    ]);
  }),
);

it.effect("requeues a claim when a pre-execution worker check fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-pre-execution-failure";
    const workerId = "worker-pre-execution-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-pre-execution-failure"),
      threadId: ThreadId.make("thread:worker-pre-execution-failure"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make<
      ReadonlyArray<{
        readonly effectId: string;
        readonly workerId: string;
        readonly error: string;
        readonly delayMs: number;
      }>
    >([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      get: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "get",
            effectId,
            cause: "simulated cancellation-state read failure",
          }),
        ),
      retry: (input) =>
        Ref.update(retries, (existing) => [...existing, input]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.include(Cause.pretty(exit.cause), "simulated cancellation-state read failure");
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    const retry = (yield* Ref.get(retries))[0];
    assert.isDefined(retry);
    assert.equal(retry.effectId, effectId);
    assert.equal(retry.workerId, workerId);
    assert.equal(retry.delayMs, 0);
    assert.include(retry.error, "simulated cancellation-state read failure");
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-requeue-lock-timeout"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeedSome(claimedEffect),
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Effect.gen(function* () {
          if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
            yield* Deferred.succeed(firstLockTimeout, undefined);
            return yield* new EffectOutbox.EffectOutboxError({
              operation: "retry",
              effectId,
              cause: new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError({ cause: null }),
              }),
            });
          }
          yield* Ref.set(requeued, true);
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
  }),
);

it.effect.each([
  { name: "requeue", request: { type: "provider-runtime.continue", sourceRunId: runId } },
  { name: "terminalize", request: { type: "provider-turn.start", runId } },
] as const)("interrupts $name settlement retries when the worker shuts down", ({ request }) =>
  Effect.gen(function* () {
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request,
    };
    const settlementStarted = yield* Deferred.make<void>();
    const releaseLock = yield* Ref.make(false);
    const lockedWrite = Effect.gen(function* () {
      yield* Deferred.succeed(settlementStarted, undefined);
      // An in-flight database write can finish its own wait before noticing shutdown.
      yield* Effect.sleep(Duration.millis(1));
      if (yield* Ref.get(releaseLock)) return true;
      return yield* new EffectOutbox.EffectOutboxError({
        operation: "settlement",
        effectId: claimedEffect.id,
        cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
      });
    });
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: ({ lane }) =>
        lane === "all" ? Effect.succeedSome(claimedEffect) : Effect.succeedNone,
      get: () => Effect.succeedSome(claimedEffect),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () => Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "succeed" })),
      retry: () => lockedWrite,
      fail: () => lockedWrite,
      nextClaimableAt: Effect.succeedNone,
      awaitAvailable: Effect.never,
      reservedLanes: Effect.succeed(idleReservedLanes),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "test-worker" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(settlementStarted);
    const shutdown = yield* Fiber.interrupt(daemon).pipe(
      Effect.timeoutOption(Duration.millis(100)),
      Effect.forkChild,
    );
    yield* TestClock.adjust(Duration.millis(100));
    const stopped = yield* Fiber.join(shutdown);
    yield* Ref.set(releaseLock, true);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Fiber.await(daemon);
    assert.isTrue(Option.isSome(stopped));
  }),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-cancellation-registration-race"),
      threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      awaitCancellation: () => {
        cancellationArmed = true;
        return Deferred.await(signal);
      },
      get: () =>
        Effect.gen(function* () {
          // Model a cancellation commit immediately after this durable read
          // took its snapshot. Its process-local signal is only delivered when
          // the worker registered the waiter before starting the read.
          if (cancellationArmed) {
            yield* Deferred.succeed(signal, undefined);
          }
          return Option.some(claimedEffect);
        }),
      clearCancellation: () => Effect.void,
      succeed: () => Ref.update(settlementCount, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalErrors = yield* Ref.make<ReadonlyArray<string>>([]);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      get: () => Effect.succeed(Option.some(claimedEffect)),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated success settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: ({ error }) =>
        Ref.update(terminalErrors, (existing) => [...existing, error]).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const terminalError = (yield* Ref.get(terminalErrors))[0];
    assert.isDefined(terminalError);
    assert.include(terminalError, "after execution started");
    assert.include(terminalError, "simulated success settlement failure");
  }),
);

it.effect("requeues a replay-safe claim when success settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-replay-safe-settlement-failure";
    const workerId = "worker-replay-safe-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-replay-safe-settlement-failure"),
      threadId: ThreadId.make("thread:worker-replay-safe-settlement-failure"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retries = yield* Ref.make(0);
    const terminalizations = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      get: () => Effect.succeed(Option.some(claimedEffect)),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.fail(
          new EffectOutbox.EffectOutboxError({
            operation: "succeed",
            effectId,
            cause: "simulated replay-safe settlement failure",
          }),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      fail: () => Ref.update(terminalizations, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(retries), 1);
    assert.equal(yield* Ref.get(terminalizations), 0);
  }),
);

it.effect("keeps a process-bound executor failure retryable when retry settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-process-bound-retry-settlement-failure";
    const workerId = "worker-process-bound-retry-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-process-bound-retry-settlement-failure"),
      threadId: ThreadId.make("thread:worker-process-bound-retry-settlement-failure"),
      request: {
        type: "provider-turn.start",
        runId: RunId.make("run:worker-process-bound-retry-settlement-failure"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const retryAttempts = yield* Ref.make(0);
    const terminalizations = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      get: () => Effect.succeed(Option.some(claimedEffect)),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      retry: () =>
        Ref.updateAndGet(retryAttempts, (count) => count + 1).pipe(
          Effect.flatMap((attempt) =>
            attempt === 1
              ? Effect.fail(
                  new EffectOutbox.EffectOutboxError({
                    operation: "retry",
                    effectId,
                    cause: "simulated retry settlement failure",
                  }),
                )
              : Effect.succeed(true),
          ),
        ),
      fail: () => Ref.update(terminalizations, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: claimedEffect.request.type,
              cause: "simulated provider execution failure",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(retryAttempts), 2);
    assert.equal(yield* Ref.get(terminalizations), 0);
  }),
);

it.effect("keeps a max-attempt replay-safe failure terminal when fail settlement fails", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectId = "effect:worker-replay-safe-terminal-settlement-failure";
    const workerId = "worker-replay-safe-terminal-settlement-failure";
    const claimedEffect: EffectOutbox.OrchestrationEffectV2 = {
      id: effectId,
      commandId: CommandId.make("command:worker-replay-safe-terminal-settlement-failure"),
      threadId: ThreadId.make("thread:worker-replay-safe-terminal-settlement-failure"),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 5,
      availableAt: now,
      leaseOwner: workerId,
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    };
    const failAttempts = yield* Ref.make(0);
    const retries = yield* Ref.make(0);
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(claimedEffect)),
      get: () => Effect.succeed(Option.some(claimedEffect)),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      fail: () =>
        Ref.updateAndGet(failAttempts, (count) => count + 1).pipe(
          Effect.flatMap((attempt) =>
            attempt === 1
              ? Effect.fail(
                  new EffectOutbox.EffectOutboxError({
                    operation: "fail",
                    effectId,
                    cause: "simulated terminal settlement failure",
                  }),
                )
              : Effect.succeed(true),
          ),
        ),
      retry: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: claimedEffect.request.type,
              cause: "simulated terminal cleanup failure",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId, maxAttempts: 5 }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(failAttempts), 2);
    assert.equal(yield* Ref.get(retries), 0);
  }),
);

it.effect("uses durable deadlines, notifications, and a slow liveness poll", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const available = yield* Queue.unbounded<void>();
    const now = yield* DateTime.now;
    const nextClaimableAt = yield* Ref.make<Option.Option<DateTime.Utc>>(
      Option.some(DateTime.add(now, { milliseconds: 100 })),
    );
    const worker = EffectWorker.OrchestrationEffectWorkerV2.of({
      awaitWork: Queue.take(available),
      reservedLanes: Effect.succeed(idleReservedLanes),
      runRecoveryOnce: Effect.succeed(false),
      runOnce: Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(attempts, (current) => current + 1);
        if (count === 2) {
          yield* Ref.set(nextClaimableAt, Option.some(DateTime.add(now, { milliseconds: 5_000 })));
        }
        if (count === 3) yield* Ref.set(nextClaimableAt, Option.none());
        return false;
      }),
      nextClaimableAt: Ref.get(nextClaimableAt),
      drain: () => Effect.succeed(0),
    });
    const awaitAttempts = Effect.fnUntraced(function* (expected: number) {
      while ((yield* Ref.get(attempts)) < expected) {
        yield* Effect.yieldNow;
      }
    });

    yield* EffectWorker.runDaemonWithOptions({
      concurrency: 1,
      livenessPollIntervalMs: 1_000,
    }).pipe(
      Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, worker),
      Effect.forkScoped,
    );

    yield* awaitAttempts(1);
    yield* TestClock.adjust("99 millis");
    assert.equal(yield* Ref.get(attempts), 1);

    yield* TestClock.adjust("1 millis");
    yield* awaitAttempts(2);
    yield* TestClock.adjust("999 millis");
    assert.equal(yield* Ref.get(attempts), 2);

    yield* Queue.offer(available, undefined);
    yield* awaitAttempts(3);
    yield* TestClock.adjust("999 millis");
    assert.equal(yield* Ref.get(attempts), 3);

    yield* TestClock.adjust("1 millis");
    yield* awaitAttempts(4);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("does not hot-loop when a claim fails", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const now = yield* DateTime.now;
    const worker = EffectWorker.OrchestrationEffectWorkerV2.of({
      awaitWork: Effect.never,
      reservedLanes: Effect.succeed(idleReservedLanes),
      runRecoveryOnce: Effect.succeed(false),
      runOnce: Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(
          new EffectWorker.OrchestrationEffectWorkerError({
            operation: "claim",
            cause: "simulated database failure",
          }),
        ),
      ),
      nextClaimableAt: Effect.succeed(Option.some(now)),
      drain: () => Effect.succeed(0),
    });

    yield* EffectWorker.runDaemonWithOptions({
      concurrency: 1,
      livenessPollIntervalMs: 1_000,
    }).pipe(
      Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, worker),
      Effect.forkScoped,
    );

    while ((yield* Ref.get(attempts)) < 1) yield* Effect.yieldNow;
    yield* TestClock.adjust("999 millis");
    assert.equal(yield* Ref.get(attempts), 1);
    yield* TestClock.adjust("1 millis");
    while ((yield* Ref.get(attempts)) < 2) yield* Effect.yieldNow;
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("backs off briefly when a due deadline loses a claim race", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const now = yield* DateTime.now;
    const worker = EffectWorker.OrchestrationEffectWorkerV2.of({
      awaitWork: Effect.never,
      reservedLanes: Effect.succeed(idleReservedLanes),
      runRecoveryOnce: Effect.succeed(false),
      runOnce: Ref.update(attempts, (count) => count + 1).pipe(Effect.as(false)),
      nextClaimableAt: Effect.succeed(Option.some(now)),
      drain: () => Effect.succeed(0),
    });

    yield* EffectWorker.runDaemonWithOptions({
      concurrency: 1,
      livenessPollIntervalMs: 1_000,
    }).pipe(
      Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, worker),
      Effect.forkScoped,
    );

    while ((yield* Ref.get(attempts)) < 1) yield* Effect.yieldNow;
    yield* TestClock.adjust("24 millis");
    assert.equal(yield* Ref.get(attempts), 1);
    yield* TestClock.adjust("1 millis");
    while ((yield* Ref.get(attempts)) < 2) yield* Effect.yieldNow;
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("safely retries after replacement cleanup succeeds and start fails", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const failFirstStart = yield* Ref.make(true);
    const effect = restartEffect(now, {
      type: "replace",
      replacementProviderSessionId: replacementSessionId,
    });
    const layer = layerExecutorFor({ events, failFirstStart });

    const first = yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      return yield* Effect.exit(executor.execute(effect, { willRetry: true }));
    }).pipe(Effect.provide(layer));
    assert.isTrue(Exit.isFailure(first));

    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(effect);
    }).pipe(Effect.provide(layer));

    assert.deepEqual(yield* Ref.get(events), [
      `interrupt:${replacementSessionId}`,
      "detach",
      "start",
      `interrupt:${replacementSessionId}`,
      "detach",
      "start",
    ]);
  }),
);

it.effect("ends the run when the turn before it could not be stopped on the last try", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const effect = restartEffect(yield* DateTime.now, { type: "detach" });
    const layer = layerExecutorFor({
      events,
      stopBeforeRestart: (request) =>
        Effect.fail(
          new ProviderTurnControlService.ProviderTurnControlError({
            threadId: request.threadId,
            operation: "restart",
            providerTurnId: request.providerTurnId,
            cause: "the provider refused the interrupt",
          }),
        ),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* Effect.flip(executor.execute(effect, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(events), []);
      yield* Effect.flip(executor.execute(effect, { willRetry: false }));
      assert.deepEqual(yield* Ref.get(events), [`abandon:${runId}`]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a restarted turn's start knows which try it is", () =>
  Effect.gen(function* () {
    const attempts: Array<number | undefined> = [];
    const layer = layerExecutorFor({
      events: yield* Ref.make<ReadonlyArray<string>>([]),
      start: ({ attempt }) => Effect.sync(() => void attempts.push(attempt)),
    });
    const effect = restartEffect(yield* DateTime.now, { type: "detach" });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute({ ...effect, attemptCount: 2 }, { willRetry: true });
    }).pipe(Effect.provide(layer));
    assert.deepEqual(attempts, [2]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = layerExecutorFor({
      events,
      continueAfterRestart: true,
      threads: {
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      },
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      leaseExpiresAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["confirmed", "unconfirmed", "failed"] as const)(
  "a native subagent stop only repairs %s provider evidence",
  (outcome) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        interrupt: (input) => {
          assert.equal(input.subagent?.nativeTaskId, "native-task");
          return Ref.update(events, (current) => [...current, "stop-child"]).pipe(
            Effect.andThen(
              outcome === "failed"
                ? new ProviderTurnControlService.ProviderTurnControlError({
                    threadId,
                    providerTurnId,
                    operation: "interrupt",
                    cause: "SDK stop failed",
                  })
                : Effect.succeed(
                    outcome === "confirmed"
                      ? {
                          status: "cancelled" as const,
                          completedAt: now,
                          result: "Stopped by Claude",
                        }
                      : undefined,
                  ),
            ),
          );
        },
        threads: {
          dispatch: (command) => {
            assert.equal(command.type, "thread.background-work.settle");
            if (command.type === "thread.background-work.settle") {
              assert.equal(command.subagent?.id, "subagent");
              assert.deepEqual(command.subagent?.outcome, {
                status: "cancelled",
                completedAt: now,
                result: "Stopped by Claude",
              });
            }
            return Ref.update(events, (current) => [...current, "settle-child"]).pipe(
              Effect.as({ sequence: 1, storedEvents: [] }),
            );
          },
        },
      });
      const execution = yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.interrupt",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            subagent: { id: NodeId.make("subagent"), nativeTaskId: "native-task" },
          },
        });
      }).pipe(Effect.provide(layer), Effect.exit);
      assert.equal(Exit.isFailure(execution), outcome === "failed");
      assert.deepEqual(
        yield* Ref.get(events),
        outcome === "confirmed" ? ["stop-child", "settle-child"] : ["stop-child"],
      );
    }),
);

it.effect.each([true, false])(
  "does not start a follow-up for a native-only steer (turn completed: %s)",
  (turnCompleted) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const layer = layerExecutorFor({
        events,
        steer: () =>
          Effect.fail(
            new ProviderTurnControlService.ProviderTurnControlError({
              threadId,
              operation: "steer",
              providerTurnId,
              turnCompleted,
              queueFollowUp: !turnCompleted,
              cause: "Steering is no longer available.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.steer",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            messageId: MessageId.make("message:native-only"),
            steerExistingOnly: true,
          },
        });
      }).pipe(Effect.provide(layer));
      assert.deepEqual(yield* Ref.get(events), []);
    }),
);

it.effect.each(["pending", "replayed", "failed", "unconfirmed"] as const)(
  "a rearmed steer effect respects its %s delivery record",
  (state) =>
    Effect.gen(function* () {
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const messageId = MessageId.make("message:rearmed-steer");
      const layer = layerExecutorFor({
        events,
        steer: () =>
          Effect.fail(
            new ProviderTurnControlService.ProviderTurnControlError({
              threadId,
              operation: "steer",
              providerTurnId,
              turnCompleted: true,
              cause: "Previous turn ended",
            }),
          ),
        threads: {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { deletedAt: null },
              runs: [{ id: runId, status: "cancelled" }],
              messages: [
                {
                  id: messageId,
                  runId,
                  text: "Steer",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                },
              ],
              turnItems: [
                {
                  type: "user_message",
                  messageId,
                  runId,
                  inputIntent: "steer",
                  status:
                    state === "pending" ? "pending" : state === "failed" ? "failed" : "completed",
                  ...(state === "replayed"
                    ? { steerDeliveryRunId: RunId.make("run:continued") }
                    : {}),
                },
              ],
            } as never),
          dispatch: (command) =>
            Ref.update(events, (ids) => [
              ...ids,
              command.type === "message.dispatch" ? command.messageId : command.type,
            ]).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
        },
      });
      const now = yield* DateTime.now;
      yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
        executor.execute({
          ...restartEffect(now, { type: "detach" }),
          request: {
            type: "provider-turn.steer",
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
            messageId,
          },
        }),
      ).pipe(Effect.provide(layer));
      assert.deepEqual(yield* Ref.get(events), state === "unconfirmed" ? [messageId] : []);
    }),
);

it.effect("notes a message Stop left unread once a locked database is free again", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const messageId = MessageId.make("message:unread-at-stop");
    let locked = true;
    const layer = layerExecutorFor({
      events,
      steer: () =>
        Effect.fail(
          new ProviderTurnControlService.ProviderTurnControlError({
            threadId,
            operation: "steer",
            providerTurnId,
            turnCompleted: true,
            cause: "Previous turn ended",
          }),
        ),
      threads: {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { deletedAt: null },
            runs: [{ id: runId, ordinal: 1, status: "interrupted" }],
            messages: [
              {
                id: messageId,
                runId,
                text: "Steer",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
                createdAt: 0,
              },
            ],
            turnItems: [
              { type: "run_interrupt_request", runId },
              {
                type: "user_message",
                messageId,
                runId,
                inputIntent: "steer",
                status: "completed",
              },
            ],
          } as never),
        dispatch: (command) =>
          Effect.suspend(() => {
            if (!locked)
              return Ref.update(events, (ids) => [...ids, command.type]).pipe(
                Effect.as({ sequence: 1, storedEvents: [] }),
              );
            locked = false;
            return Effect.fail(
              new Orchestrator.OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              }),
            );
          }),
      },
    });
    const now = yield* DateTime.now;
    const execution = yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
      executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.steer",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
          messageId,
        },
      }),
    ).pipe(Effect.provide(layer), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(execution);
    assert.deepEqual(yield* Ref.get(events), ["message.dispatch"]);
  }),
);

it.effect("gives up a steer its failed turn never answers, also after a read that failed", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const messageId = MessageId.make("message:never-answered");
    let reads = 0;
    const layer = layerExecutorFor({
      events,
      steer: () => Effect.never,
      threads: {
        getThreadRecords: () =>
          Effect.suspend(() =>
            reads++ === 0
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({ threadId, cause: "locked" }),
                )
              : Effect.succeed({
                  runs: [{ id: runId, status: "failed" }],
                  messages: [{ id: messageId, runId }],
                } as never),
          ),
      },
    });
    const now = yield* DateTime.now;
    const execution = yield* EffectWorker.OrchestrationEffectExecutorV2.use((executor) =>
      executor.execute({
        ...restartEffect(now, { type: "detach" }),
        request: {
          type: "provider-turn.steer",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
          messageId,
        },
      }),
    ).pipe(Effect.provide(layer), Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("20 seconds");
    assert.isDefined(execution.pollUnsafe(), "the chat's later work still waits behind it");
  }),
);

it.effect("does not retry an unanswered Codex steer that may already have been accepted", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const workerId = "worker:unanswered-steer";
    const effect = {
      ...restartEffect(now, { type: "detach" }),
      request: {
        type: "provider-turn.steer" as const,
        providerSessionId: oldSessionId,
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:unanswered-steer"),
      },
    };
    const settlements: Array<string> = [];
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: () => Effect.succeed(Option.some(effect)),
      get: () => Effect.succeed(Option.some(effect)),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () =>
        Effect.sync(() => {
          settlements.push("succeeded");
          return true;
        }),
      retry: () =>
        Effect.sync(() => {
          settlements.push("retried");
          return true;
        }),
    });
    const layerExecutor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
      execute: () =>
        Effect.fail(
          new EffectWorker.OrchestrationEffectExecutionError({
            effectId: effect.id,
            effectType: effect.request.type,
            cause: new ProviderTurnControlService.ProviderTurnControlError({
              threadId,
              operation: "steer",
              providerTurnId,
              cause: new ProviderAdapter.ProviderAdapterSteerRunError({
                driver: ProviderDriverKind.make("codex"),
                providerThreadId,
                providerTurnId,
                cause: new CodexAppServerUnresponsiveError({ method: "turn/steer" }),
              }),
            }),
          }),
        ),
    });
    yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce),
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId }).pipe(
          Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
        ),
      ),
    );
    assert.deepEqual(settlements, ["succeeded"]);
  }),
);

it.effect("acknowledges a board steer only after the existing provider turn accepts it", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const board = yield* TeamBoard.TeamBoard;
    // A notice only reaches a member of a live team: two subagents in one repository.
    yield* board.updateTeam({
      leadId: ThreadId.make("thread:effect-worker-lead"),
      repo: "repo",
      members: [
        {
          name: "Sol",
          threadId,
          taskId: NodeId.make("task:effect-worker-sol"),
          runId,
          cwd: "/worktrees/sol",
          worktree: true,
        },
        {
          name: "Neon",
          threadId: ThreadId.make("thread:effect-worker-sibling"),
          taskId: NodeId.make("task:effect-worker-neon"),
          runId: RunId.make("run:effect-worker-sibling"),
          cwd: "/worktrees/neon",
          worktree: true,
        },
      ],
    });
    yield* board.queueNotice({ threadId, runId }, "Board information");
    const notice = Option.getOrThrow(yield* Stream.runHead(board.notices));
    let accepted = false;
    const record = (event: string) => Ref.update(events, (rows) => [...rows, event]);
    const executor = layerExecutorFor({
      events,
      steer: () =>
        record("steer").pipe(
          Effect.andThen(
            Effect.suspend(() =>
              accepted
                ? Effect.void
                : Effect.fail(
                    new ProviderTurnControlService.ProviderTurnControlError({
                      threadId,
                      operation: "steer",
                      providerTurnId,
                      turnCompleted: true,
                      cause: "Turn ended before delivery.",
                    }),
                  ),
            ),
          ),
        ),
    }).pipe(Layer.provide(Layer.succeed(TeamBoard.TeamBoard, board)));
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const request = worker.execute({
        ...restartEffect(now, { type: "detach" }),
        commandId: CommandId.make(`team-board:${notice.id}`),
        request: {
          type: "provider-turn.steer",
          providerSessionId: oldSessionId,
          providerThreadId,
          providerTurnId,
          messageId: MessageId.make(`team-board:${notice.id}`),
          steerExistingOnly: true,
        },
      });
      yield* request;
      assert.isTrue(board.hasNotices(threadId));
      accepted = true;
      yield* request;
      assert.isFalse(board.hasNotices(threadId));
      yield* request;
    }).pipe(Effect.provide(executor));
    assert.deepEqual(yield* Ref.get(events), ["steer", "steer"]);
  }).pipe(
    Effect.provide(
      TeamBoard.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "team-board-steer-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect.each([
  ["missing", null, 0],
  ["linked to another chat since", { threadLink: { memberIds: [] } }, 0],
  ["unlinked", {}, 1],
] as const)("a created-chat failure notice with its creator %s", ([, creator, expected]) =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    let dispatches = 0;
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
      Effect.provide(
        layerExecutorFor({
          events,
          threads: {
            getThreadShell: (id) =>
              Effect.succeed(
                creator === null ? null : { ...liveThreadShell(id), ...(creator as object) },
              ),
            mayHaveThreadLink: () => Effect.succeed(false),
            dispatch: () =>
              Effect.sync(() => {
                dispatches += 1;
                return { sequence: 0, storedEvents: [] };
              }),
          },
        }),
      ),
    );
    const effect = {
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request: {
        type: "created-chat.failure" as const,
        creatorThreadId: ThreadId.make("creator"),
        title: "Created chat",
        error: "Budget exhausted",
      },
    };
    yield* executor.execute(effect);
    assert.equal(dispatches, expected);
  }),
);

it.effect.each([
  ["linked to another chat since", { threadLink: { memberIds: [] } }, 0],
  ["unlinked", {}, 1],
] as const)(
  "a created-chat failure and a thread-send completion with their reader %s",
  ([, reader, expected]) =>
    Effect.gen(function* () {
      const creatorId = ThreadId.make("creator-link-check");
      const targetId = ThreadId.make("target-link-check");
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      let dispatches = 0;
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
        Effect.provide(
          layerExecutorFor({
            events,
            threads: {
              getThreadShell: (id) =>
                Effect.succeed({ ...liveThreadShell(id), ...(reader as object) }),
              mayHaveThreadLink: () => Effect.succeed(false),
              getThreadRecords: () =>
                Effect.succeed({
                  messages: [{ id: MessageId.make("send-msg"), runId, role: "user" }],
                  runs: [{ id: runId, ordinal: 1, status: "completed" }],
                  turnItems: [],
                } as never),
              dispatch: () =>
                Effect.sync(() => {
                  dispatches += 1;
                  return { sequence: 0, storedEvents: [] };
                }),
            },
          }),
        ),
      );
      const now = yield* DateTime.now;
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        threadId: targetId,
        request: {
          type: "created-chat.failure" as const,
          creatorThreadId: creatorId,
          title: "Created chat",
          error: "Budget exhausted",
        },
      });
      yield* executor.execute({
        ...restartEffect(now, { type: "detach" }),
        threadId: targetId,
        request: {
          type: "thread-send.complete" as const,
          runId,
          assignedRunId: runId,
          messageId: MessageId.make("send-msg"),
          senderThreadId: creatorId,
        },
      });
      assert.equal(dispatches, expected * 2);
    }),
);

it.effect("delivers secret answers through the quiet server mailbox", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const dispatched: unknown[] = [];
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2.pipe(
      Effect.provide(
        layerExecutorFor({
          events,
          threads: {
            getThreadShell: () => Effect.succeed({ archivedAt: null, deletedAt: null } as never),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: 0, storedEvents: [] };
              }),
          },
        }),
      ),
    );
    yield* executor.execute({
      ...restartEffect(yield* DateTime.now, { type: "detach" }),
      request: {
        type: "secret-request.answered",
        turnItemId: TurnItemId.make("secret"),
        text: 'The user declined "API key".',
      },
    });
    assert.lengthOf(dispatched, 1);
    assert.include(dispatched[0] as object, {
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
    });
  }),
);

it.effect("takes other chats' effects while one waits in a Workstation model's line", () =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const effectFor = (name: string): EffectOutbox.OrchestrationEffectV2 => ({
      id: `effect:${name}`,
      commandId: CommandId.make(`command:${name}`),
      threadId: ThreadId.make(`thread:${name}`),
      request: { type: "terminal.cleanup" },
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: "worker-workstation-line",
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    });
    const claims = [effectFor("waiting-for-a-slot"), effectFor("other-chat")];
    const otherRan = yield* Deferred.make<void>();
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: ({ lane }) =>
        lane === "all"
          ? Effect.sync(() => Option.fromNullishOr(claims.shift()))
          : Effect.succeedNone,
      nextClaimableAt: Effect.succeedNone,
      awaitAvailable: Effect.never,
      reservedLanes: Effect.succeed(idleReservedLanes),
      get: (id) => Effect.succeedSome(effectFor(id.replace("effect:", ""))),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: () => Effect.succeed(true),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          effect.id === "effect:waiting-for-a-slot"
            ? // A turn start that has to wait in line hands its slot back and waits on.
              Effect.flatMap(EffectWorkerSlot, (slot) => slot.release).pipe(
                Effect.andThen(Effect.never),
              )
            : Deferred.succeed(otherRan, undefined).pipe(Effect.asVoid),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "worker-workstation-line" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );
    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    // No clock moves: the one slot took the other chat's effect without its 30 s wait.
    yield* Deferred.await(otherRan);
    yield* Fiber.interrupt(daemon);
  }),
);

it.effect.each([
  { type: "provider-turn.start" },
  { type: "checkpoint.capture", scopeId: CheckpointScopeId.make("scope:storm") },
] as const)("runs every chat's $type at once, however few worker slots there are", (work) =>
  Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const chats = 60;
    const effectFor = (
      name: string,
      request: EffectOutbox.OrchestrationEffectRequestV2,
    ): EffectOutbox.OrchestrationEffectV2 => ({
      id: `effect:${name}`,
      commandId: CommandId.make(`command:${name}`),
      threadId: ThreadId.make(`thread:${name}`),
      request,
      status: "running",
      attemptCount: 1,
      availableAt: now,
      leaseOwner: "worker-start-storm",
      leaseExpiresAt: now,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      lastError: null,
    });
    const claims = Array.from({ length: chats }, (_, index) =>
      effectFor(`start-${index}`, { ...work, runId: RunId.make(`run:start-${index}`) }),
    );
    const claimed: Array<string> = [];
    const settled: Array<string> = [];
    const everyoneStarting = yield* Deferred.make<void>();
    const everyoneSettled = yield* Deferred.make<void>();
    let starting = 0;
    const layerOutbox = Layer.mock(EffectOutbox.EffectOutboxV2)({
      claimNext: ({ lane }) =>
        lane === "all"
          ? Effect.sync(() => {
              const next = claims.shift();
              if (next !== undefined) claimed.push(next.id);
              return Option.fromNullishOr(next);
            })
          : Effect.succeedNone,
      nextClaimableAt: Effect.succeedNone,
      awaitAvailable: Effect.never,
      reservedLanes: Effect.succeed(idleReservedLanes),
      get: (id) =>
        Effect.succeedSome(effectFor(id.replace("effect:", ""), { type: "terminal.cleanup" })),
      awaitCancellation: () => Effect.never,
      clearCancellation: () => Effect.void,
      succeed: ({ effectId }) =>
        Effect.sync(() => {
          settled.push(effectId);
          return settled.length === chats;
        }).pipe(
          Effect.tap((all) => (all ? Deferred.succeed(everyoneSettled, undefined) : Effect.void)),
          Effect.as(true),
        ),
    });
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        // Each start only gets through once all of them are under way.
        execute: () =>
          Effect.suspend(() => {
            starting += 1;
            return starting === chats
              ? Deferred.succeed(everyoneStarting, undefined)
              : Deferred.await(everyoneStarting);
          }).pipe(Effect.asVoid),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "worker-start-storm" }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );
    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    // No clock moves: one slot started them all without its 30 s wait per effect.
    yield* Deferred.await(everyoneSettled);
    yield* Fiber.interrupt(daemon);

    assert.deepStrictEqual(
      claimed,
      Array.from({ length: chats }, (_, index) => `effect:start-${index}`),
    );
    // Every effect still settles its own row, once.
    assert.strictEqual(new Set(settled).size, chats);
  }),
);

it.effect("keeps one chat's starts in order while other chats start beside it", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const chats = ["one", "two", "three"];
    const starts = 4;
    // Interleaved, as sends to several chats arrive.
    yield* outbox.enqueue(
      Array.from({ length: starts }, (_, start) => start).flatMap((start) =>
        chats.map((chat) => ({
          id: `effect:${chat}:${start}`,
          commandId: CommandId.make(`command:${chat}:${start}`),
          threadId: ThreadId.make(`thread:${chat}`),
          request: {
            type: "provider-turn.start" as const,
            runId: RunId.make(`run:${chat}:${start}`),
          },
        })),
      ),
    );
    const begun: Array<string> = [];
    const running = new Set<string>();
    const overlaps: Array<string> = [];
    const everyChatStarted = yield* Deferred.make<void>();
    const everythingEnded = yield* Deferred.make<void>();
    let ended = 0;
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: (effect) =>
          Effect.gen(function* () {
            if (running.has(effect.threadId)) overlaps.push(effect.id);
            running.add(effect.threadId);
            begun.push(effect.id);
            // The first starts only get through once every chat has one under way.
            if (running.size === chats.length) yield* Deferred.succeed(everyChatStarted, undefined);
            yield* Deferred.await(everyChatStarted);
            yield* Effect.yieldNow;
            running.delete(effect.threadId);
            ended += 1;
            if (ended === chats.length * starts)
              yield* Deferred.succeed(everythingEnded, undefined);
          }),
      }),
    );
    const daemon = yield* EffectWorker.runDaemonWithOptions({ concurrency: 1 }).pipe(
      Effect.provide(
        EffectWorker.layerWithOptions({ workerId: "worker-chat-order" }).pipe(
          Layer.provide(layerExecutor),
        ),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(everythingEnded);
    yield* Fiber.interrupt(daemon);

    assert.deepStrictEqual(overlaps, []);
    for (const chat of chats) {
      assert.deepStrictEqual(
        begun.filter((id) => id.startsWith(`effect:${chat}:`)),
        Array.from({ length: starts }, (_, start) => `effect:${chat}:${start}`),
      );
    }
  }).pipe(
    Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
