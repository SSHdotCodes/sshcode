import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeDns from "node:dns";
import { vi } from "vite-plus/test";
import { InternetReach, ProviderReach } from "../provider/internetReach.ts";
import { interruptThreadTurn } from "../../../../packages/client-runtime/src/operations/commands.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../../../../packages/client-runtime/src/connection/model.ts";
import * as EnvironmentSupervisor from "../../../../packages/client-runtime/src/connection/supervisor.ts";
import type { RpcSession } from "../../../../packages/client-runtime/src/rpc/session.ts";
import type { WsRpcProtocolClient } from "../../../../packages/client-runtime/src/rpc/protocol.ts";
import * as Crypto from "effect/Crypto";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EffectWorker from "./EffectWorker.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CommandId,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  RuntimeRequestId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { waitsForInternet } from "./DelegatedTaskProgress.ts";
import {
  makeProviderReachTarget,
  makeReachesProvider,
  nextAutomaticProviderRetry,
  providerHost,
  retryAfterProviderFailure,
} from "./ProviderRetry.ts";
import { providerRetryCommand, sweep, uncertainRequest } from "./ProviderRetryWorker.ts";
import { withUnreadMessages } from "./MidTurnMessageReplay.ts";
import { signInResumeCommand } from "./SignInRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { turnWait, turnWaitClock, turnWaitLabel } from "@t3tools/shared/chatControls";
import { automaticProviderRetryPresentation } from "@t3tools/shared/orchestrationV2ThreadError";

import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { acpRegistryPromptFailure } from "@t3tools/provider-acp-registry/testing";
import * as AcpErrors from "effect-acp/errors";

const networkFailure = makeProviderFailure({
  class: "provider_error",
  message: "Unable to connect to API: SSL certificate hostname mismatch",
});
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-6.1" };
const failure: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  code: "serverOverloaded",
  retryable: true,
  message: "Selected model is at capacity. Please try a different model",
};
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Retry scheduling must not call a real provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const step = {
  ...adapter,
  instanceId: ProviderInstanceId.make("stepCode"),
  driver: ProviderDriverKind.make("stepCode"),
};
const database = SqlitePersistence.layerMemory;
const testRuntime = (runContinuationWorker: boolean) =>
  ThreadManagement.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        ProjectionStore.layer.pipe(Layer.provide(database)),
        EffectOutbox.layer.pipe(Layer.provide(database)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "automatic-provider-retry" },
          ProviderAdapterRegistry.layerFromAdapters([adapter, step]),
          { databaseLayer: database, runEffectWorker: false, runContinuationWorker },
        ),
      ),
    ),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
  );

const layerTest = testRuntime(false);

const send = (threadId: ThreadId, text: string, queued = false, sender?: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
      ...(sender === undefined
        ? { createdBy: "user" as const, creationSource: "web" as const }
        : {
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            senderThreadId: sender,
            notifySenderOnCompletion: true,
          }),
    });
  });

const seedFailedRun = (
  key: string,
  queue = false,
  terminalFailure = failure,
  restart = false,
  sender?: ThreadId,
  text = "Do the work.",
  provider = adapter,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${key}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${key}`),
      threadId,
      projectId: ProjectId.make("project:automatic-provider-retry"),
      title: key,
      modelSelection: { ...modelSelection, instanceId: provider.instanceId },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* send(threadId, text, false, sender);
    if (queue) yield* send(threadId, "Keep this queued steer.", true);
    if (restart) {
      yield* send(threadId, "Second queued message", true);
      const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      yield* recovery.reconcile("startup");
      yield* continueRestartedRun({ threadId, sourceRunId: first.id });
    }
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = restart
      ? projection.runs.find((r) => r.restartContinuationOfRunId !== undefined)!
      : projection.runs[0]!;
    const automaticProviderRetry = nextAutomaticProviderRetry(terminalFailure, undefined, now)!;
    const source = {
      ...run,
      status: "failed" as const,
      startedAt: now,
      completedAt: now,
      automaticProviderRetry,
    };
    const thread = projection.providerThreads.find((thread) => thread.id === run.providerThreadId)!;
    const eventBase = { threadId, runId: run.id, occurredAt: now };
    const error = {
      id: TurnItemId.make(`error:${key}`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerThreadId: run.providerThreadId,
      providerTurnId: ProviderTurnId.make(`turn:${key}`),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 3,
      status: "failed" as const,
      title: "Provider error",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "error" as const,
      failure: terminalFailure,
      automaticProviderRetry,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      { ...eventBase, id: EventId.make(`failed:${key}`), type: "run.updated", payload: source },
      {
        ...eventBase,
        id: EventId.make(`thread-ready:${key}`),
        type: "provider-thread.updated",
        payload: {
          ...thread,
          status: "idle",
          nativeThreadRef: {
            driver: provider.driver,
            nativeId: `native:${key}`,
            strength: "strong",
          },
        },
      },
      { ...eventBase, id: EventId.make(`error:${key}`), type: "turn-item.updated", payload: error },
      {
        ...eventBase,
        id: EventId.make(`tool:${key}`),
        type: "turn-item.updated",
        payload: {
          ...error,
          id: TurnItemId.make(`tool:${key}`),
          type: "command_execution",
          ordinal: 2,
          status: "completed",
          input: "already completed side effect",
          output: "done",
          exitCode: 0,
        },
      },
    ];
    yield* sink.write({ events });
    return { source, threadId, error };
  });

it.effect("a turn a restart cut goes on, though its chat was about to settle by itself", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:auto-settle-restart");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:auto-settle-restart"),
      threadId,
      projectId: ProjectId.make("project:automatic-provider-retry"),
      title: "Merged its pull request, then deploys",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* send(threadId, "Do the work.");
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    yield* recovery.reconcile("shutdown");
    const cut = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(cut.runs[0]!.status, "cancelled");
    yield* orchestrator
      .dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle-restart"),
        threadId,
        snapshotAt: cut.thread.updatedAt,
      })
      .pipe(Effect.exit);
    yield* continueRestartedRun({ threadId, sourceRunId: cut.runs[0]!.id });
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(runs[1]?.restartContinuationOfRunId, cut.runs[0]!.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a chat between two tries is not settled by itself, and is once no retry is due", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { source, threadId } = yield* seedFailedRun("auto-settle");
    const candidates = () =>
      projections
        .getSettlementCandidates(threadId)
        .pipe(Effect.map((threads) => threads.map((thread) => thread.id)));
    const settle = (key: string) =>
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        return yield* orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(`auto-settle:${key}`),
          threadId,
          snapshotAt: thread.updatedAt,
        });
      });
    const retry = () =>
      projections
        .getThreadRecords(threadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs[0]!.automaticProviderRetry?.status));

    yield* settle("early").pipe(Effect.flip);
    assert.equal(yield* retry(), "scheduled");
    assert.deepEqual(yield* candidates(), []);

    yield* orchestrator.dispatch({
      type: "provider-retry.cancel",
      commandId: CommandId.make("auto-settle:cancel"),
      threadId,
      runId: source.id,
    });
    assert.deepEqual(yield* candidates(), [threadId]);
    yield* settle("late");
    assert.equal((yield* projections.getThread(threadId)).settledOverride, "settled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["the chat", "the failed turn"] as const)(
  "an agent that interrupts %s between two tries ends the retry",
  (target) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { source, threadId } = yield* seedFailedRun("agent-interrupt");
      const interrupted = yield* threads.interruptThread({
        projectId: ProjectId.make("project:automatic-provider-retry"),
        commandId: CommandId.make("agent-interrupt"),
        threadId,
        ...(target === "the chat" ? {} : { runId: source.id }),
      });
      assert.equal(interrupted.type, "interrupt_requested");
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => [run.status, run.automaticProviderRetry?.status]),
        [["failed", "cancelled"]],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["the chat", "the cut turn"] as const)(
  "an agent that interrupts %s before a restart goes on with it keeps it stopped",
  (target) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const { source, threadId } = yield* seedFailedRun("agent-restart");
      yield* orchestrator.dispatch({
        type: "provider-retry.cancel",
        commandId: CommandId.make("agent-restart:cancel"),
        threadId,
        runId: source.id,
      });
      yield* send(threadId, "Go on.");
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      yield* recovery.reconcile("shutdown");
      const cut = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.equal(cut.status, "cancelled");
      const interrupted = yield* threads.interruptThread({
        projectId: ProjectId.make("project:automatic-provider-retry"),
        commandId: CommandId.make("agent-restart:interrupt"),
        threadId,
        ...(target === "the chat" ? {} : { runId: cut.id }),
      });
      assert.equal(interrupted.type, "interrupt_requested");
      assert.equal(interrupted.type === "interrupt_requested" && interrupted.run.id, cut.id);
      yield* continueRestartedRun({ threadId, sourceRunId: cut.id });
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["an agent's interrupt", false],
  ["a person's Stop", true],
] as const)(
  "%s that a restart's continuation overtook reaches that continuation",
  ([, holdQueue]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { source, threadId } = yield* seedFailedRun("overtaken", false, failure, true);
      // The interrupt was meant for the cut turn, read just before its continuation was saved.
      yield* orchestrator.dispatch({
        type: "provider-retry.cancel",
        commandId: CommandId.make("overtaken:cancel"),
        threadId,
        runId: source.id,
      });
      yield* send(threadId, "Go on.");
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      yield* recovery.reconcile("shutdown");
      const read = orchestrator.getThreadProjection(threadId);
      const cut = (yield* read).runs.findLast((run) => run.status === "cancelled")!;
      yield* continueRestartedRun({ threadId, sourceRunId: cut.id });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("overtaken:interrupt"),
        threadId,
        runId: cut.id,
        ...(holdQueue ? { holdQueue } : {}),
      });
      assert.equal(
        (yield* read).runs.find((run) => run.restartContinuationOfRunId === cut.id)?.status,
        "interrupted",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["the chat", "the limited turn"] as const)(
  "an agent that interrupts %s while it waits for its usage limit ends the wait",
  (target) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const { source, threadId } = yield* seedFailedRun(
        "agent-limit",
        false,
        makeProviderFailure({ class: "usage_limit", message: "Out of usage.", resetAt }),
      );
      const next = Effect.gen(function* () {
        const shell = (yield* orchestrator.getThreadShell(threadId))!;
        return limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now));
      });
      const interrupt = (key: string) =>
        threads.interruptThread({
          projectId: ProjectId.make("project:automatic-provider-retry"),
          commandId: CommandId.make(`agent-limit:${key}`),
          threadId,
          ...(target === "the chat" ? {} : { runId: source.id }),
        });
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch((yield* next)!);
      const interrupted = yield* interrupt("first");
      assert.equal(interrupted.type, "interrupt_requested");
      assert.equal(interrupted.type === "interrupt_requested" && interrupted.run.id, source.id);
      // Not armed again before the reset, and not resumed after it.
      for (const wait of ["1 second", "1 hour"] as const) {
        yield* TestClock.adjust(wait);
        assert.isNull(yield* next);
      }
      assert.equal(
        (yield* interrupt("again")).type,
        target === "the chat" ? "no_active_run" : "already_terminal",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["the chat", "the failed turn"] as const)(
  "an agent that interrupts %s after a sign-out keeps it stopped once the account works again",
  (target) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { source, threadId } = yield* seedFailedRun(
        "agent-sign-in",
        false,
        makeProviderFailure({ class: "authentication_error", message: "Signed out." }),
      );
      const stops = projections.getSignedOutStops({
        since: DateTime.subtract(yield* DateTime.now, { hours: 1 }),
        failureClass: "authentication_error",
      });
      assert.lengthOf(yield* stops, 1);
      const interrupt = (key: string) =>
        threads.interruptThread({
          projectId: ProjectId.make("project:automatic-provider-retry"),
          commandId: CommandId.make(`agent-sign-in:${key}`),
          threadId,
          ...(target === "the chat" ? {} : { runId: source.id }),
        });
      const interrupted = yield* interrupt("first");
      assert.equal(interrupted.type, "interrupt_requested");
      assert.equal(interrupted.type === "interrupt_requested" && interrupted.run.id, source.id);
      assert.lengthOf(yield* stops, 0);
      assert.equal(
        (yield* interrupt("again")).type,
        target === "the chat" ? "no_active_run" : "already_terminal",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["automatic retry", "restart"] as const)(
  "undoing a turn before its %s goes on with it keeps the agent from starting on it again",
  (cause) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const { source, threadId } = yield* seedFailedRun("undo");
      if (cause === "restart") {
        yield* orchestrator.dispatch({
          type: "provider-retry.cancel",
          commandId: CommandId.make("undo:cancel"),
          threadId,
          runId: source.id,
        });
        yield* send(threadId, "Go on.");
        const recovery = yield* ProviderRuntimeRecovery.make.pipe(
          Effect.provide(IdAllocator.layer),
        );
        yield* recovery.reconcile("shutdown");
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const scope = before.checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make("undo:start");
      yield* sink.write({
        events: [
          {
            id: EventId.make("undo:session"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...before.providerThreads[0]!,
              providerSessionId: ProviderSessionId.make("undo:session"),
            },
          },
          {
            id: EventId.make("undo:checkpoint"),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId: scope.id,
              runId: null,
              nodeId: scope.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make("refs/t3/undo"),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make("undo"),
        threadId,
        checkpointId,
        scopeId: scope.id,
        restoreFiles: false,
      });
      // The rewind itself takes a while, and what was to go on comes due meanwhile.
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      if (cause === "restart")
        yield* continueRestartedRun({ threadId, sourceRunId: before.runs.at(-1)!.id });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => run.id),
        before.runs.map((run) => run.id),
      );
      assert.notInclude(
        runs.map((run) => run.automaticProviderRetry?.status),
        "scheduled",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("nothing waits for the retry of a turn that was undone before", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const { source, threadId } = yield* seedFailedRun("undone");
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("undone:run"),
          type: "run.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: { ...source, status: "rolled_back" },
        },
      ],
    });
    const messageId = MessageId.make("undone:notice");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("undone:notice"),
      threadId,
      messageId,
      text: "The build is done.",
      attachments: [],
      scheduledTaskId: ScheduledTaskId.make("undone"),
      deliveryIntent: "auto",
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(runs.find((run) => run.userMessageId === messageId)?.status, "starting");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["retry", "stop", "different holds", "legacy", "legacy stop"] as const)(
  "a retry after a failed restart continuation respects %s",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { source, threadId } = yield* seedFailedRun("restart-cohort", true, failure, true);
      const read = () => orchestrator.getThreadProjection(threadId);
      yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.queueHoldReason?.kind === "failure" &&
            event.payload.queueHoldReason.sourceRunId === source.id,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const queued = (yield* read()).runs.filter((r) => r.status === "queued");
      assert.lengthOf(queued, 2);
      const now = yield* DateTime.now;
      for (const [i, run] of queued.entries()) {
        if (scenario === "different holds" || scenario.startsWith("legacy")) {
          yield* projections.apply({
            id: EventId.make(`hold-${i}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              queueHoldReason: scenario.startsWith("legacy")
                ? undefined
                : i === 0
                  ? { kind: "manual" }
                  : { kind: "failure", sourceRunId: RunId.make("another-chain") },
            },
          });
        }
      }
      if (scenario === "stop" || scenario === "legacy stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-failed-continuation"),
          threadId,
        });
        if (scenario === "legacy stop") {
          // Simulate a Stop written before hold reasons existed.
          for (const run of (yield* read()).runs.filter((r) => r.status === "queued"))
            yield* projections.apply({
              id: EventId.make(`legacy-stop-${run.id}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, queueHoldReason: undefined },
            });
        }
      }
      yield* TestClock.adjust("5 seconds");
      yield* orchestrator.dispatch(providerRetryCommand(source));
      yield* sweep();
      const after = yield* read();
      const retries = after.runs.filter((r) => r.providerRetryContinuationOfRunId === source.id);
      const pending = after.runs.filter((r) => r.status === "queued");
      assert.deepEqual(
        pending.map((r) => r.id),
        queued.map((r) => r.id),
      );
      if (scenario === "stop" || scenario === "legacy stop") {
        assert.isEmpty(retries);
        assert.isTrue(pending.every((r) => r.queueHeld));
        if (scenario === "stop")
          assert.isTrue(pending.every((r) => r.queueHoldReason?.kind === "manual"));
        return;
      }
      assert.lengthOf(retries, 1);
      if (scenario === "different holds") {
        assert.isTrue(pending.every((r) => r.queueHeld));
        assert.deepEqual(
          pending.map((r) => r.queueHoldReason?.kind),
          ["manual", "failure"],
        );
        return;
      }
      assert.isTrue(pending.every((r) => !r.queueHeld && !r.queueHoldReason));
      const sink = yield* EventSink.EventSinkV2;
      const completedAt = yield* DateTime.now;
      const retry = retries[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("retry-done"),
            type: "run.updated",
            threadId,
            runId: retry.id,
            occurredAt: completedAt,
            payload: { ...retry, startedAt: completedAt, completedAt, status: "completed" },
          },
        ],
      });
      yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.runId === queued[0]!.id &&
            event.payload.status === "starting",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const final = yield* read();
      assert.deepEqual(
        queued.map((q) => final.runs.find((r) => r.id === q.id)?.status),
        ["starting", "queued"],
      );
      assert.lengthOf(
        final.runs.filter((r) => r.userMessageId === queued[0]!.userMessageId),
        1,
      );
    }).pipe(Effect.provide(layerTest)),
);

const layerClientStopCrypto = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => new Uint8Array(size),
    digest: (_algorithm, data) => Effect.succeed(data),
  }),
);

const connectedStopClient = Effect.fn("ProviderRetryTest.connectedStopClient")(function* (
  snapshot: OrchestrationV2ThreadProjection,
  admitBeforeDispatch = false,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const commands: Array<OrchestrationV2Command> = [];
  const projectionRequests: Array<ThreadId> = [];
  const admit = admitBeforeDispatch
    ? sweep().pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      )
    : Effect.void;
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: ({
      threadId,
    }: {
      readonly threadId: ThreadId;
    }) =>
      Effect.sync(() => {
        projectionRequests.push(threadId);
        return snapshot;
      }),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        commands.push(command);
        // The scheduler wins the server thread lock after the client rendered
        // the source's Stop button, before the actual Stop RPC is admitted.
        yield* admit;
        return yield* threads.dispatch(command);
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.die("Stop does not need server config"),
    subscribeServerConfig: () => {
      throw new Error("unused config subscription");
    },
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: EnvironmentId.make("retry-stop-client"),
      label: "Retry Stop test",
      httpBaseUrl: "https://retry.example.test",
      wsBaseUrl: "wss://retry.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  return { supervisor, commands, projectionRequests };
});

it.effect.each([
  { client: "web", admitBeforeDispatch: false },
  { client: "web", admitBeforeDispatch: true },
  { client: "mobile", admitBeforeDispatch: false },
  { client: "mobile", admitBeforeDispatch: true },
] as const)(
  "the real shared client Stop cancels the retry across admission (%j)",
  ({ client, admitBeforeDispatch }) =>
    Effect.gen(function* () {
      const { source, threadId } = yield* seedFailedRun(
        `client-entry:${client}:${admitBeforeDispatch}`,
        true,
      );
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const snapshot = yield* orchestrator.getThreadProjection(threadId);
      if (admitBeforeDispatch) yield* TestClock.adjust("5 seconds");
      const connected = yield* connectedStopClient(snapshot, admitBeforeDispatch);
      // These are the exact call shapes used by ChatView and ThreadRouteScreen.
      yield* interruptThreadTurn({
        commandId: CommandId.make("shared-client:stop"),
        threadId,
        ...(client === "mobile" ? { runId: source.id } : {}),
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, connected.supervisor),
        Effect.provide(layerClientStopCrypto),
      );
      assert.equal(connected.commands.length, 1);
      assert.equal(connected.commands[0]?.type, "run.interrupt");
      assert.equal(connected.projectionRequests.length, client === "web" ? 1 : 0);
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs[1]?.queueHeld, true);
      assert.isFalse(
        stopped.runs.some(
          (run) =>
            run.status === "starting" ||
            run.status === "running" ||
            run.automaticProviderRetry?.status === "scheduled",
        ),
      );
      if (admitBeforeDispatch) assert.equal(stopped.runs[2]?.status, "interrupted");
      else assert.equal(stopped.runs[0]?.automaticProviderRetry?.status, "cancelled");
      yield* TestClock.adjust("5 minutes");
      yield* sweep();
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).runs,
        admitBeforeDispatch ? 3 : 2,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a stale client Stop for a finished retry cannot interrupt unrelated later user work",
  () =>
    Effect.gen(function* () {
      const { source, threadId } = yield* seedFailedRun("stale-stop-unrelated");
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const snapshot = yield* orchestrator.getThreadProjection(threadId);
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      const continued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("stale-stop:retry-completed"),
            type: "run.updated",
            threadId,
            runId: continued.id,
            occurredAt: now,
            payload: { ...continued, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* send(threadId, "Start separate new work.");
      const connected = yield* connectedStopClient(snapshot);
      const stopped = yield* interruptThreadTurn({
        commandId: CommandId.make("stale-client:stop"),
        threadId,
        runId: source.id,
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, connected.supervisor),
        Effect.provide(layerClientStopCrypto),
        Effect.exit,
      );
      assert.equal(stopped._tag, "Failure");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 3);
      assert.equal(after.runs[2]?.status, "starting");
      assert.equal(after.runs[1]?.status, "completed");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry sweep leaves the chat of a cancelled retry unread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const stopped = yield* seedFailedRun("stopped");
    const due = yield* seedFailedRun("due");
    yield* orchestrator.dispatch({
      type: "provider-retry.cancel",
      commandId: CommandId.make("cancel:stopped"),
      threadId: stopped.threadId,
      runId: stopped.source.id,
    });
    // Parsing unrelated chat metadata would fail the sweep before the due retry.
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{broken'
      WHERE thread_id = ${stopped.threadId}`;
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    assert.lengthOf((yield* orchestrator.getThreadProjection(due.threadId)).runs, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "recovers a persisted due retry using the same native conversation and exact model, once",
  () =>
    Effect.gen(function* () {
      const { source, threadId, error } = yield* seedFailedRun("restart", true);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* sweep();
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      assert.lengthOf(yield* projections.getProviderRetryCandidates(yield* DateTime.now), 0);
      yield* TestClock.adjust("5 seconds");
      // Reconstruct the projection service as a restarted worker does. No timer
      // or client state is needed to rediscover the committed due time.
      yield* orchestrator.dispatch(providerRetryCommand(source));
      yield* sweep().pipe(Effect.provide(ProjectionStore.layer));
      yield* sweep();
      yield* orchestrator.dispatch(providerRetryCommand(source));
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 3);
      const retry = after.runs[2]!;
      assert.deepEqual(retry.modelSelection, modelSelection);
      assert.equal(retry.providerThreadId, source.providerThreadId);
      assert.equal(
        after.providerThreads.find((thread) => thread.id === retry.providerThreadId)
          ?.nativeThreadRef?.nativeId,
        "native:restart",
      );
      assert.equal(retry.providerRetryContinuationOfRunId, source.id);
      assert.deepEqual(retry.workStartedAt, source.startedAt);
      assert.equal(retry.automaticProviderRetry?.attempt, 1);
      assert.equal(after.runs[1]?.status, "queued");
      assert.equal(after.messages.filter((message) => message.createdBy === "user").length, 2);
      assert.equal(after.messages.at(-1)?.createdBy, "agent");
      assert.include(after.messages.at(-1)?.text ?? "", "resume unfinished work");
      assert.equal(after.turnItems.filter((item) => item.type === "command_execution").length, 1);
      const retryItem = after.turnItems.find((item) => item.id === error.id);
      assert.equal(
        retryItem?.type === "error" ? retryItem.automaticProviderRetry?.status : null,
        "started",
      );
    }).pipe(Effect.provide(layerTest)),
);

const seedSteeredFailure = (
  steerStatus: "completed" | "pending",
  legacy?: "old" | "missing",
  queue = false,
  terminalFailure = failure,
) =>
  Effect.gen(function* () {
    const { source, threadId } = yield* seedFailedRun("unread-steer", queue, terminalFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const seeded = yield* orchestrator.getThreadProjection(threadId);
    const prompt = seeded.messages[0]!;
    const promptItem = seeded.turnItems.find((item) => item.type === "user_message")!;
    const steerId = MessageId.make(`message:${threadId}:steer`);
    // The steer arrived after the last output, then the provider turn failed.
    yield* sink.writeWithEffects({
      effects:
        legacy === "missing"
          ? []
          : [
              {
                id: "offer-before-failure",
                threadId,
                commandId: CommandId.make("send-before-failure"),
                request: {
                  type: "provider-turn.steer",
                  providerSessionId: ProviderSessionId.make("session-before-failure"),
                  providerThreadId: source.providerThreadId!,
                  providerTurnId: ProviderTurnId.make("turn:unread-steer"),
                  messageId: steerId,
                  ...(legacy === "old" ? {} : { afterRunOrdinal: source.ordinal }),
                },
              },
            ],
      events: [
        {
          id: EventId.make("unread-steer:message"),
          type: "message.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: { ...prompt, id: steerId, text: "use the staging database", runId: source.id },
        },
        {
          id: EventId.make("unread-steer:item"),
          type: "turn-item.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            ...promptItem,
            id: IdAllocator.derive.userTurnItem({ messageId: steerId }),
            runId: source.id,
            ordinal: 4,
            ...(promptItem.type === "user_message"
              ? {
                  messageId: steerId,
                  status: steerStatus,
                  inputIntent: "steer" as const,
                  text: "use the staging database",
                }
              : {}),
          },
        },
      ],
    });
    return { source, threadId, steerId, orchestrator };
  });

it.effect.each([
  "manual",
  "exhausted",
  "disabled",
  "declined",
  "settle",
  "stop",
  "old",
  "missing",
] as const)("decides an unread steer as soon as a scheduled retry is abandoned (%s)", (reason) =>
  Effect.gen(function* () {
    const legacy = reason === "old" || reason === "missing";
    const { source, threadId, steerId, orchestrator } = yield* seedSteeredFailure(
      "pending",
      legacy ? reason : undefined,
    );
    yield* orchestrator.recoverDelegatedTasks;
    if (reason === "manual") yield* send(threadId, "New instructions");
    else if (reason === "stop")
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-retry"),
        threadId,
      });
    else if (reason === "settle")
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-retry"),
        threadId,
      });
    else if (reason === "disabled") {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("project:automatic-provider-retry")]: {
            providerInstances: { [instanceId]: { enabled: false } },
          },
        },
      });
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
    } else if (reason === "declined") {
      yield* TestClock.adjust("5 seconds");
      yield* orchestrator.dispatch({
        ...providerRetryCommand(source),
        modelSelection: { ...modelSelection, model: "another-model" },
      });
    } else
      yield* orchestrator.dispatch({
        type: "provider-retry.cancel",
        commandId: CommandId.make("abandon-retry"),
        threadId,
        runId: source.id,
        ...(reason === "exhausted" ? { exhausted: true } : {}),
      });

    for (const restart of [false, true]) {
      if (restart) yield* orchestrator.recoverDelegatedTasks;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.runs.find((run) => run.id === source.id)?.automaticProviderRetry?.status,
        reason === "exhausted" ? "exhausted" : "cancelled",
      );
      const restored = after.runs.filter((run) => run.userMessageId === steerId);
      const item = after.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === steerId,
      );
      if (reason === "stop" || legacy) {
        assert.lengthOf(restored, 0);
        assert.equal(item?.status, legacy ? "pending" : "cancelled");
        continue;
      }
      assert.lengthOf(restored, 1);
      assert.deepInclude(restored[0], {
        status: "queued",
        queueHeld: true,
        queueHoldReason: { kind: "manual" },
      });
      assert.equal(item?.runId, restored[0]?.id);
      if (reason === "manual") {
        const newer = after.runs.find(
          (run) => run.userMessageId === MessageId.make(`message:${threadId}:New instructions`),
        );
        assert.equal(newer?.status, "queued");
        assert.isBelow(restored[0]!.queuePosition!, newer!.queuePosition!);
      }
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a chat whose failed turn is about to be tried again is not settled on its own", () =>
  Effect.gen(function* () {
    const { source, threadId } = yield* seedFailedRun("auto-settle-before-retry");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    // A merged pull request settles a chat whatever its age.
    assert.deepEqual(yield* projections.getSettlementCandidates(threadId), []);
    const now = yield* DateTime.now;
    const swept = yield* orchestrator
      .dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("auto-settle-before-retry"),
        threadId,
        snapshotAt: DateTime.add(now, { minutes: 1 }),
        settledAt: now,
      })
      .pipe(Effect.exit);
    assert.equal(swept._tag, "Failure");
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    const retried = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(
      retried.runs.filter((run) => run.providerRetryContinuationOfRunId === source.id),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a rejected manual resume leaves the scheduled retry and its steer together", () =>
  Effect.gen(function* () {
    const { source, threadId, steerId, orchestrator } = yield* seedSteeredFailure("pending");
    yield* Effect.flip(
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("reject-manual-resume"),
        messageId: MessageId.make("invalid-manual-resume"),
        threadId,
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: source.id,
        text: "An invalid manual resume",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
    );
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(after.runs[0]?.automaticProviderRetry?.status, "scheduled");
    assert.lengthOf(
      after.runs.filter((run) => run.userMessageId === steerId),
      0,
    );
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    const retried = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(
      retried.runs.filter((run) => run.providerRetryContinuationOfRunId === source.id),
      1,
    );
    assert.lengthOf(
      retried.runs.filter((run) => run.userMessageId === steerId),
      0,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["completed", "pending"] as const)(
  "re-sends a %s steer with the retry exactly once",
  (steerStatus) =>
    Effect.gen(function* () {
      const { source, threadId, steerId, orchestrator } = yield* seedSteeredFailure(steerStatus);
      // Both recovery and a later sweep observe the same pending message.
      yield* orchestrator.recoverDelegatedTasks;
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      yield* sweep();
      yield* orchestrator.recoverDelegatedTasks;
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(
        projection.runs.filter((run) => run.userMessageId === steerId),
        0,
      );
      const retries = projection.runs.filter(
        (run) => run.providerRetryContinuationOfRunId === source.id,
      );
      assert.lengthOf(retries, 1);
      const retry = projection.messages.find((message) => message.id === retries[0]?.userMessageId);
      const marker = projection.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === steerId,
      );
      if (steerStatus === "pending")
        assert.equal(
          marker?.type === "user_message" ? marker.steerDeliveryRunId : undefined,
          retries[0]?.id,
        );
      assert.equal(retry?.createdBy, "agent");
      assert.lengthOf(retry?.text.match(/use the staging database/g) ?? [], 1);
      assert.include(retry?.text ?? "", "use the staging database");
      assert.include(retry?.text ?? "", "resume unfinished work");
    }).pipe(Effect.provide(layerTest)),
);

// Their turn failed before the worker could offer them.
it.effect.each(["message that takes the place of the retry", "scheduled prompt"] as const)(
  "a late %s starts instead of waiting for someone to resume the queue",
  (kind) =>
    Effect.gen(function* () {
      const scheduled = kind === "scheduled prompt";
      const { source, threadId, steerId, orchestrator } = yield* seedSteeredFailure(
        "completed",
        undefined,
        true,
        scheduled
          ? makeProviderFailure({ class: "provider_error", message: "The agent exited." })
          : failure,
      );
      const states = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs
          .filter((run) => run.id !== source.id)
          .map((run) => [run.userMessageId === steerId, run.status, run.queueHeld ?? false]),
      );
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* states, [[false, "queued", true]]);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:steer-follow-up:offer-before-failure"),
        threadId,
        messageId: steerId,
        text: "use the staging database",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        steerQueuePosition: 2_000_001,
        createdBy: "user",
        creationSource: "web",
        ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("nightly") } : {}),
      });
      yield* orchestrator.resumeQueuedRuns;
      // Nobody came back with a schedule, so it lets go of nothing.
      assert.deepEqual(yield* states, [
        [false, "queued", scheduled],
        [true, "starting", false],
      ]);
    }).pipe(Effect.provide(layerTest)),
);

const createAsking = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:asking"),
      threadId,
      projectId: ProjectId.make("project:automatic-provider-retry"),
      title: "Asking",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    }),
  );

it.effect.each(["finishes", "is stopped"] as const)(
  "an agent waiting for a chat's answer hears once, when the retry %s",
  (end) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSink.EventSinkV2;
      const sender = ThreadId.make("thread:asking");
      yield* createAsking(sender);
      const { source, threadId } = yield* seedFailedRun("asked", false, failure, false, sender);
      const reported = (run: Pick<typeof source, "id">) =>
        outbox
          .get(`effect:thread-send-completion:${run.id}:${source.userMessageId}`)
          .pipe(Effect.map(Option.isSome));
      assert.isFalse(yield* reported(source));
      if (end === "is stopped") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:asked"),
          threadId,
        });
        assert.isTrue(yield* reported(source));
        return;
      }
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      const retry = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.providerRetryContinuationOfRunId === source.id,
      )!;
      assert.isFalse(yield* reported(source));
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("retry-finished"),
            type: "run.updated",
            threadId,
            runId: retry.id,
            occurredAt: now,
            payload: { ...retry, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      assert.isTrue(yield* reported(retry));
      assert.isFalse(yield* reported(source));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an agent hears of the limit that stopped a chat, and its answer once it resumed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sink = yield* EventSink.EventSinkV2;
    const sender = ThreadId.make("thread:asking");
    yield* createAsking(sender);
    const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
    const { source, threadId } = yield* seedFailedRun(
      "limited",
      false,
      makeProviderFailure({ class: "usage_limit", message: "Out of usage.", resetAt }),
      false,
      sender,
    );
    const reported = (run: Pick<typeof source, "id">) =>
      outbox
        .get(`effect:thread-send-completion:${run.id}:${source.userMessageId}`)
        .pipe(Effect.map(Option.isSome));
    assert.isTrue(yield* reported(source));
    // Armed at once, then resumed after the reset.
    for (const wait of ["1 second", "1 hour"] as const) {
      yield* TestClock.adjust(wait);
      const shell = (yield* orchestrator.getThreadShell(threadId))!;
      yield* orchestrator.dispatch(
        limitRecoveryCommand(shell, true, DateTime.toEpochMillis(yield* DateTime.now))!,
      );
    }
    const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.notEqual(resumed.id, source.id);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("resumed-finished"),
          type: "run.updated",
          threadId,
          runId: resumed.id,
          occurredAt: now,
          payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    assert.isTrue(yield* reported(resumed));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["completes", "is stopped"] as const)(
  "a subagent keeps its files on the team board until its automatic retry %s",
  (ending) =>
    Effect.gen(function* () {
      const released = yield* Queue.unbounded<RunId>();
      const layerBoard = Layer.succeed(TeamBoard.TeamBoard, {
        observeTeam: () => ({ members: [] }),
        endRunNotices: () => undefined,
        finalScan: () => Effect.void,
        endRun: ({ runId }: { readonly runId: RunId }) => Queue.offer(released, runId),
      } as never);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { source, threadId } = yield* seedFailedRun("on-the-board");
        if (ending === "is stopped") {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("on-the-board:stop"),
            threadId,
            runId: source.id,
            holdQueue: true,
          });
          assert.equal(yield* Queue.take(released), source.id);
          assert.equal(yield* Queue.size(released), 0);
          return;
        }
        yield* TestClock.adjust("5 seconds");
        yield* sweep();
        const retry = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
        assert.equal(retry.providerRetryContinuationOfRunId, source.id);
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("on-the-board:completed"),
              type: "run.updated",
              threadId,
              runId: retry.id,
              occurredAt: now,
              payload: { ...retry, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        assert.equal(yield* Queue.take(released), retry.id);
      }).pipe(Effect.provide(layerTest.pipe(Layer.provide(layerBoard))));
    }),
);

it.effect.each(["completes", "is stopped"] as const)(
  "a chat that asked to hear back does so when the automatic retry %s, not before",
  (ending) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const { threadId: sender } = yield* seedFailedRun("asking-chat");
      const { source, threadId } = yield* seedFailedRun("asked", false, failure, false, sender);
      const heard = sql<{ effect_id: string }>`
        SELECT effect_id FROM orchestration_v2_effect_outbox
        WHERE effect_id LIKE 'effect:thread-send-completion:%'
      `.pipe(Effect.map((rows) => rows.map((row) => row.effect_id)));
      const ended = (run: RunId) => [
        `effect:thread-send-completion:${run}:${source.userMessageId}`,
      ];
      assert.isEmpty(yield* heard);
      if (ending === "is stopped") {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("asked:stop"),
          threadId,
          runId: source.id,
          holdQueue: true,
        });
        assert.deepEqual(yield* heard, ended(source.id));
        return;
      }
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      const retry = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      assert.equal(retry.providerRetryContinuationOfRunId, source.id);
      assert.isEmpty(yield* heard);
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("asked:completed"),
            type: "run.updated",
            threadId,
            runId: retry.id,
            occurredAt: now,
            payload: { ...retry, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      assert.deepEqual(yield* heard, ended(retry.id));
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent hears the answer of a chat that went on after its account signed in again",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSink.EventSinkV2;
      const sender = ThreadId.make("thread:asking");
      yield* createAsking(sender);
      const { source, threadId } = yield* seedFailedRun(
        "signed-out",
        false,
        makeProviderFailure({ class: "authentication_error", message: "Signed out." }),
        false,
        sender,
      );
      yield* orchestrator.dispatch(signInResumeCommand({ threadId, runId: source.id }));
      const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      assert.notEqual(resumed.id, source.id);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("resumed-finished"),
            type: "run.updated",
            threadId,
            runId: resumed.id,
            occurredAt: now,
            payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      const reported = yield* outbox.get(
        `effect:thread-send-completion:${resumed.id}:${source.userMessageId}`,
      );
      assert.isTrue(Option.isSome(reported));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("news the failed turn never read waits for its retry, then joins it", () =>
  Effect.gen(function* () {
    const { source, threadId } = yield* seedFailedRun("unread-news");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const { messages, turnItems } = yield* orchestrator.getThreadProjection(threadId);
    const newsId = MessageId.make("message:thread-send-completion:unread-news");
    const notification = {
      source: { kind: "background_task" as const },
      outcome: "completed" as const,
      summary: "The peer answered",
    };
    const {
      type: _type,
      status: _status,
      ...base
    } = turnItems.find((item) => item.type === "user_message")!;
    yield* sink.writeWithEffects({
      effects: [
        {
          id: "news-before-failure",
          threadId,
          commandId: CommandId.make("news-before-failure"),
          request: {
            type: "provider-turn.steer",
            providerSessionId: ProviderSessionId.make("session-before-failure"),
            providerThreadId: source.providerThreadId!,
            providerTurnId: ProviderTurnId.make("turn:unread-news"),
            messageId: newsId,
          },
        },
      ],
      events: [
        {
          id: EventId.make("unread-news:message"),
          type: "message.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            ...messages[0]!,
            id: newsId,
            text: "The peer answered",
            createdBy: "agent",
            creationSource: "server",
            notification,
          },
        },
        {
          id: EventId.make("unread-news:item"),
          type: "turn-item.updated",
          threadId,
          runId: source.id,
          occurredAt: now,
          payload: {
            ...base,
            ...notification,
            id: IdAllocator.derive.userTurnItem({ messageId: newsId }),
            ordinal: 4,
            type: "notification",
            status: "pending",
          },
        },
      ],
    });
    const newsRuns = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
      runs.filter((run) => run.userMessageId === newsId),
    );
    yield* orchestrator.recoverDelegatedTasks;
    assert.isEmpty(yield* newsRuns);
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    yield* sweep();
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const retries = runs.filter((run) => run.providerRetryContinuationOfRunId === source.id);
    assert.lengthOf(retries, 1);
    assert.deepEqual(
      (yield* newsRuns).map((run) => [run.status, run.steerWhenLiveRunId]),
      [["queued", retries[0]!.id]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["notice", "schedule"] as const)(
  "a %s that comes while a retry waits does not take the place of the request",
  (kind) =>
    Effect.gen(function* () {
      const key = `${kind}-meets-retry`;
      const { source, threadId } = yield* seedFailedRun(key);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const messageId = MessageId.make(`message:${key}`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        threadId,
        messageId,
        text: "Owner input needed.",
        attachments: [],
        ...(kind === "notice"
          ? {
              notification: {
                source: { kind: "background_task" as const },
                outcome: "updated" as const,
                summary: "Owner input needed.",
              },
              dispatchMode: { type: "queue_after_active" as const },
              createdBy: "agent" as const,
              creationSource: "server" as const,
            }
          : {
              scheduledTaskId: ScheduledTaskId.make(key),
              deliveryIntent: "auto" as const,
              dispatchMode: { type: "start_immediately" as const },
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
            }),
      });
      const read = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => ({
        failed: runs.find((run) => run.id === source.id)?.automaticProviderRetry?.status,
        waiting: runs
          .filter((run) => run.userMessageId === messageId)
          .map((run) => [run.status, run.queueHeld ?? false]),
        retries: runs.filter((run) => run.providerRetryContinuationOfRunId === source.id).length,
      }));
      assert.deepEqual(yield* read, {
        failed: "scheduled",
        waiting: [["queued", true]],
        retries: 0,
      });
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      // Behind the retry, it is next in line.
      assert.deepEqual(yield* read, {
        failed: "started",
        waiting: [["queued", false]],
        retries: 1,
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["continue", "stop"] as const)(
  "a network retry waits for a live decision (%s)",
  (choice) =>
    Effect.gen(function* () {
      const { source, threadId } = yield* seedFailedRun(
        "waiting-for-decision",
        false,
        networkFailure,
      );
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const request = {
        id: RuntimeRequestId.make("waiting-for-decision"),
        nodeId: source.rootNodeId!,
        providerTurnId: ProviderTurnId.make("turn:waiting-for-decision"),
        nativeRequestRef: null,
        kind: "command",
        responseCapability: { type: "live", providerSessionId: ProviderSessionId.make("live") },
        createdAt: yield* DateTime.now,
      } as const;
      const decision = (status: "pending" | "resolved") =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`waiting-for-decision:${status}`),
                type: "runtime-request.updated",
                threadId,
                runId: source.id,
                nodeId: request.nodeId,
                occurredAt: now,
                payload: { ...request, status, resolvedAt: status === "pending" ? null : now },
              },
            ],
          });
        });
      yield* decision("pending");
      yield* TestClock.adjust("70 minutes");
      const reconnect = sweep(() => Effect.succeed(true));
      yield* reconnect;
      const waiting = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(waiting.runs, 1);
      assert.equal(waiting.runs[0]?.automaticProviderRetry?.status, "scheduled");
      assert.equal(waiting.runtimeRequests[0]?.status, "pending");
      if (choice === "stop")
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop-during-decision"),
          threadId,
          runId: source.id,
          holdQueue: true,
        });
      yield* decision("resolved");
      yield* reconnect;
      yield* reconnect;
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      if (choice === "stop") {
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.automaticProviderRetry?.status, "cancelled");
      } else {
        assert.lengthOf(runs, 2);
        assert.equal(runs[1]?.providerRetryContinuationOfRunId, source.id);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a question card that waits for its answer does not keep a retry from going on", () =>
  Effect.gen(function* () {
    const { source, threadId } = yield* seedFailedRun("card-meets-retry");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("card-meets-retry"),
          type: "runtime-request.updated",
          threadId,
          runId: source.id,
          nodeId: source.rootNodeId!,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("card-meets-retry"),
            nodeId: source.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    const { runs, runtimeRequests } = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(
      runs.filter((run) => run.providerRetryContinuationOfRunId === source.id),
      1,
    );
    assert.deepEqual(
      runtimeRequests.map((request) => request.status),
      ["pending"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["stop", "manual", "model-change", "archive", "settle", "snooze"] as const)(
  "a stale retry cannot race %s or consume queued steering",
  (action) =>
    Effect.gen(function* () {
      const hasQueuedSteer = action === "stop" || action === "manual" || action === "model-change";
      const { source, threadId } = yield* seedFailedRun(action, hasQueuedSteer);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      if (action === "stop")
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop:${action}`),
          threadId,
        });
      else if (action === "manual") yield* send(threadId, "Continue with my new instruction.");
      else if (action === "archive")
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`archive:${action}`),
          threadId,
        });
      else if (action === "settle")
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`settle:${action}`),
          threadId,
        });
      else if (action === "snooze")
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${action}`),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
        });
      else
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`model:${action}`),
          threadId,
          modelSelection: { ...modelSelection, model: "another-current-model" },
        });
      const before = yield* orchestrator.getThreadProjection(threadId);
      yield* TestClock.adjust("5 seconds");
      yield* orchestrator.dispatch(providerRetryCommand(source));
      yield* sweep();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, before.runs.length);
      if (hasQueuedSteer) {
        assert.equal(after.runs[1]?.status, "queued");
        assert.equal(
          after.messages.filter((message) => message.text === "Keep this queued steer.").length,
          1,
        );
      }
      assert.equal(after.runs[0]?.automaticProviderRetry?.status, "cancelled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { holdQueue: true, missingBindings: false },
  { holdQueue: true, missingBindings: true },
  { holdQueue: false, missingBindings: false },
  { holdQueue: false, missingBindings: true },
])(
  "the client run.interrupt command cancels a pending retry (%j)",
  ({ holdQueue, missingBindings }) =>
    Effect.gen(function* () {
      const { threadId, source } = yield* seedFailedRun(
        `client-stop:${holdQueue}:${missingBindings}`,
        true,
      );
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          {
            id: EventId.make("client-stop:pending-cohort"),
            type: "run.updated",
            threadId,
            runId: source.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...source,
              ...(missingBindings ? { rootNodeId: null, providerThreadId: null } : {}),
              delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("client-stop:interrupt"),
        threadId,
        runId: source.id,
        holdQueue,
      });
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs[0]?.automaticProviderRetry?.status, "cancelled");
      assert.equal(stopped.runs[0]?.delegatedCompletion?.disposition, "stopped");
      assert.equal(stopped.runs[1]?.status, "queued");
      if (holdQueue) assert.equal(stopped.runs[1]?.queueHeld, true);
      const error = stopped.turnItems.find((item) => item.type === "error");
      assert.equal(
        error?.type === "error" ? error.automaticProviderRetry?.status : null,
        "cancelled",
      );
      yield* TestClock.adjust("5 minutes");
      yield* sweep();
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["archive", "settle", "snooze", "model"] as const)(
  "the real sweep cannot resurrect a retry after reversing %s",
  (action) =>
    Effect.gen(function* () {
      const { threadId } = yield* seedFailedRun(`reverse:${action}`);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const command = (step: string) => CommandId.make(`reverse:${action}:${step}`);
      if (action === "archive") {
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: command("hide"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: command("show"),
          threadId,
        });
      } else if (action === "settle") {
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: command("hide"),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: command("show"),
          threadId,
          reason: "user",
        });
      } else if (action === "snooze") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: command("hide"),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
        });
        yield* orchestrator.dispatch({
          type: "thread.unsnooze",
          commandId: command("show"),
          threadId,
          reason: "user",
        });
      } else {
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: command("other"),
          threadId,
          modelSelection: { ...modelSelection, model: "another-current-model" },
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: command("original"),
          threadId,
          modelSelection,
        });
      }
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.automaticProviderRetry?.status,
        "cancelled",
      );
      yield* TestClock.adjust("10 minutes");
      yield* sweep();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 1);
      assert.lengthOf(after.messages, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels a due retry when its selected provider is disabled", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("disabled");
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      projectSettingsOverrides: {
        [ProjectId.make("project:automatic-provider-retry")]: {
          providerInstances: { [instanceId]: { enabled: false } },
        },
      },
    });
    yield* TestClock.adjust("5 seconds");
    yield* sweep();
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(after.runs[0]?.automaticProviderRetry?.status, "cancelled");
    assert.lengthOf(after.runs, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "recovers a committed retry lost before provider start (stop=%s)",
  (stop) =>
    Effect.gen(function* () {
      const { threadId, source } = yield* seedFailedRun(`admission-gap:${stop}`);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* TestClock.adjust("5 seconds");
      yield* orchestrator.dispatch(providerRetryCommand(source));
      const admitted = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      assert.equal(admitted.status, "starting");
      assert.isNull(admitted.startedAt);
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      yield* recovery.reconcile("startup");
      const recovered = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      assert.equal(recovered.status, "cancelled");
      assert.equal(recovered.automaticProviderRetry?.status, "scheduled");
      assert.equal(recovered.automaticProviderRetry?.attempt, 1);
      if (stop)
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-gap:${stop}`),
          threadId,
        });
      yield* sweep();
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, stop ? 2 : 3);
      if (!stop) {
        assert.equal(after.runs[2]?.status, "starting");
        assert.equal(after.runs[2]?.automaticProviderRetry?.attempt, 1);
        assert.equal(after.runs[2]?.providerThreadId, source.providerThreadId);
      }
      assert.equal(after.messages.filter((message) => message.createdBy === "user").length, 1);
      assert.equal(after.turnItems.filter((item) => item.type === "command_execution").length, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { requested: false, nativeTurn: false, rearm: true },
  { requested: true, nativeTurn: false, rearm: false },
  { requested: undefined, nativeTurn: false, rearm: false },
  { requested: false, nativeTurn: true, rearm: false },
])("reconciles running retry admission conservatively (%j)", ({ requested, nativeTurn, rearm }) =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun(
      `running-admission:${requested}:${nativeTurn}`,
    );
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* TestClock.adjust("5 seconds");
    yield* orchestrator.dispatch(providerRetryCommand(source));
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const admitted = projection.runs[1]!;
    const attempt = projection.attempts.find((attempt) => attempt.id === admitted.activeAttemptId)!;
    const now = yield* DateTime.now;
    // This is the app-side running transaction, before RunExecutionService
    // requests native admission. Missing legacy markers remain uncertain.
    yield* sink.write({
      events: [
        {
          id: EventId.make("running-admission:run"),
          type: "run.updated",
          threadId,
          runId: admitted.id,
          occurredAt: now,
          payload: { ...admitted, status: "running", startedAt: now },
        },
        {
          id: EventId.make("running-admission:attempt"),
          type: "run-attempt.updated",
          threadId,
          runId: admitted.id,
          occurredAt: now,
          payload: {
            ...attempt,
            status: "running",
            startedAt: now,
            ...(requested === undefined ? {} : { providerStartRequested: requested }),
          },
        },
        ...(nativeTurn
          ? [
              {
                id: EventId.make("running-admission:accepted"),
                type: "provider-turn.updated" as const,
                threadId,
                runId: admitted.id,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make("running-admission:accepted"),
                  providerThreadId: attempt.providerThreadId,
                  nodeId: attempt.rootNodeId,
                  runAttemptId: attempt.id,
                  ordinal: 1,
                  status: "running" as const,
                  nativeTurnRef: {
                    driver,
                    nativeId: "accepted-before-crash",
                    strength: "strong" as const,
                  },
                  startedAt: now,
                  completedAt: null,
                },
              },
            ]
          : []),
      ],
    });
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(threadId)).providerTurns,
      nativeTurn ? 1 : 0,
    );
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    yield* recovery.reconcile("startup");
    yield* sweep();
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(after.runs, rearm ? 3 : 2);
    assert.equal(after.runs[1]?.automaticProviderRetry?.status, "started");
    if (rearm) {
      assert.equal(after.runs[2]?.automaticProviderRetry?.attempt, 1);
      assert.equal(after.runs[2]?.providerThreadId, source.providerThreadId);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "retries a turn that a child result started like any other after a temporary failure",
  () =>
    Effect.gen(function* () {
      const { source, threadId } = yield* seedFailedRun("refused-result-wake");
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const message = (yield* store.getRunMessage(threadId, source.id))!;
      yield* store.apply({
        id: EventId.make("mark-wake"),
        type: "message.updated",
        threadId,
        runId: source.id,
        occurredAt: message.createdAt,
        payload: {
          ...message,
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: RunId.make("delegating-run"),
            generation: 1,
            taskIds: [NodeId.make("result-task")],
          },
        },
      });
      yield* TestClock.adjust("5 seconds");
      yield* sweep();
      const { runs } = yield* store.getThreadRecords(threadId, ["runs"]);
      assert.lengthOf(runs, 2);
      assert.equal(
        runs.find((run) => run.id === source.id)?.automaticProviderRetry?.status,
        "started",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds automatic backoff and leaves an actionable exhausted error", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    let retry = nextAutomaticProviderRetry(failure, undefined, now)!;
    for (const [index, delay] of [5_000, 15_000, 30_000, 60_000, 120_000].entries()) {
      assert.equal(retry.attempt, index + 1);
      assert.equal(Date.parse(retry.scheduledAt!) - DateTime.toEpochMillis(now), delay);
      retry = nextAutomaticProviderRetry(
        failure,
        { ...retry, status: "started", scheduledAt: null },
        now,
      )!;
    }
    assert.equal(retry.status, "exhausted");
    assert.isNull(retry.scheduledAt);
    const { error } = yield* seedFailedRun("presentation");
    assert.include(
      automaticProviderRetryPresentation({ ...error, automaticProviderRetry: retry })!.detail,
      "Send a message to try this model again",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { class: "usage_limit", code: "usageLimitExceeded", retryable: true },
  { class: "billing_error", code: "insufficient_quota", retryable: true },
  { class: "subscription_error", code: "-32000", retryable: true },
  { class: "authentication_error", code: "unauthorized", retryable: true },
  { class: "permission_error", code: "unauthorized", retryable: true },
  { class: "provider_error", code: "insufficient_quota", retryable: true },
  { class: "provider_error", code: "api_error_429", retryable: true, message: "HTTP 429" },
  { class: "provider_error", code: "provider.rate-limit", retryable: true, message: "HTTP 429" },
  { class: "provider_error", code: "serverError", retryable: null, message: "Internal error" },
  { class: "provider_error", code: "auth_refresh_failed", retryable: true },
  { class: "provider_error", code: "serverOverloaded", retryable: false },
  { class: "provider_error", code: "api_error_501", retryable: true },
  { class: "provider_error", code: "api_error_404", retryable: null, message: "Try again later." },
  { class: "validation_error", code: null, retryable: true },
] satisfies ReadonlyArray<Partial<OrchestrationV2ProviderFailure>>)(
  "excludes permanent/account failure %j",
  (patch) =>
    Effect.gen(function* () {
      assert.isUndefined(
        nextAutomaticProviderRetry({ ...failure, ...patch }, undefined, yield* DateTime.now),
      );
    }),
);

it.effect("schedules only one continuation for a late Codex interrupt", () =>
  Effect.gen(function* () {
    const late = { ...failure, message: "Interrupt arrived late.", code: "codex_late_interrupt" };
    const { error } = yield* seedFailedRun("late-interrupt", false, late);
    const retry = error.automaticProviderRetry;
    assert.equal(retry.status, "scheduled");
    assert.include(automaticProviderRetryPresentation(error)!.label, "1/1");
    assert.equal(nextAutomaticProviderRetry(late, retry, yield* DateTime.now)?.status, "exhausted");
  }).pipe(Effect.provide(layerTest)),
);

// Vertex's shared-capacity 429. It was retried from 2026-11-11; on 2026-11-16 five retries
// of it held a subagent for 15 minutes, each meeting the same limit.
const busy429 =
  'Provider request failed with HTTP 429: [{ "error": { "code": 429, "message": "Resource exhausted. Please try again later. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.", "status": "RESOURCE_EXHAUSTED" } }]';

it.effect.each([
  { code: "serverOverloaded", retryable: null },
  { code: null, retryable: true, message: "The model is overloaded. Try again later." },
  { code: null, retryable: null, message: "The model is overloaded. Try again later." },
  { code: "api_error_503", retryable: null, message: "Service temporarily unavailable." },
] satisfies ReadonlyArray<Partial<OrchestrationV2ProviderFailure>>)(
  "retries an overloaded provider %j",
  (patch) =>
    Effect.gen(function* () {
      const retry = nextAutomaticProviderRetry(
        { ...failure, ...patch },
        undefined,
        yield* DateTime.now,
      );
      assert.equal(retry?.status, "scheduled");
      assert.equal(retry?.attempt, 1);
    }),
);

// The last words of the real programs after their own retries, recorded against a server that
// cuts the answer off or goes silent.
it.effect.each([
  ["other", "stream disconnected before completion: stream closed before response.completed"],
  ["other", "stream disconnected before completion: idle timeout waiting for SSE"],
  ["responseStreamDisconnected", "stream disconnected before completion: Transport error: timeout"],
  ["-32603", "Internal error: Model stream ended without a finish reason."],
  [
    "-32603",
    "Internal error: MiniMax Code Runtime failed: BYOK provider upstream error: Anthropic stream ended before message_stop",
  ],
  [
    "-32603",
    "Internal error: MiniMax Code Runtime failed: BYOK provider upstream error: terminated",
  ],
  [
    "-32603",
    "Internal error: MiniMax Code Runtime failed: LLM request timed out: no response from the provider within 300000ms.",
  ],
  [
    "-32603",
    "Internal error: MiniMax Code Runtime failed: LLM request timed out: the provider stream was idle for 300000ms.",
  ],
  [null, "Stream ended without finish_reason"],
  [null, "Provider stream stalled: no response data for 300s (stream idle timeout)"],
  [null, "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)"],
  [null, "Request timed out.: This operation was aborted (20)"],
] as const)("tries again a few times after a cut-off answer: %s %s", ([code, message]) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const cutOff = makeProviderFailure({ class: "provider_error", code, message });
    assert.include(cutOff.summary ?? "", "connection to the provider was interrupted");
    const first = nextAutomaticProviderRetry(cutOff, undefined, now);
    assert.equal(first?.status, "scheduled");
    assert.isUndefined(first?.networkDeadline);
    assert.equal(
      nextAutomaticProviderRetry(cutOff, { ...first!, attempt: 5 }, now)?.status,
      "exhausted",
    );
  }),
);

it.effect("waits for the network when MiniMax cannot reach its provider", () =>
  Effect.gen(function* () {
    const offline = makeProviderFailure({
      class: "provider_error",
      code: "-32603",
      message:
        "Internal error: MiniMax Code Runtime failed: BYOK provider upstream error: Connection error.",
    });
    assert.isDefined(
      nextAutomaticProviderRetry(offline, undefined, yield* DateTime.now)?.networkDeadline,
    );
  }),
);

it.effect("does not repeat an answer the provider stopped on purpose", () =>
  Effect.gen(function* () {
    for (const message of [
      "stream disconnected before completion: Incomplete response returned, reason: content_filter",
      "HTTP 400: invalid request, stream ended without a finish reason",
    ]) {
      const stopped = makeProviderFailure({ class: "provider_error", code: "other", message });
      assert.isUndefined(nextAutomaticProviderRetry(stopped, undefined, yield* DateTime.now));
    }
  }),
);

it.effect.each([
  { code: "provider.rate-limit", retryable: null, message: busy429 },
  { code: "api_error_429", retryable: null, message: busy429 },
  { code: "429", retryable: true, message: "The model is overloaded. Please try again later." },
  // The 429 may only be in the words, and a retry flag does not make a limit pass.
  { code: null, retryable: null, message: busy429 },
  { code: null, retryable: true, message: busy429 },
  { code: null, retryable: true, message: "Resource has been exhausted (e.g. check quota)." },
  { code: "provider.rate-limit", retryable: false, message: busy429 },
  { code: "insufficient_quota", retryable: null, message: busy429 },
  {
    code: "provider.rate-limit",
    retryable: null,
    message: "Rate limit reached for your plan. Try again later.",
  },
  { class: "usage_limit", code: "provider.rate-limit", retryable: null, message: busy429 },
] satisfies ReadonlyArray<Partial<OrchestrationV2ProviderFailure>>)(
  "never retries a limit, however it is worded or flagged %j",
  (patch) =>
    Effect.gen(function* () {
      assert.isUndefined(
        nextAutomaticProviderRetry({ ...failure, ...patch }, undefined, yield* DateTime.now),
      );
    }),
);

// Vibe 3.2.10 sends these as JSON-RPC internal errors, without the exception type.
it.effect.each([
  ["The model stopped producing output for 300 seconds and the call was stopped", "short"],
  ["The model produced no output within 720 seconds", "short"],
  ["The model provider sent no data for 300 seconds and the call was stopped", "short"],
  ["Model stream ended with the error finish reason.", "short"],
  ["Model stream from custom (nano) ended with the error finish reason.", "short"],
  ["Timed out connecting to the model provider (ConnectTimeout).", "network"],
  ["The model request failed (ReadError).", "network"],
  ["Model stream ended with the content filter finish reason.", "none"],
  ["The command produced no output within 300 seconds", "none"],
  ["Invalid input: The model produced no output within 720 seconds", "none"],
] as const)("handles Vibe's model failure %s with %s retries", ([errorMessage, retry]) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const failure = acpRegistryPromptFailure(
      "mistral-vibe",
      new AcpErrors.AcpRequestError({ code: -32603, errorMessage }),
    );
    const first = nextAutomaticProviderRetry(failure, undefined, now);
    if (retry === "none") return assert.isUndefined(first);
    assert.equal(first?.status, "scheduled");
    if (retry === "network") {
      assert.isDefined(first?.networkDeadline);
    } else {
      assert.isUndefined(first?.networkDeadline);
      assert.equal(
        nextAutomaticProviderRetry(failure, { ...first!, attempt: 5 }, now)?.status,
        "exhausted",
      );
    }
  }),
);

it.effect("schedules a network retry when Devin asks to reconnect", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const disconnected = acpRegistryPromptFailure(
      "devin",
      new AcpErrors.AcpRequestError({
        code: -32010,
        errorMessage: "Connection error, send a message to continue retrying",
      }),
    );
    assert.deepEqual(nextAutomaticProviderRetry(disconnected, undefined, now), {
      status: "scheduled",
      attempt: 1,
      scheduledAt: DateTime.formatIso(DateTime.add(now, { seconds: 5 })),
      networkDeadline: DateTime.formatIso(DateTime.add(now, { hours: 2 })),
    });
  }),
);

it.effect("caps network backoff at ten minutes and keeps the original deadline", () =>
  Effect.gen(function* () {
    let now = yield* DateTime.now;
    const deadline = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
    let retry = nextAutomaticProviderRetry(networkFailure, undefined, now)!;
    for (const seconds of [5, 15, 30, 60, 120, 240, 480, 600, 600]) {
      assert.equal(retry.networkDeadline, deadline);
      now = DateTime.add(now, { seconds });
      assert.equal(retry.scheduledAt, DateTime.formatIso(now));
      retry = nextAutomaticProviderRetry(networkFailure, retry, now)!;
    }
  }),
);

it.effect.each(["stop", "resume"] as const)("offline retry %s", (action) =>
  Effect.gen(function* () {
    const { threadId, error } = yield* seedFailedRun(action + "-network", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    assert.include(automaticProviderRetryPresentation(error)!.label, "when the connection is back");
    yield* TestClock.adjust("5 seconds");
    yield* sweep(() => Effect.succeed(false));
    if (action === "stop") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("stop-offline"),
      });
    }
    yield* TestClock.adjust("2 hours");
    yield* sweep(() =>
      action === "stop" ? Effect.die("a cancelled retry must not probe") : Effect.succeed(false),
    );
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 1);
    assert.equal(
      projection.runs[0]?.automaticProviderRetry?.status,
      action === "stop" ? "cancelled" : "scheduled",
    );
    yield* sweep(() => Effect.succeed(true));
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(threadId)).runs,
      action === "stop" ? 1 : 2,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an outage starting during ordinary provider backoff spends no attempts", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("provider-then-offline");
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* TestClock.adjust("10 seconds");
    yield* sweep(() => Effect.succeed(false)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(false)),
    );
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
    yield* sweep().pipe(Effect.provideService(InternetReach, Effect.succeed(true)));
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("two sweeps share a provider lookup still blocked after its timeout", () =>
  Effect.gen(function* () {
    const { source } = yield* seedFailedRun("offline-dns", false, networkFailure);
    yield* TestClock.adjust("5 seconds");
    const check = sweep().pipe(
      Effect.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getProviderRetryCandidates: () => Effect.succeed([source]),
        }),
      ),
    );
    const callback = vi
      .spyOn(process.getBuiltinModule("node:dns"), "lookup")
      .mockImplementation(() => {});
    const promise = vi
      .spyOn(NodeDns.promises, "lookup")
      .mockImplementation(() => new Promise(() => {}));
    try {
      for (let i = 0; i < 2; i++) {
        const checking = yield* Effect.forkChild(check, { startImmediately: true });
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(checking);
      }
      assert.equal(callback.mock.calls.length + promise.mock.calls.length, 1);
    } finally {
      callback.mockRestore();
      promise.mockRestore();
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("slow providers share one timeout window instead of delaying the others in turn", () =>
  Effect.gen(function* () {
    const { source } = yield* seedFailedRun("slow-links", false, networkFailure);
    const candidates = ["claudeAgent", "claudeAgent_2", "grok", "codex"].map((name) => {
      const id = ProviderInstanceId.make(name);
      return {
        ...source,
        threadId: ThreadId.make(name),
        providerInstanceId: id,
        modelSelection: { ...source.modelSelection, instanceId: id },
      };
    });
    yield* TestClock.adjust("5 seconds");
    const times = new Map<string, number[]>();
    const check = sweep((host) =>
      Effect.gen(function* () {
        const at = DateTime.toEpochMillis(yield* DateTime.now);
        times.set(host, [...(times.get(host) ?? []), at]);
        // Each connection hits its three-second timeout.
        yield* Effect.sleep("3 seconds");
        return false;
      }),
    ).pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getProviderRetryCandidates: () => Effect.succeed(candidates),
        }),
      ),
    );
    const running = yield* Effect.forkChild(check, { startImmediately: true });
    yield* TestClock.adjust("10 seconds");
    yield* Fiber.join(running);
    assert.equal(times.size, 3);
    for (const starts of times.values()) assert.deepEqual(starts, [5000]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a six-hour outage across restart costs no retries and two sweeps resume only once", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun(
      "offline-restart",
      false,
      makeProviderFailure({ class: "provider_error", message: "getaddrinfo ENOTFOUND" }),
    );
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const offline = sweep(() => Effect.succeed(false)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(false)),
    );
    yield* TestClock.adjust("5 seconds");
    yield* offline;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    yield* recovery.reconcile("startup");
    yield* TestClock.adjust("6 hours");
    yield* offline.pipe(Effect.provide(ProjectionStore.layer));
    const waiting = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(waiting.runs, 1);
    assert.deepEqual(waiting.runs[0]?.automaticProviderRetry, source.automaticProviderRetry);
    const online = sweep(() => Effect.succeed(true)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
    );
    yield* Effect.all([online, online], { concurrency: 2 });
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(after.runs, 2);
    assert.equal(after.runs[1]?.providerRetryContinuationOfRunId, source.id);
    assert.equal(after.runs[1]?.automaticProviderRetry?.attempt, 1);
    assert.equal(after.runs[1]?.providerThreadId, source.providerThreadId);
    assert.lengthOf(after.messages, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a stream cut by a provider-only outage waits even after the last ordinary retry", () =>
  Effect.gen(function* () {
    const failure = makeProviderFailure({
      class: "provider_error",
      message: "stream closed before response.completed",
      retryable: false,
    });
    const now = yield* DateTime.now;
    const retry = (online: boolean) =>
      Effect.gen(function* () {
        return yield* retryAfterProviderFailure(
          failure,
          { attempt: 5, status: "started", scheduledAt: null },
          now,
          (yield* makeReachesProvider)("claudeAgent_2"),
          true,
        );
      }).pipe(
        Effect.provideService(InternetReach, Effect.succeed(true)),
        Effect.provideService(ProviderReach, () => Effect.succeed(online)),
      );
    assert.equal((yield* retry(true))?.status, "exhausted");
    const waiting = yield* retry(false);
    assert.equal(waiting?.status, "scheduled");
    assert.isDefined(waiting?.networkDeadline);
  }),
);

it.effect("a blocked fallback host cannot strand Step Code when the internet returns", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun(
      "blocked-fallback",
      true,
      networkFailure,
      false,
      undefined,
      "Finish this.",
      step,
    );
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    let up = false;
    const check = sweep(() => Effect.succeed(false)).pipe(
      Effect.provideService(
        InternetReach,
        Effect.sync(() => up),
      ),
    );
    yield* TestClock.adjust("70 minutes");
    yield* check;
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    up = true;
    yield* TestClock.adjust("5 seconds");
    yield* check;
    yield* check;
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(runs[0]?.automaticProviderRetry?.status, "started");
    assert.lengthOf(runs, 3);
    assert.equal(runs[1]?.status, "queued");
    assert.equal(runs[2]?.providerRetryContinuationOfRunId, source.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a network that lets only the chat's own provider through does not hold it back", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("vpn", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const probed: Array<string> = [];
    yield* TestClock.adjust("5 seconds");
    yield* sweep((host) => Effect.sync(() => probed.push(host) > 0)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(false)),
    );
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    assert.deepEqual(probed, ["chatgpt.com"]);

    // Nor does a cut answer there count as an outage, which would start its tries over each time.
    const retry = (reach: boolean) =>
      Effect.gen(function* () {
        const reaches = (yield* makeReachesProvider)("codex_work");
        return yield* retryAfterProviderFailure(
          networkFailure,
          { attempt: 3, status: "started", scheduledAt: null },
          yield* DateTime.now,
          reaches,
          false,
        );
      }).pipe(
        Effect.provideService(InternetReach, Effect.succeed(false)),
        Effect.provideService(ProviderReach, () => Effect.succeed(reach)),
      );
    assert.equal((yield* retry(true))?.attempt, 4);
    assert.equal((yield* retry(false))?.attempt, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a second start that breaks on the way still carries the request, once", () =>
  Effect.gen(function* () {
    const { source } = yield* seedFailedRun("cut-twice", false, networkFailure);
    const again = {
      ...source,
      id: RunId.make("run:again"),
      activeAttemptId: null,
      userMessageId: MessageId.make("message:again"),
      providerRetryContinuationOfRunId: source.id,
    } as typeof source;
    const message = { id: source.userMessageId, text: "Build it.", attachments: [] };
    const asked = (reported: boolean) =>
      uncertainRequest(
        {
          getThreadRecords: (_thread, _fields, filter) =>
            Effect.succeed({
              attempts: [],
              providerTurns:
                reported && filter?.attemptRunIds?.includes(source.id)
                  ? [{ runAttemptId: source.activeAttemptId }]
                  : [],
              runs: [source],
              messages: filter?.messageIds?.includes(message.id) ? [message] : [],
            } as never),
        },
        again,
        undefined,
      );
    const request = yield* asked(false);
    assert.equal(request?.message.text, "Build it.");
    const { text, carriesRequestOfRunId } = providerRetryCommand(again, [], request);
    assert.equal(carriesRequestOfRunId, source.id);
    assert.equal(text.split("Build it.").length, 2);
    assert.include(text, "may or may not have reached you");
    assert.isUndefined(yield* asked(true));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a request that already carried an unread message does not tell it twice", () =>
  Effect.gen(function* () {
    const { source } = yield* seedFailedRun("carried-unread", false, networkFailure);
    const unread = { id: "steer", text: "Costs $& and $1.", attachments: [] } as never;
    // The turn that went on after a restart, whose own start then found no network.
    const request = withUnreadMessages("Carry on with the build.", [unread]);
    const { midTurnReplay, text } = providerRetryCommand(source, [unread], {
      runId: source.id,
      message: request,
    });
    assert.equal(text.split("Costs $& and $1.").length, 2);
    assert.include(text, "Carry on with the build.");
    assert.lengthOf(midTurnReplay!.messages, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a start the provider was too busy for keeps its request too", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun("busy-start");
    assert.isUndefined(source.automaticProviderRetry.networkDeadline);
    yield* TestClock.adjust("10 seconds");
    yield* sweep();
    const { runs, messages } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
      threadId,
    );
    const text = messages.find(({ id }) => id === runs[1]?.userMessageId)?.text ?? "";
    assert.equal(text.split("Do the work.").length, 2);
    assert.include(text, "may or may not have reached you");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a compaction the provider cut is asked for again word for word", () =>
  Effect.gen(function* () {
    const { source } = yield* seedFailedRun("cut-compaction", false, networkFailure);
    const command = { id: source.userMessageId, text: "/compact", attachments: [] };
    const request = yield* uncertainRequest(
      { getThreadRecords: () => Effect.die("Its own message is all it needs") },
      source,
      command as never,
    );
    assert.equal(providerRetryCommand(source, [], request).text, "/compact");
    // With a message to pass on it would no longer be a compaction, only words about one.
    const news = { id: "news", text: "One more thing.", attachments: [] } as never;
    const { text, midTurnReplay, carriesRequestOfRunId } = providerRetryCommand(
      source,
      [news],
      request,
    );
    assert.isUndefined(carriesRequestOfRunId);
    assert.include(text, "One more thing.");
    assert.notInclude(text, "/compact");
    assert.isUndefined(midTurnReplay?.request);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a restart passes on whose request a retry repeated", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun("carried-on", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* TestClock.adjust("5 seconds");
    yield* sweep(() => Effect.succeed(true));
    const retry = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
    assert.equal(retry.carriesRequestOfRunId, source.id);

    // The server stops before the retry's prompt went out, so the next run sends the same text.
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    yield* recovery.reconcile("startup");
    yield* continueRestartedRun({ threadId, sourceRunId: retry.id });
    const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
    const again = runs[2]!;
    assert.equal(again.restartContinuationOfRunId, retry.id);
    assert.equal(again.carriesRequestOfRunId, source.id);
    const text = messages.find(({ id }) => id === again.userMessageId);
    assert.equal(text?.text.split("Do the work.").length, 2);

    // When that one breaks too, the request is wrapped in one warning, not two.
    const request = yield* uncertainRequest(threads, again, text);
    assert.equal(request?.runId, source.id);
    const third = providerRetryCommand(again, [], request);
    assert.equal(third.text.split("may or may not have reached you").length, 2);
    assert.equal(third.carriesRequestOfRunId, source.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "so does Resume when the prompt was dropped (steered: %s)",
  (steered) =>
    Effect.gen(function* () {
      const { threadId, source } = yield* seedFailedRun("carried-resume", false, networkFailure);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* TestClock.adjust("5 seconds");
      yield* sweep(() => Effect.succeed(true));
      const before = yield* orchestrator.getThreadProjection(threadId);
      const retry = before.runs[1]!;
      const attempt = before.attempts.find((candidate) => candidate.id === retry.activeAttemptId)!;
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          // A steer before the retry's prompt went out sends its own words instead.
          ...(steered
            ? [
                {
                  id: EventId.make("event:steered-attempt"),
                  type: "run-attempt.updated" as const,
                  threadId,
                  runId: retry.id,
                  occurredAt: now,
                  payload: { ...attempt, reason: "steering_restart" as const },
                },
              ]
            : []),
          {
            id: EventId.make("event:dropped-turn"),
            type: "provider-turn.updated",
            threadId,
            runId: retry.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("turn:dropped"),
              providerThreadId: retry.providerThreadId!,
              nodeId: retry.rootNodeId!,
              runAttemptId: retry.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "interrupted",
              promptDropped: true,
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make("event:stopped-retry"),
            type: "run.updated",
            threadId,
            runId: retry.id,
            occurredAt: now,
            payload: { ...retry, status: "interrupted", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume-dropped-retry"),
        messageId: MessageId.make("message:resume-dropped-retry"),
        threadId,
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: retry.id,
        text: "Continue where you left off.",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs[2]!;
      assert.equal(resumed.promptRecoveryOfRunId, retry.id);
      assert.equal(resumed.carriesRequestOfRunId, steered ? undefined : source.id);

      // A restart sends Resume's own words, so the request has to come back as history.
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      yield* recovery.reconcile("startup");
      yield* continueRestartedRun({ threadId, sourceRunId: resumed.id });
      const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        messages.find(({ id }) => id === runs[3]!.userMessageId)?.text,
        "Continue where you left off.",
      );
      assert.isUndefined(runs[3]!.carriesRequestOfRunId);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a sign-out scheduled by an older version is left to the owner", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun(
      "cut-logout",
      false,
      networkFailure,
      false,
      undefined,
      "/logout",
    );
    yield* TestClock.adjust("5 seconds");
    yield* sweep(() => Effect.succeed(true));
    const { runs } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    assert.lengthOf(runs, 1);
    assert.equal(runs[0]?.automaticProviderRetry?.status, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a request keeps a file it shares with a message that was read meanwhile", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun("shared-file", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const [message] = (yield* orchestrator.getThreadProjection(threadId)).messages;
    const file = {
      type: "image" as const,
      id: "shared-picture",
      name: "shared.png",
      mimeType: "image/png",
      sizeBytes: 4,
    } as never;
    const read = {
      ...message!,
      id: MessageId.make("message:already-read"),
      text: "Look at this.",
      attachments: [file],
    };
    yield* TestClock.adjust("5 seconds");
    yield* orchestrator.dispatch(
      providerRetryCommand(source, [read], {
        runId: source.id,
        message: { ...message!, attachments: [file] },
      }),
    );
    const { runs, messages } = yield* orchestrator.getThreadProjection(threadId);
    const retry = messages.find(({ id }) => id === runs[1]?.userMessageId);
    assert.include(retry?.text ?? "", "Do the work.");
    assert.notInclude(retry?.text ?? "", "Look at this.");
    assert.lengthOf(retry?.attachments ?? [], 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a queue sent on by hand goes instead of the waiting retry", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("resumed-queue", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("card-answer"),
      messageId: MessageId.make("async-answer:question"),
      threadId,
      text: "The second one.",
      attachments: [],
      createdBy: "user",
      creationSource: "server",
      dispatchMode: { type: "queue_after_active" },
    });
    const queued = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(queued.runs[0]?.automaticProviderRetry?.status, "scheduled");
    assert.equal(queued.runs[1]?.status, "queued");
    yield* orchestrator.dispatch({
      type: "queue.resume",
      commandId: CommandId.make("resume-queue"),
      threadId,
    });
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(after.runs[0]?.automaticProviderRetry?.status, "cancelled");
    assert.isFalse(waitsForInternet(after.runs));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("what waited for a retry goes on behind the lead's message that took its place", () =>
  Effect.gen(function* () {
    const { source, threadId } = yield* seedFailedRun("replaced-retry", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    // The result of its own subagent, say. Nobody looks at a subagent's queue to resume it.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("news-while-offline"),
      messageId: MessageId.make("news-while-offline"),
      threadId,
      text: "The build is done.",
      attachments: [],
      createdBy: "agent",
      creationSource: "server",
      notification: { source: { kind: "system" }, outcome: "completed", summary: "Build done" },
      dispatchMode: { type: "queue_after_active" },
    });
    const news = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
      runs.find((run) => run.userMessageId === "news-while-offline"),
    );
    assert.deepEqual((yield* news)?.queueHoldReason, { kind: "failure", sourceRunId: source.id });
    yield* send(threadId, "Do this instead.", false, ThreadId.make("thread:lead"));
    const waiting = yield* news;
    assert.equal(waiting?.status, "queued");
    assert.isFalse(waiting?.queueHeld ?? false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["its lead", ThreadId.make("thread:lead"), false],
  ["another chat", ThreadId.make("thread:other"), true],
] as const)(
  "a message from %s to a failed subagent decides what goes on in its queue",
  ([, sender, held]) =>
    Effect.gen(function* () {
      const { source, threadId } = yield* seedFailedRun("failed-subagent", false, networkFailure);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      const lead = ThreadId.make("thread:lead");
      yield* sink.write({
        events: [
          {
            id: EventId.make("becomes-a-subagent"),
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: thread.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...thread,
              lineage: {
                ...thread.lineage,
                parentThreadId: lead,
                rootThreadId: lead,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("news-while-it-waits"),
        messageId: MessageId.make("news-while-it-waits"),
        threadId,
        text: "The build is done.",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        notification: { source: { kind: "system" }, outcome: "completed", summary: "Build done" },
        dispatchMode: { type: "queue_after_active" },
      });
      // The last try is over, and the lead was told that it failed.
      yield* orchestrator.dispatch({
        type: "provider-retry.cancel",
        commandId: CommandId.make("no-more-tries"),
        threadId,
        runId: source.id,
      });
      yield* send(threadId, "Go on.", false, sender);
      const news = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.userMessageId === "news-while-it-waits",
      );
      assert.equal(news?.status, "queued");
      assert.equal(news?.queueHeld ?? false, held);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["news", "scheduled task"] as const)(
  "a message held for a retry that can't go on stays held behind a turn of the server's own (%s)",
  (kind) =>
    Effect.gen(function* () {
      const key = kind.replaceAll(" ", "-");
      const { source, threadId } = yield* seedFailedRun(`held-${key}`, true, networkFailure);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const held = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
        runs.find((run) => run.ordinal === 2)!,
      );
      const queueHoldReason = { kind: "failure" as const, sourceRunId: source.id };
      const queued = yield* held;
      const { providerThreads } = yield* orchestrator.getThreadProjection(threadId);
      const providerThread = providerThreads.find(({ id }) => id === source.providerThreadId)!;
      const occurredAt = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make(`held:${key}`),
            type: "run.updated",
            threadId,
            runId: queued.id,
            occurredAt,
            payload: { ...queued, queueHeld: true, queueHoldReason },
          },
          {
            id: EventId.make(`broken:${key}`),
            type: "provider-thread.updated",
            threadId,
            occurredAt,
            payload: { ...providerThread, status: "error" },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`own:${key}`),
        messageId: MessageId.make(`own:${key}`),
        threadId,
        text: "The build is done.",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        ...(kind === "news"
          ? {
              notification: {
                source: { kind: "system" as const },
                outcome: "completed" as const,
                summary: "Build done",
              },
              dispatchMode: { type: "queue_after_active" as const },
            }
          : {
              scheduledTaskId: ScheduledTaskId.make(key),
              dispatchMode: { type: "start_immediately" as const },
            }),
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        runs.find((run) => run.id === source.id)?.automaticProviderRetry?.status,
        "cancelled",
      );
      const after = yield* held;
      assert.equal(after.queueHeld, true);
      assert.deepEqual(after.queueHoldReason, queueHoldReason);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["10 seconds", "5 minutes", "70 minutes"] as const)(
  "a resumed chat keeps its two minutes of work across %s offline",
  (duration) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("2 minutes");
      const { threadId, source } = yield* seedFailedRun("work-clock", false, networkFailure);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worked = 120_000;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("work-clock"),
            threadId,
            runId: source.id,
            occurredAt: yield* DateTime.now,
            payload: {
              ...source,
              workStartedAt: DateTime.subtract(source.startedAt, { milliseconds: worked }),
            },
          },
        ],
      });
      yield* TestClock.adjust(duration);
      yield* sweep(() => Effect.succeed(false));
      yield* sweep(() => Effect.succeed(true));
      yield* TestClock.adjust("5 seconds");
      const resumed = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
      const shell = (yield* orchestrator.getThreadShell(threadId))!;
      assert.equal(resumed.providerRetryContinuationOfRunId, source.id);
      assert.equal(
        DateTime.toEpochMillis(yield* DateTime.now) -
          DateTime.toEpochMillis(shell.activityRunStartedAt!),
        worked + 5_000,
      );
      assert.deepEqual(resumed.workStartedAt, shell.activityRunStartedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("chat lists count a connection wait from the failure until Stop or resume", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const shells = (threadId: ThreadId) =>
      Effect.gen(function* () {
        return [
          (yield* orchestrator.getThreadShell(threadId))!,
          ProjectionStore.threadShellFromProjection(
            yield* orchestrator.getThreadProjection(threadId),
          ),
        ];
      });
    const waiting = yield* seedFailedRun("list-wait", false, networkFailure);
    const stopped = yield* seedFailedRun("list-stop", false, networkFailure);
    const busy = yield* seedFailedRun("list-busy");
    for (const shell of yield* shells(busy.threadId)) assert.isNull(turnWait(shell));
    yield* TestClock.adjust("70 minutes");
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const shell of yield* shells(waiting.threadId)) {
      const wait = turnWait(shell);
      assert.isNotNull(wait);
      assert.equal(turnWaitLabel(wait!), "Waiting for connection");
      assert.equal(turnWaitClock(wait!, now), "1h 10m");
    }
    yield* orchestrator.dispatch({
      type: "thread.stop",
      threadId: stopped.threadId,
      commandId: CommandId.make("list-stop"),
    });
    yield* sweep(() => Effect.succeed(true));
    for (const chat of [waiting, stopped])
      for (const shell of yield* shells(chat.threadId)) assert.isNull(turnWait(shell));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a long outage ends in stages, with another drop on resume", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("flapping", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    let internet = false;
    let provider = false;
    const check = sweep(() => Effect.succeed(provider)).pipe(
      Effect.provideService(
        InternetReach,
        Effect.sync(() => internet),
      ),
    );
    yield* TestClock.adjust("3 hours");
    yield* check;
    internet = true;
    yield* check;
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.automaticProviderRetry?.status,
      "scheduled",
    );
    yield* TestClock.adjust("2 minutes");
    internet = provider = true;
    yield* check;
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(after.runs, 2);
    const droppedAgain = nextAutomaticProviderRetry(
      networkFailure,
      after.runs[1]?.automaticProviderRetry,
      yield* DateTime.now,
    );
    assert.equal(droppedAgain?.status, "scheduled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("waits for the provider beyond two hours even when the internet is up", () =>
  Effect.gen(function* () {
    const { threadId, source } = yield* seedFailedRun("provider-offline", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const check = sweep(() => Effect.succeed(false)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
    );
    yield* TestClock.adjust("5 seconds");
    yield* check;
    yield* TestClock.adjust("2 hours");
    yield* check;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(projection.runs, 1);
    assert.deepEqual(projection.runs[0]?.automaticProviderRetry, source.automaticProviderRetry);
    yield* TestClock.adjust("4 hours");
    yield* check;
    const online = sweep(() => Effect.succeed(true)).pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
    );
    yield* Effect.all([online, online], { concurrency: 2 });
    const resumed = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(resumed.runs, 2);
    assert.equal(resumed.runs[1]?.providerRetryContinuationOfRunId, source.id);
    assert.equal(resumed.runs[1]?.automaticProviderRetry?.attempt, 1);
  }).pipe(Effect.provide(layerTest)),
);

const retryPipeline = (
  scenario: "network" | "flaps" | "short" | "start" | "two starts" | "sign-out",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const flaps = scenario === "flaps";
      const short = scenario === "short";
      const cwd = yield* checkpointWorkspace("automatic-provider-retry");
      const starts: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      let assertAdmission = (
        _input: ProviderAdapter.ProviderAdapterV2TurnInput,
      ): Effect.Effect<void> => Effect.void;
      let ensuredThreads = 0;
      const signOut = scenario === "sign-out";
      const cutStarts = scenario === "start" || signOut ? 1 : scenario === "two starts" ? 2 : 0;
      const cut: Array<string> = [];
      let dropOpen = flaps;
      let dropResume = flaps;
      const resumed: Array<string> = [];
      const replayAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
        ...adapter,
        openSession: (sessionInput) =>
          Effect.gen(function* () {
            if (dropOpen) {
              dropOpen = false;
              return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: sessionInput.providerSessionId,
                cause: new Error("getaddrinfo ENOTFOUND provider.example"),
              });
            }
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            const now = yield* DateTime.now;
            return {
              instanceId,
              driver,
              providerSessionId: sessionInput.providerSessionId,
              providerSession: {
                id: sessionInput.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: (input) =>
                Effect.sync(() => {
                  ensuredThreads += 1;
                  return {
                    ...input.existingProviderThread!,
                    nativeThreadRef: {
                      driver,
                      nativeId: "existing-native-conversation",
                      strength: "strong" as const,
                    },
                  };
                }),
              canReuseLoadedThread: () => !flaps,
              resumeThread: ({ providerThread }) =>
                Effect.gen(function* () {
                  if (dropResume) {
                    dropResume = false;
                    return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver,
                      providerSessionId: sessionInput.providerSessionId,
                      providerThreadId: providerThread.id,
                      cause: new Error("getaddrinfo ENOTFOUND provider.example"),
                    });
                  }
                  resumed.push(providerThread.nativeThreadRef!.nativeId!);
                  return providerThread;
                }),
              startTurn: (input) =>
                Effect.gen(function* () {
                  if (cut.length < cutStarts) {
                    cut.push(input.message.text);
                    return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver,
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                      runId: input.runId,
                      cause: Object.assign(new Error("no provider"), { code: "EAI_AGAIN" }),
                    });
                  }
                  starts.push(input);
                  yield* assertAdmission(input);
                  const now = yield* DateTime.now;
                  const providerTurnId = ProviderTurnId.make(`turn:${input.attemptId}`);
                  const first = starts.length === 1;
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: input.providerThread.id,
                      nodeId: input.rootNodeId,
                      runAttemptId: input.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${providerTurnId}`,
                        strength: "strong",
                      },
                      ordinal: input.providerTurnOrdinal,
                      status: first ? "failed" : "completed",
                      startedAt: now,
                      completedAt: now,
                    },
                  });
                  if (first)
                    yield* Queue.offer(events, {
                      type: "turn_item.updated",
                      driver,
                      turnItem: {
                        id: TurnItemId.make("completed-side-effect"),
                        threadId: input.threadId,
                        runId: input.runId,
                        nodeId: input.rootNodeId,
                        providerThreadId: input.providerThread.id,
                        providerTurnId,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 2,
                        type: "command_execution",
                        input: "completed-side-effect",
                        output: "done",
                        exitCode: 0,
                        status: "completed",
                        title: "Finished tool",
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                      },
                    });
                  yield* Queue.offer(
                    events,
                    first
                      ? {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId,
                          runOrdinal: input.runOrdinal,
                          status: "failed",
                          failure: short
                            ? makeProviderFailure({
                                class: "provider_error",
                                code: "responseStreamDisconnected",
                                message: "The response stream disconnected.",
                              })
                            : networkFailure,
                          failureItemOrdinal: 3,
                          threadDisposition: "reusable",
                        }
                      : {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId,
                          runOrdinal: input.runOrdinal,
                          status: "completed",
                          failure: null,
                          threadDisposition: "reusable",
                        },
                  );
                }),
              steerTurn: () => Effect.void,
              interruptTurn: () => Effect.void,
              respondToRuntimeRequest: () => Effect.void,
              readThreadSnapshot: () => Effect.die("must not rebuild native context"),
              forkThread: () => Effect.die("must not fork native context"),
              rollbackThread: () => Effect.die("must not rewind native context"),
            };
          }),
      };
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "automatic-provider-retry-pipeline", runtimePolicyOverride: { cwd } },
        ProviderAdapterRegistry.layerFromAdapters([replayAdapter]),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:automatic-provider-retry-pipeline");
        assertAdmission = (input) =>
          orchestrator.getThreadProjection(threadId).pipe(
            Effect.orDie,
            Effect.tap((projection) =>
              Effect.sync(() => {
                const run = projection.runs.find((run) => run.id === input.runId)!;
                const attempt = projection.attempts.find(
                  (attempt) => attempt.id === input.attemptId,
                )!;
                assert.equal(
                  attempt.providerStartRequested,
                  run.providerRetryContinuationOfRunId === undefined ? undefined : true,
                );
              }),
            ),
            Effect.asVoid,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:retry-pipeline"),
          threadId,
          projectId: ProjectId.make("project:retry-pipeline"),
          title: "Resume work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const waitForFailure = (ordinal: number) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.payload.status === "failed" &&
                event.payload.ordinal === ordinal,
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
        const drops = flaps ? 1 : cutStarts;
        const earlyDrop = drops > 0;
        const failed = yield* waitForFailure(drops + 1);
        const failures = yield* Effect.forEach(
          Array.from({ length: drops }, (_, index) => index + 1),
          waitForFailure,
        );
        yield* send(threadId, signOut ? "/logout" : "Do the work.");
        yield* worker.drain();
        if (signOut) {
          yield* Fiber.join(failures[0]!);
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(cut, ["/logout"]);
          assert.isUndefined(runs[0]?.automaticProviderRetry);
          return;
        }
        for (const [index, dropped] of failures.entries()) {
          yield* Fiber.join(dropped);
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[index]!;
          assert.equal(run.automaticProviderRetry?.status, "scheduled");
          assert.isEmpty(starts);
          yield* TestClock.adjust(index === 0 ? "10 seconds" : "1 minute");
          yield* sweep(() => Effect.succeed(true));
          yield* worker.drain();
        }
        yield* Fiber.join(failed);
        const child = yield* orchestrator.getThreadProjection(threadId);
        const source = child.runs.at(-1)!;
        assert.equal(source.automaticProviderRetry?.status, "scheduled");
        yield* TestClock.adjust(drops > 1 ? "2 minutes" : earlyDrop ? "15 seconds" : "5 seconds");
        if (flaps) {
          const failedResume = yield* waitForFailure(3);
          yield* sweep(() => Effect.succeed(true));
          yield* worker.drain();
          yield* Fiber.join(failedResume);
          const tried = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          assert.equal(tried.automaticProviderRetry?.status, "scheduled");
          assert.lengthOf(starts, 1);
          yield* TestClock.adjust("30 seconds");
        }
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "run.updated" && event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild({ startImmediately: true }),
        );
        if (!short) yield* sweep(() => Effect.succeed(false));
        assert.lengthOf(starts, 1);
        yield* TestClock.adjust("5 seconds");
        yield* sweep(() => Effect.succeed(true));
        yield* worker.drain();
        yield* Fiber.join(completed);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.at(-1)?.status, "completed");
        assert.lengthOf(starts, 2);
        assert.deepEqual(
          starts.map((input) => input.modelSelection),
          [modelSelection, modelSelection],
        );
        // A start that broke on the way may have arrived, so the same words never go out twice.
        const sent = [...cut, ...starts.map((input) => input.message.text)];
        assert.equal(sent.filter((text) => text === "Do the work.").length, 1);
        // Each of those starts has it once, never a second time as history.
        assert.equal(sent.join("\n").split("Do the work.").length - 1, 1 + cut.length);
        if (cut.length > 0) assert.include(starts[0]!.message.text, "may or may not have reached");
        assert.equal(ensuredThreads, 1);
        assert.deepEqual(
          starts.map((input) => input.providerThread.nativeThreadRef?.nativeId),
          ["existing-native-conversation", "existing-native-conversation"],
        );
        assert.isTrue(resumed.every((nativeId) => nativeId === "existing-native-conversation"));
        assert.equal(
          after.turnItems.filter((item) => item.id === "completed-side-effect").length,
          1,
        );
        assert.lengthOf(after.runs, (flaps ? 3 : 2) + drops);
        assert.equal(after.runs.at(-1)?.status, "completed");
        assert.equal(
          after.attempts.find((attempt) => attempt.runId === after.runs.at(-1)?.id)
            ?.providerStartRequested,
          true,
        );
      }).pipe(
        Effect.provide(
          ThreadManagement.layer.pipe(
            Layer.provideMerge(runtime),
            Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
            Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(database))),
            Layer.provideMerge(ServerSettings.layerTest()),
          ),
        ),
      );
    }),
  );

it.effect("resumes partial provider work without replaying its prompt or completed tools", () =>
  retryPipeline("network"),
);
it.effect(
  "recovers a dropped session open and another drop during resume without repeating work",
  () => retryPipeline("flaps"),
);

it.effect("a failed start before the first provider turn keeps the original instructions", () =>
  retryPipeline("start"),
);

it.effect("a sign-out that failed waits for no retry", () => retryPipeline("sign-out"));

it.effect("a second failed start does not end the retries or double the request", () =>
  retryPipeline("two starts"),
);

it.effect("a brief disconnect still finishes the interrupted work", () => retryPipeline("short"));

it.effect.each(["settled_only", "always"] as const)(
  "a nested delegated task shows its network wait and publishes only the final result (%s)",
  (completionWake) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const root = ThreadId.make("thread:outer");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-outer"),
        threadId: root,
        projectId: ProjectId.make("project:automatic-provider-retry"),
        title: "Outer task",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(root, "Check the work.");
      const delegate = (parentThreadId: ThreadId) =>
        Effect.gen(function* () {
          const parent = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate-${parentThreadId}`),
            parentThreadId,
            parentRunId: parent.id,
            parentNodeId: parent.rootNodeId!,
            task: "Check the work.",
            completionWake,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
          return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        });
      const middle = (yield* delegate(root)).childThreadId!;
      const task = yield* delegate(middle);
      const threadId = task.childThreadId!;
      const child = yield* orchestrator.getThreadProjection(threadId);
      const source = child.runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("outage"),
            threadId,
            runId: source.id,
            occurredAt: now,
            payload: {
              ...source,
              startedAt: now,
              completedAt: now,
              status: "failed",
              automaticProviderRetry: nextAutomaticProviderRetry(networkFailure, undefined, now),
            },
          },
          {
            type: "provider-thread.updated",
            id: EventId.make("idle"),
            threadId,
            runId: source.id,
            occurredAt: now,
            payload: {
              ...child.providerThreads[0]!,
              status: "idle",
              nativeThreadRef: { driver, nativeId: "saved-chat", strength: "strong" },
            },
          },
        ],
      });
      yield* TestClock.adjust("3 minutes");
      yield* orchestrator.recoverDelegatedTasks;
      yield* orchestrator.recoverDelegatedTask(threadId);
      const waiting = yield* orchestrator.getThreadProjection(middle);
      const card = waiting.turnItems.find((item) => item.type === "subagent");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(threadId, task.id));
      assert.isNull(waiting.subagents[0]?.result);
      assert.isUndefined(waiting.subagents[0]?.completionDelivery);
      assert.equal(waiting.subagents[0]?.progress, "Waiting for internet");
      assert.equal(card?.progress, "Waiting for internet");
      assert.equal((yield* orchestrator.getThreadProjection(root)).subagents[0]?.status, "running");
      yield* sweep(() => Effect.succeed(true));
      yield* orchestrator.recoverDelegatedTask(threadId);
      const resumed = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(resumed.runs, 2);
      assert.isUndefined((yield* orchestrator.getThreadProjection(middle)).subagents[0]?.progress);
      const retry = resumed.runs[1]!;
      const wake =
        completionWake === "always"
          ? yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (event) =>
                  event.threadId === middle &&
                  event.type === "message.updated" &&
                  event.payload.delegatedCompletion !== undefined,
              ),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkChild({ startImmediately: true }),
            )
          : undefined;
      const end = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("done"),
            threadId,
            runId: retry.id,
            occurredAt: end,
            payload: { ...retry, status: "completed", startedAt: end, completedAt: end },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTask(threadId);
      yield* orchestrator.recoverDelegatedTask(threadId);
      if (wake) yield* Fiber.join(wake);
      const done = yield* orchestrator.getThreadProjection(middle);
      assert.equal(done.subagents[0]?.status, "completed");
      assert.lengthOf(
        done.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
        1,
      );
      assert.lengthOf(
        done.messages.filter((m) => m.delegatedCompletion !== undefined),
        completionWake === "always" ? 1 : 0,
      );
    }).pipe(Effect.provide(testRuntime(true))),
);

it.effect("deleting a chat releases its declined restart even if recovery calls back again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:deleted-decline");
    yield* createAsking(threadId);
    yield* send(threadId, "Do the work.");
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    yield* recovery.reconcile("startup");
    const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
    const decline = orchestrator.recoverDelegatedTask(threadId, runId, "restart");
    // Observe the actual retained keys without publishing a diagnostic service on the server.
    const retained = new Set<Map<unknown, unknown>>();
    const set = Map.prototype.set;
    const writes = vi.spyOn(Map.prototype, "set").mockImplementation(function (
      this: Map<unknown, unknown>,
      key,
      value,
    ) {
      if (key === threadId && value === runId) retained.add(this);
      return set.call(this, key, value);
    });
    try {
      yield* decline;
      const kept = () => [...retained].some((map) => map.get(threadId) === runId);
      assert.isTrue(kept());
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-decline"),
        threadId,
      });
      assert.isFalse(kept());
      yield* decline;
      assert.isFalse(kept());
    } finally {
      writes.mockRestore();
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a scheduled prompt starts right away when a limited chat is settled before arming",
  () => {
    const autoResumeSettings = ServerSettings.layerTest({
      autoResumeLimitedThreads: true,
    }).pipe(Layer.orDie);
    const autoResumeLayer = ThreadManagement.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          database,
          ProjectionStore.layer.pipe(Layer.provide(database)),
          EffectOutbox.layer.pipe(Layer.provide(database)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "automatic-provider-retry-auto-resume" },
            ProviderAdapterRegistry.layerFromAdapters([adapter]),
            {
              databaseLayer: database,
              runEffectWorker: false,
              runContinuationWorker: false,
              serverSettingsLayer: autoResumeSettings,
            },
          ),
        ),
      ),
      Layer.provideMerge(autoResumeSettings),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
      const { threadId } = yield* seedFailedRun(
        "settled-limit-schedule",
        false,
        makeProviderFailure({ class: "usage_limit", message: "Out of usage.", resetAt }),
      );
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-limited-chat"),
        threadId,
      });
      const settledShell = (yield* orchestrator.getThreadShell(threadId))!;
      assert.isNull(
        limitRecoveryCommand(settledShell, true, DateTime.toEpochMillis(yield* DateTime.now)),
      );
      const messageId = MessageId.make("scheduled:settled-limit");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled:settled-limit"),
        threadId,
        messageId,
        text: "Check nightly build.",
        attachments: [],
        scheduledTaskId: ScheduledTaskId.make("nightly-build"),
        deliveryIntent: "auto",
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs.find((run) => run.userMessageId === messageId)?.status, "starting");
    }).pipe(Effect.provide(autoResumeLayer));
  },
);

it.effect("retry follows the selected Codex gateway across a configuration change", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const { threadId } = yield* seedFailedRun("custom-provider", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const probed: string[] = [];
    const probe = (target: string) =>
      Effect.sync(() => {
        probed.push(target);
        return target === "https://online.example:8443";
      });
    const config = (provider: string) =>
      fs.writeFileString(
        `${home}/config.toml`,
        `model_provider = "${provider}"
[model_providers.offline]
base_url = "https://offline.example/v1"
[model_providers.online]
base_url = "https://online.example:8443/api/v1?example=1"
`,
      );
    const environment = Effect.provideService(HostProcess.Environment, { CODEX_HOME: home });
    const reaches = yield* makeReachesProvider.pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
      Effect.provideService(ProviderReach, probe),
      environment,
    );
    yield* config("offline");
    assert.isFalse(yield* reaches(instanceId)!);
    yield* TestClock.adjust("5 seconds");
    yield* sweep(probe).pipe(environment);
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
    yield* config("online");
    yield* sweep(probe).pipe(environment);
    assert.deepEqual(probed, ["offline.example", "offline.example", "https://online.example:8443"]);
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(layerTest, NodeServices.layer))),
);

it.effect(
  "Codex retry reads the instance home and honors the active profile and launch override",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const probes: string[] = [];
      const reaches = yield* makeReachesProvider.pipe(
        Effect.provideService(InternetReach, Effect.succeed(true)),
        Effect.provideService(ProviderReach, (target) =>
          Effect.sync(() => probes.push(target) > 0),
        ),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          ServerSettings.layerTest({
            providerInstances: {
              [instanceId]: { driver, config: { homePath: home } },
              [ProviderInstanceId.make("codex_alt")]: {
                driver,
                config: {
                  homePath: home,
                  launchArgs: `-c model_provider=other --config 'model_providers.other.base_url="https://override.example/v1"'`,
                },
              },
            },
          }).pipe(Layer.orDie),
        ),
      );
      const file = `${home}/config.toml`;
      yield* fs.writeFileString(
        file,
        `model_provider = "other"
profile = "chosen"
[profiles.chosen]
model_provider = "test"
[model_providers.test]
base_url = "https://profile.example/v1"
[model_providers.other]
base_url = "https://unused.example/v1"`,
      );
      yield* reaches(instanceId)!;
      yield* reaches("codex_alt")!;
      yield* fs.writeFileString(file, "incomplete = [");
      yield* reaches(instanceId)!;
      assert.deepEqual(probes, ["profile.example", "override.example", providerHost(instanceId)]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a gateway on a custom port retries through the computer proxy", () =>
  Effect.gen(function* () {
    const { threadId } = yield* seedFailedRun("gateway-proxy", false, networkFailure);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const probed: string[] = [];
    const probe = (target: string) =>
      Effect.sync(() => {
        probed.push(target);
        return target === "http://proxy.example:3128";
      });
    const reaches = yield* makeReachesProvider.pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
      Effect.provideService(ProviderReach, probe),
    );
    const online = yield* reaches(instanceId)!;
    yield* TestClock.adjust("5 seconds");
    yield* sweep(probe);
    assert.deepEqual(probed, ["http://proxy.example:3128", "http://proxy.example:3128"]);
    assert.isTrue(online);
    assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(HostProcess.Environment, {
      OPENAI_BASE_URL: "https://gateway.example:8443/v1",
      HTTPS_PROXY: "http://proxy.example:3128",
    }),
  ),
);

it.effect("a gateway excluded from the computer proxy is still probed directly", () =>
  Effect.gen(function* () {
    const reaches = yield* makeReachesProvider;
    assert.isTrue(yield* reaches("claudeAgent")!);
  }).pipe(
    Effect.provideService(InternetReach, Effect.succeed(true)),
    Effect.provideService(ProviderReach, (target) =>
      Effect.succeed(target === "https://gateway.example:8443"),
    ),
    Effect.provideService(HostProcess.Environment, {
      ANTHROPIC_BASE_URL: "https://gateway.example:8443/v1",
      HTTPS_PROXY: "http://proxy.example:3128",
      NO_PROXY: "internal.test, .example:8443",
    }),
  ),
);

it.effect(
  "a custom gateway or instance proxy probes its own host instead of the default vendor host",
  () =>
    Effect.gen(function* () {
      const probed: Array<string> = [];
      const reaches = yield* makeReachesProvider.pipe(
        Effect.provideService(InternetReach, Effect.succeed(true)),
        Effect.provideService(ProviderReach, (host) =>
          Effect.sync(() => {
            probed.push(host);
            return host !== "api.anthropic.com" && host !== "chatgpt.com";
          }),
        ),
        Effect.provide(
          ServerSettings.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent_gateway")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                environment: [{ name: "ANTHROPIC_BASE_URL", value: "https://gateway.example/api" }],
              },
              [ProviderInstanceId.make("claudeAgent_local")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                environment: [{ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4000" }],
              },
              [ProviderInstanceId.make("codex_proxy")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                environment: [{ name: "HTTPS_PROXY", value: "http://proxy.example:3128" }],
              },
            },
          }).pipe(Layer.orDie),
        ),
      );

      assert.isTrue(yield* reaches("claudeAgent_gateway")!);
      assert.isTrue(yield* reaches("claudeAgent_local")!);
      assert.isTrue(yield* reaches("codex_proxy")!);
      assert.deepEqual(probed, ["gateway.example", "http://proxy.example:3128"]);
    }),
);

it.effect(
  "a cut answer still runs its five ordinary retries when general internet is up and only the guessed vendor host is blocked",
  () =>
    Effect.gen(function* () {
      const cutOff = makeProviderFailure({
        class: "provider_error",
        message: "stream closed before response.completed",
        retryable: true,
      });
      const now = yield* DateTime.now;
      const reaches = (yield* makeReachesProvider)("codex_work");
      // First retry runs normally (no networkDeadline) even if chatgpt.com is blocked by a VPN.
      const first = yield* retryAfterProviderFailure(cutOff, undefined, now, reaches, false);
      assert.equal(first?.status, "scheduled");
      assert.equal(first?.attempt, 1);
      assert.isUndefined(first?.networkDeadline);

      // Once all five ordinary retries are spent and the host is still unreachable, wait for it.
      const afterLast = yield* retryAfterProviderFailure(
        cutOff,
        { attempt: 5, status: "started", scheduledAt: null },
        now,
        reaches,
        true,
      );
      assert.equal(afterLast?.status, "scheduled");
      assert.isDefined(afterLast?.networkDeadline);
    }).pipe(
      Effect.provideService(InternetReach, Effect.succeed(true)),
      Effect.provideService(ProviderReach, () => Effect.succeed(false)),
    ),
);

it.effect("matches bracketed and bare IPv6 proxy exceptions with an optional port", () =>
  Effect.gen(function* () {
    for (const [entry, direct] of [
      ["[2001:db8::1]", true],
      ["2001:db8::1", true],
      ["[2001:db8::1]:8443", true],
      ["[2001:db8::1]:443", false],
      ["2001:db8::2", false],
    ] as const) {
      const host = "https://[2001:db8::1]:8443";
      const proxy = "http://proxy.example:3128";
      const resolve = yield* makeProviderReachTarget.pipe(
        Effect.provideService(HostProcess.Environment, {
          ANTHROPIC_BASE_URL: host + "/api",
          HTTPS_PROXY: proxy,
          NO_PROXY: entry,
        }),
      );
      assert.equal(yield* resolve("claudeAgent", undefined), direct ? host : proxy, entry);
    }
  }),
);

it.effect("an account's proxy exception applies to the default provider host", () =>
  Effect.gen(function* () {
    const resolve = yield* makeProviderReachTarget;
    const id = ProviderInstanceId.make("claudeAgent_test");
    const host = providerHost(id);
    assert.equal(
      yield* resolve(id, {
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              { name: "HTTPS_PROXY", sensitive: false, value: "http://proxy.example:3128" },
              { name: "no_proxy", sensitive: false, value: host },
            ],
          },
        },
      }),
      `https://${host}`,
    );
  }).pipe(Effect.provideService(HostProcess.Environment, {})),
);

it.effect("an account's empty NO_PROXY clears the computer's NO_PROXY", () =>
  Effect.gen(function* () {
    const id = ProviderInstanceId.make("claudeAgent_test");
    const host = providerHost(id);
    const resolve = yield* makeProviderReachTarget.pipe(
      Effect.provideService(HostProcess.Environment, {
        HTTPS_PROXY: "http://proxy.example:3128",
        NO_PROXY: host,
      }),
    );
    assert.equal(
      yield* resolve(id, {
        providerInstances: {
          [id]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "NO_PROXY", sensitive: false, value: "" }],
          },
        },
      }),
      "http://proxy.example:3128",
    );
  }),
);
