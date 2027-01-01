import { assert, it } from "@effect/vitest";
import { RESTART_CONTINUE_PROMPT } from "./RestartBackgroundNote.ts";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 as caps } from "./Adapters/CodexAdapterV2.ts";
import { GrokProviderCapabilitiesV2 } from "@t3tools/provider-grok/testing";
import { THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX } from "./NotificationMailbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventStore from "./EventStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { accountMoveItemBoundary } from "./AccountMove.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { makeTestAdapter, type CapturedTurn } from "./testkit/ProviderSwitch.testkit.ts";

// Review tests for account moves. The fixture follows AccountMove.integration.test.ts:
// two accounts of one driver share a continuation key, the source account's turns stay
// running until the test completes or interrupts them.

const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claudeAgent");
const grok = ProviderDriverKind.make("grok");
const old = { instanceId: ProviderInstanceId.make("codex"), model: "fixture-model" };
const target = { ...old, instanceId: ProviderInstanceId.make("codex_work") };
const third = { ...old, instanceId: ProviderInstanceId.make("codex_third") };
const projectId = ProjectId.make("account-move-review-project");
const root = ThreadId.make("account-move-review-root");

const watch = Effect.fnUntraced(function* (
  predicate: (event: OrchestrationV2DomainEvent) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
});

const reviewFixture = Effect.fnUntraced(function* (
  name: string,
  options: {
    readonly separateThirdAccount?: boolean;
    readonly fixedSelection?: boolean;
    readonly secondSwitchBlocker?: "disabled" | "signed-out" | "limited";
    readonly targetOff?: boolean;
    readonly usageProbes?: Ref.Ref<number>;
    readonly databaseLayer?: NonNullable<
      Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
    >["databaseLayer"];
    /** Start like a restarted server: reconcile the previous process, then run the worker. */
    readonly restarted?: boolean;
    readonly continueAfterRestart?: boolean;
    readonly sourceUnavailable?: "usage limit" | "account refusal";
    readonly driver?: ProviderDriverKind;
    readonly wakeWorker?: boolean;
    readonly onSwitchPlan?: Effect.Effect<void>;
    readonly holdSecondTurn?: Deferred.Deferred<void>;
    /** Destination-account runs, by run ordinal, that stop at a usage limit. */
    readonly limitedTargetRunOrdinals?: ReadonlySet<number>;
    /** The source account takes a steer and never reports that its agent read it. */
    readonly sourceLeavesSteersUnread?: boolean;
  } = {},
) {
  const driver = options.driver ?? codex;
  const capabilities =
    driver === claude
      ? ClaudeProviderCapabilitiesV2
      : driver === grok
        ? GrokProviderCapabilitiesV2
        : caps;
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  let targetRemoved = false;
  // Turns the source account was asked to run (its runs are not in `captured`).
  const sourceStarts: Array<{
    readonly runId: string;
    readonly text: string;
    readonly prompted: boolean;
    readonly selection: ModelSelection;
  }> = [];
  const completeSourceTurn = new Map<ThreadId, Effect.Effect<void>>();
  const failSourceTurn = new Map<
    ThreadId,
    (failure: OrchestrationV2ProviderFailure) => Effect.Effect<void>
  >();
  const finishAssistantMessage = new Map<ThreadId, Effect.Effect<void>>();
  const acceptedSteers: string[] = [];
  const emitSourceStep = new Map<
    ThreadId,
    (state: "running" | "completed") => Effect.Effect<void>
  >();
  const setSourceRoster = new Map<ThreadId, (running: boolean) => Effect.Effect<void>>();
  const emitTool = new Map<
    ThreadId,
    (type: "dynamic_tool" | "file_change", status: "running" | "completed") => Effect.Effect<void>
  >();
  const offerWake = new Map<ThreadId, Effect.Effect<void>>();
  const interruptedTurns: ProviderTurnId[] = [];
  const adapter = (modelSelection: ModelSelection) =>
    makeTestAdapter({
      driver,
      instanceId: modelSelection.instanceId,
      capabilities,
      modelSelection,
      capturedTurns: captured,
      ...(options.holdSecondTurn && modelSelection.instanceId === target.instanceId
        ? { holdFirstTurn: options.holdSecondTurn, holdRunOrdinal: 2 }
        : {}),
      ...(options.limitedTargetRunOrdinals && modelSelection.instanceId === target.instanceId
        ? { limitedRunOrdinals: options.limitedTargetRunOrdinals }
        : {}),
      responseByRunOrdinal: {},
    });
  const base = adapter(old);
  const source: ProviderAdapter.ProviderAdapterV2["Service"] = {
    ...base,
    planSelectionTransition: options.fixedSelection
      ? () => Effect.succeed({ type: "reject", reason: "This session has a fixed model." })
      : base.planSelectionTransition,
    openSession: (input) =>
      Effect.gen(function* () {
        const session = yield* base.openSession(input);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const turns = new Map<ProviderTurnId, OrchestrationV2ProviderTurn>();
        return {
          ...session,
          events: Stream.fromPubSub(events),
          startTurn: (input) =>
            Effect.gen(function* () {
              sourceStarts.push({
                runId: input.runId,
                text: input.message.text,
                selection: input.modelSelection,
                prompted: input.restartContinuationOfRunId === undefined,
              });
              const now = yield* DateTime.now;
              const turn: OrchestrationV2ProviderTurn = {
                id: ProviderTurnId.make(`native-turn:${input.runId}`),
                providerThreadId: input.providerThread.id,
                nodeId: input.rootNodeId,
                runAttemptId: input.attemptId,
                nativeTurnRef: null,
                ordinal: input.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              };
              turns.set(turn.id, turn);
              emitTool.set(input.threadId, (type, status) =>
                Effect.gen(function* () {
                  const updatedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      ...(type === "dynamic_tool"
                        ? { type, toolName: "fixture_tool", input: {} }
                        : { type, fileName: "fixture.ts" }),
                      id: TurnItemId.make(`test-${type}:${turn.id}`),
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: turn.id,
                      runId: input.runId,
                      nodeId: NodeId.make(`fixture-${type}`),
                      parentItemId: null,
                      nativeItemRef: null,
                      ordinal: 901,
                      status,
                      title: null,
                      startedAt: turn.startedAt,
                      completedAt: status === "completed" ? updatedAt : null,
                      updatedAt,
                    },
                  });
                }),
              );
              emitSourceStep.set(input.threadId, (status) =>
                Effect.gen(function* () {
                  const updatedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      id: TurnItemId.make(`test-shell:${turn.id}`),
                      type: "command_execution",
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: turn.id,
                      runId: input.runId,
                      nodeId: NodeId.make("tool-node"),
                      parentItemId: null,
                      nativeItemRef: null,
                      ordinal: 900,
                      status,
                      title: "Run a foreground tool",
                      input: "fixture tool",
                      ...(status === "completed" ? { output: "fixture tool result" } : {}),
                      startedAt: turn.startedAt,
                      completedAt: status === "completed" ? updatedAt : null,
                      updatedAt,
                    },
                  });
                }),
              );
              finishAssistantMessage.set(
                input.threadId,
                Effect.gen(function* () {
                  const updatedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      id: TurnItemId.make(`test-assistant:${turn.id}`),
                      type: "assistant_message",
                      messageId: MessageId.make(`test-assistant:${turn.id}`),
                      text: "The steer reached this step.",
                      streaming: false,
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                      providerTurnId: turn.id,
                      runId: input.runId,
                      nodeId: NodeId.make("assistant-node"),
                      parentItemId: null,
                      nativeItemRef: null,
                      ordinal: 900,
                      status: "completed",
                      title: null,
                      startedAt: turn.startedAt,
                      completedAt: updatedAt,
                      updatedAt,
                    },
                  });
                }),
              );
              setSourceRoster.set(input.threadId, (running) =>
                Effect.gen(function* () {
                  yield* PubSub.publish(events, {
                    type: "provider_thread.updated",
                    driver,
                    sessionScoped: true,
                    providerThread: {
                      ...input.providerThread,
                      updatedAt: yield* DateTime.now,
                      pendingBackgroundTasks: running
                        ? [{ kind: "command", taskId: "suite", description: "Run the suite" }]
                        : [],
                    },
                  });
                }),
              );

              const finish = (failure: OrchestrationV2ProviderFailure | null) =>
                Effect.gen(function* () {
                  const now = yield* DateTime.now;
                  const status = failure === null ? "completed" : "failed";
                  const completed = { ...turn, status, completedAt: now } as const;
                  turns.set(turn.id, completed);
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: completed,
                  });
                  yield* PubSub.publish(events, {
                    type: "turn.terminal",
                    driver,
                    providerTurnId: turn.id,
                    providerThreadId: turn.providerThreadId,
                    runOrdinal: turn.ordinal,
                    ...(failure === null
                      ? { status: "completed", failure: null }
                      : { status: "failed", failure, failureItemOrdinal: 950 }),
                    threadDisposition: "reusable",
                  });
                });
              completeSourceTurn.set(input.threadId, finish(null));
              failSourceTurn.set(input.threadId, finish);
              yield* PubSub.publish(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: turn,
              });
            }),
          steerTurn: (input) =>
            Effect.gen(function* () {
              acceptedSteers.push(input.message.text);
              if (options.sourceLeavesSteersUnread)
                yield* PubSub.publish(events, {
                  type: "steer.updated",
                  driver,
                  threadId: input.threadId,
                  runId: input.runId,
                  messageId: input.message.messageId,
                  status: "pending",
                });
            }),
          interruptTurn: (input) =>
            Effect.gen(function* () {
              const turn = turns.get(input.providerTurnId);
              // A turn that already finished has nothing left to interrupt.
              if (!turn || turn.status !== "running") return;
              interruptedTurns.push(turn.id);
              const now = yield* DateTime.now;
              const interrupted = { ...turn, status: "interrupted" as const, completedAt: now };
              turns.set(turn.id, interrupted);
              yield* PubSub.publish(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: interrupted,
              });
              yield* PubSub.publish(events, {
                type: "turn.terminal",
                driver,
                providerTurnId: turn.id,
                providerThreadId: turn.providerThreadId,
                runOrdinal: turn.ordinal,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
        };
      }),
  };
  const destination = adapter(target);
  const nativeResumes: boolean[] = [];
  const replacement: typeof destination = {
    ...destination,
    openSession: (input) =>
      destination.openSession(input).pipe(
        Effect.map((session) => ({
          ...session,
          startTurn: (turn) => {
            nativeResumes.push(turn.restartContinuationOfRunId !== undefined);
            return session.startTurn(turn);
          },
        })),
      ),
  };
  const registry = Layer.effect(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Effect.gen(function* () {
      const requests = yield* Effect.serviceOption(
        ProviderContinuationRequests.ProviderContinuationRequests,
      );
      const sourceWithWake: typeof source = {
        ...source,
        openSession: (sessionInput) =>
          source.openSession(sessionInput).pipe(
            Effect.map((session) => ({
              ...session,
              startTurn: (input) => {
                if (requests._tag === "Some") {
                  offerWake.set(
                    input.threadId,
                    requests.value.offer({
                      threadId: input.threadId,
                      providerThreadId: input.providerThread.id,
                      driver,
                      detail: "The suite exited",
                    }),
                  );
                }
                return session.startTurn(input);
              },
            })),
          ),
      };
      return {
        get: (id) =>
          targetRemoved && id === target.instanceId
            ? Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId: id }),
              )
            : Effect.succeed(id === old.instanceId ? sourceWithWake : replacement),
        list: () => Effect.succeed([old.instanceId, target.instanceId]),
        getMetadata: (id) =>
          (options.onSwitchPlan ?? Effect.void).pipe(
            Effect.as({
              driver,
              continuationKey:
                options.separateThirdAccount && id === third.instanceId
                  ? "other-home"
                  : "fixture-home",
              enabled: true,
              capabilities,
            }),
          ),
      };
    }),
  );
  const provider: ServerProvider = {
    driver,
    instanceId: target.instanceId,
    displayName: "Work",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const providers: ServerProvider[] = [
    provider,
    {
      ...provider,
      instanceId: old.instanceId,
      displayName: old.instanceId,
      ...(options.sourceUnavailable === "usage limit"
        ? {
            usageLimits: {
              checkedAt: provider.checkedAt,
              windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 100 }],
            },
          }
        : {}),
      ...(options.sourceUnavailable === "account refusal"
        ? {
            recentFailure: {
              kind: "authentication_error",
              message: "The fixture account needs to sign in.",
              occurredAt: provider.checkedAt,
            },
          }
        : {}),
    },
    {
      ...provider,
      instanceId: third.instanceId,
      displayName: "Third",
      ...(options.secondSwitchBlocker === "signed-out"
        ? { auth: { status: "unauthenticated" } }
        : {}),
      ...(options.secondSwitchBlocker === "limited"
        ? {
            usageLimits: {
              checkedAt: provider.checkedAt,
              windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 100 }],
            },
          }
        : {}),
    },
  ];
  const settings = ServerSettings.layerTest({
    continueThreadsAfterServerUpdate: options.continueAfterRestart ?? false,
    providerInstances: {
      [target.instanceId]: { driver, enabled: options.targetOff !== true },
      [third.instanceId]: { driver, enabled: true },
    },
    projectSettingsOverrides: {
      [projectId]: {
        providerInstances: {
          [third.instanceId]: { enabled: options.secondSwitchBlocker !== "disabled" },
        },
      },
    },
  }).pipe(Layer.orDie);
  const probes = options.usageProbes;
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name: `account-move-review-${name}` },
    registry,
    {
      runEffectWorker: options.restarted === true,
      runContinuationWorker: options.wakeWorker === true,
      recoverOnStartup: options.restarted === true,
      ...(options.databaseLayer === undefined ? {} : { databaseLayer: options.databaseLayer }),
      serverSettingsLayer: settings,
      accountProviders: providers,
      ...(probes === undefined
        ? {}
        : {
            getProvidersForUsageLimits: () =>
              Ref.update(probes, (count) => count + 1).pipe(Effect.as(providers)),
          }),
    },
  );
  return {
    layer: Layer.merge(layer, settings),
    captured,
    checkingTarget: () => {
      providers[0] = {
        ...provider,
        installed: false,
        refreshing: true,
        status: "warning",
        auth: { status: "unknown" },
      };
    },
    /** What happens to the destination account after it was chosen. */
    loseTarget: (reason: "turned off" | "removed" | "signed out") =>
      Effect.gen(function* () {
        if (reason === "turned off")
          yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
            providerInstances: { [target.instanceId]: { driver, enabled: false } },
          });
        else if (reason === "removed") targetRemoved = true;
        else providers[0] = { ...provider, auth: { status: "unauthenticated" } };
      }),
    sourceStarts,
    completeSourceTurn,
    failSourceTurn,
    finishAssistantMessage,
    acceptedSteers,
    emitSourceStep,
    setSourceRoster,
    emitTool,
    offerWake,
    interruptedTurns,
    nativeResumes,
  };
});

/** Recovery on its own, for what a stopping server does after its providers are gone. */
const recoveryOf = (
  databaseLayer: NonNullable<NonNullable<Parameters<typeof reviewFixture>[1]>["databaseLayer"]>,
  continueThreadsAfterServerUpdate: boolean,
) => {
  const stores = Layer.mergeAll(
    ProjectionStore.layer,
    EffectOutbox.layer,
    EventStore.layer,
    CommandReceiptStore.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(databaseLayer));
  return ProviderRuntimeRecoveryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        stores,
        EventSink.layer.pipe(Layer.provide(stores), Layer.provide(databaseLayer)),
        IdAllocator.layer,
        ServerSettings.layerTest({
          continueThreadsAfterServerUpdate,
        }).pipe(Layer.orDie),
      ),
    ),
  );
};

const startSource = Effect.fnUntraced(function* (workspace: string, initial: ModelSelection = old) {
  const o = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* o.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create"),
    projectId,
    threadId: root,
    title: "Account move review",
    modelSelection: initial,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: workspace,
    createdBy: "user",
    creationSource: "web",
  });
  const running = yield* watch(
    (e) =>
      e.type === "provider-turn.updated" && e.threadId === root && e.payload.status === "running",
  );
  yield* o.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("original work"),
    threadId: root,
    text: "original work",
    messageId: MessageId.make("original work"),
    attachments: [],
    modelSelection: initial,
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(running);
  const run = (yield* o.getThreadProjection(root)).runs[0]!;
  return { o, worker, run };
});

const select = (modelSelection: ModelSelection, id: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (o) =>
    o.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(id),
      threadId: root,
      modelSelection,
    }),
  );

const applyImmediately = Effect.fnUntraced(function* () {
  yield* select(target, "switch-account");
  const o = yield* Orchestrator.OrchestratorV2;
  const pending = (yield* o.getThreadProjection(root)).thread.pendingAccountMove;
  assert.isDefined(pending);
  yield* o.dispatch({
    type: "thread.model-selection.set",
    commandId: CommandId.make("switch-now"),
    threadId: root,
    modelSelection: target,
    switchNow: pending!.requestId,
  });
});

const finishSourceTurn = Effect.fnUntraced(function* (
  completeSourceTurn: Map<ThreadId, Effect.Effect<void>>,
  runId: string,
) {
  const waiting = yield* watch(
    (e) => e.type === "run.updated" && e.payload.id === runId && e.payload.status === "waiting",
  );
  yield* completeSourceTurn.get(root)!;
  yield* Fiber.join(waiting);
});

const queueMessage = (text: string, modelSelection = old) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(text),
      threadId: root,
      text,
      messageId: MessageId.make(text),
      attachments: [],
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }),
  );

it.live.each(["effort", "account", "queued"] as const)(
  "an MCP %s edit leaves existing turns alone and records one notice",
  (change) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("agent-next-selection");
      // The important milestone is the next provider accepting the user's turn.
      // Keep both fake accounts open there without starting another terminal reaction.
      const holdSecondTurn = yield* Deferred.make<void>();
      const fixture = yield* reviewFixture("agent-next-selection", { holdSecondTurn });
      yield* Effect.gen(function* () {
        const initial = { ...old, options: [{ id: "reasoningEffort", value: "persistent" }] };
        const next = {
          ...(change === "effort" ? old : target),
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        };
        const { o, worker, run } = yield* startSource(workspace, initial);
        if (change === "queued") yield* queueMessage("Already submitted", initial);
        const before = yield* o.getThreadProjection(root);
        const previousShell = yield* o.getThreadShell(root);
        const edit = {
          type: "thread.model-selection.set",
          commandId: CommandId.make("agent-change"),
          threadId: root,
          creationSource: "mcp",
          expectedSelection: initial,
          modelSelection: next,
          notice: "Level changed to Extra High by its lead",
        } as const;
        const applied = yield* o.dispatch(edit);
        assert.deepEqual(
          applied.storedEvents.map(({ event }) => event.type),
          [
            change === "effort" ? "thread.model-selection-updated" : "thread.provider-switched",
            "turn-item.updated",
          ],
        );
        assert.equal((yield* o.dispatch(edit)).sequence, applied.sequence);
        const same = yield* o.dispatch({
          ...edit,
          commandId: CommandId.make("same-selection"),
          expectedSelection: next,
        });
        assert.isEmpty(same.storedEvents);
        yield* o
          .dispatch({
            ...edit,
            commandId: CommandId.make("stale-choice"),
            modelSelection: third,
          })
          .pipe(Effect.flip);
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(after.runs, before.runs);
        assert.deepEqual(after.messages, before.messages);
        assert.deepEqual(after.thread.lastVisitedAt, before.thread.lastVisitedAt);
        assert.deepEqual(after.thread.updatedAt, before.thread.updatedAt);
        assert.deepEqual(after.thread.modelSelection, next);
        const shell = yield* o.getThreadShell(root);
        assert.deepEqual(shell?.updatedAt, previousShell?.updatedAt);
        assert.deepEqual(shell?.lastVisitedAt, previousShell?.lastVisitedAt);
        assert.deepEqual(shell?.latestVisibleMessage, previousShell?.latestVisibleMessage);
        assert.equal(shell?.activeRunProviderInstanceId, initial.instanceId);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.isEmpty(fixture.interruptedTurns);
        assert.isEmpty(fixture.acceptedSteers);
        assert.equal(fixture.sourceStarts.length, 1);
        assert.isEmpty(yield* Ref.get(fixture.captured));
        if (change === "queued") {
          assert.equal(after.runs.at(-1)?.status, "queued");
          assert.lengthOf(
            after.turnItems.filter((item) => item.type === "system_notice"),
            1,
          );
          return;
        }
        yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        yield* worker.drain();
        assert.equal((yield* o.getThreadProjection(root)).runs.length, 1);
        yield* o.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("user-next"),
          messageId: MessageId.make("user-next"),
          threadId: root,
          text: "The next user turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const later = yield* o.getThreadProjection(root);
        assert.deepEqual(
          later.runs.map((r) => r.modelSelection),
          [initial, next],
        );
        assert.deepEqual(
          [
            ...fixture.sourceStarts.map((turn) => turn.selection),
            ...(yield* Ref.get(fixture.captured)).map((turn) => turn.modelSelection),
          ],
          [initial, next],
        );
        const notices = later.turnItems.filter((item) => item.type === "system_notice");
        assert.lengthOf(notices, 1);
        assert.include(notices[0]!, { message: edit.notice, runId: null });
        const send = later.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "user-next",
        );
        assert.isDefined(send);
        assert.isBelow(notices[0]!.ordinal, send!.ordinal);
        assert.notProperty(send!, "modelSwitch");
        if (change === "account") {
          assert.isUndefined(later.thread.pendingAccountMove);
          assert.isTrue(yield* Deferred.isDone(holdSecondTurn));
          return;
        }
        const ownerChoice = { ...next, options: initial.options };
        yield* select(ownerChoice, "owner-restores");
        yield* worker.drain();
        yield* o.dispatch(edit);
        yield* o.dispatch({
          ...edit,
          commandId: CommandId.make("same-selection"),
          expectedSelection: next,
        });
        const restored = (yield* o.getThreadProjection(root)).thread;
        assert.deepEqual(restored.modelSelection, ownerChoice);
        assert.isUndefined(restored.agentSelectionAfterRunId);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

const level = (value: string): ModelSelection => ({
  ...old,
  options: [{ id: "reasoningEffort", value }],
});

const agentEdit = (expectedSelection: ModelSelection, modelSelection: ModelSelection, id: string) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make(id),
      threadId: root,
      creationSource: "mcp",
      expectedSelection,
      modelSelection,
      notice: `Level changed by its lead (${id})`,
    }),
  );

/** The queue starts a run outside the effect worker; drain the worker after it to reach the provider. */
const queuedRunStarts = (text: string) =>
  watch(
    (e) =>
      e.type === "run.updated" &&
      e.payload.userMessageId === text &&
      e.payload.status === "starting",
  );

const runFor = <Run extends { readonly userMessageId: string }>(
  runs: ReadonlyArray<Run>,
  text: string,
) => runs.find((run) => run.userMessageId === text)!;

const sendNextTurn = Orchestrator.OrchestratorV2.use((o) =>
  o.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("next turn"),
    messageId: MessageId.make("next turn"),
    threadId: root,
    text: "next turn",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  }),
);

it.live.each(["running", "held"] as const)(
  "already-queued work follows an MCP next-turn pick without undoing it · %s queue",
  (queue) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("agent-edit-queued-work");
      const fixture = yield* reviewFixture("agent-edit-queued-work");
      yield* Effect.gen(function* () {
        const persistent = level("persistent");
        const xhigh = level("xhigh");
        const ownLevel = level("high");
        const { o, worker, run } = yield* startSource(workspace, persistent);
        yield* queueMessage("follows the chat", persistent);
        yield* queueMessage("chose its own level", ownLevel);
        if (queue === "held") {
          // Stop holds the queue. This fixture has no delegated tasks to stop.
          yield* o.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop"),
            threadId: root,
            stopDelegatedTasks: false,
          });
          yield* worker.drain();
        }
        const before = yield* o.getThreadProjection(root);
        const beforeShell = yield* o.getThreadShell(root);
        const queued = before.runs.filter((r) => r.status === "queued");
        assert.lengthOf(queued, 2);
        assert.isTrue(queued.every((r) => (r.queueHeld === true) === (queue === "held")));

        const first = yield* agentEdit(persistent, level("low"), "agent-low");
        assert.deepEqual(
          first.storedEvents.map(({ event }) => event.type),
          ["thread.model-selection-updated", "turn-item.updated", "run.updated"],
        );
        // A retry replays its receipt; a later edit wins; a same or stale edit changes nothing.
        assert.equal(
          (yield* agentEdit(persistent, level("low"), "agent-low")).sequence,
          first.sequence,
        );
        yield* agentEdit(level("low"), xhigh, "agent-xhigh");
        assert.isEmpty((yield* agentEdit(xhigh, xhigh, "agent-same")).storedEvents);
        yield* agentEdit(level("low"), persistent, "agent-stale").pipe(Effect.flip);
        yield* worker.drain();

        const edited = yield* o.getThreadProjection(root);
        assert.deepEqual(edited.thread.modelSelection, xhigh);
        assert.deepEqual(runFor(edited.runs, "follows the chat"), {
          ...runFor(before.runs, "follows the chat"),
          modelSelection: xhigh,
        });
        assert.deepEqual(
          runFor(edited.runs, "chose its own level"),
          runFor(before.runs, "chose its own level"),
        );
        assert.deepEqual(
          edited.runs.map((r) => [r.id, r.status, r.queuePosition, r.queueHeld]),
          before.runs.map((r) => [r.id, r.status, r.queuePosition, r.queueHeld]),
        );
        assert.deepEqual(edited.messages, before.messages);
        assert.deepEqual(edited.thread.updatedAt, before.thread.updatedAt);
        assert.deepEqual((yield* o.getThreadShell(root))?.updatedAt, beforeShell?.updatedAt);
        assert.lengthOf(fixture.sourceStarts, 1);
        assert.lengthOf(fixture.interruptedTurns, queue === "held" ? 1 : 0);
        assert.isEmpty(fixture.acceptedSteers);
        assert.isEmpty(yield* Ref.get(fixture.captured));

        // The queue starts in its order: the following message on the pick, the other on its own.
        const followsStarted = yield* queuedRunStarts("follows the chat");
        if (queue === "held")
          yield* o.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume"),
            threadId: root,
          });
        else yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        yield* worker.drain();
        yield* Fiber.join(followsStarted).pipe(Effect.timeout("10 seconds"));
        yield* worker.drain();
        assert.lengthOf(fixture.sourceStarts, 2);
        assert.deepEqual((yield* o.getThreadProjection(root)).thread.modelSelection, xhigh);

        const ownStarted = yield* queuedRunStarts("chose its own level");
        yield* finishSourceTurn(
          fixture.completeSourceTurn,
          runFor((yield* o.getThreadProjection(root)).runs, "follows the chat").id,
        );
        yield* worker.drain();
        yield* Fiber.join(ownStarted).pipe(Effect.timeout("10 seconds"));
        yield* worker.drain();
        assert.lengthOf(fixture.sourceStarts, 3);
        assert.deepEqual((yield* o.getThreadProjection(root)).thread.modelSelection, xhigh);

        yield* finishSourceTurn(
          fixture.completeSourceTurn,
          runFor((yield* o.getThreadProjection(root)).runs, "chose its own level").id,
        );
        yield* worker.drain();
        yield* sendNextTurn;
        yield* worker.drain();

        assert.deepEqual(
          fixture.sourceStarts.map((turn) => [turn.text, turn.selection]),
          [
            ["original work", persistent],
            ["follows the chat", xhigh],
            ["chose its own level", ownLevel],
            ["next turn", xhigh],
          ],
        );
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(after.thread.modelSelection, xhigh);
        assert.lengthOf(
          after.turnItems.filter((item) => item.type === "system_notice"),
          2,
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("an owner's pick after an MCP edit carries the queue and the turns after it", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("agent-edit-owner-after");
    const fixture = yield* reviewFixture("agent-edit-owner-after");
    yield* Effect.gen(function* () {
      const persistent = level("persistent");
      const ownerPick = level("medium");
      const { o, worker, run } = yield* startSource(workspace, persistent);
      yield* queueMessage("follows the chat", persistent);
      yield* agentEdit(persistent, level("xhigh"), "agent-xhigh");
      yield* select(ownerPick, "owner-pick");
      const picked = yield* o.getThreadProjection(root);
      assert.deepEqual(picked.thread.modelSelection, ownerPick);
      assert.isUndefined(picked.thread.agentSelectionAfterRunId);
      assert.isUndefined(picked.thread.agentSelectionAt);
      assert.deepEqual(runFor(picked.runs, "follows the chat").modelSelection, ownerPick);

      const queuedStarted = yield* queuedRunStarts("follows the chat");
      yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
      yield* worker.drain();
      yield* Fiber.join(queuedStarted).pipe(Effect.timeout("10 seconds"));
      yield* worker.drain();
      yield* finishSourceTurn(
        fixture.completeSourceTurn,
        runFor((yield* o.getThreadProjection(root)).runs, "follows the chat").id,
      );
      yield* worker.drain();
      yield* sendNextTurn;
      yield* worker.drain();
      assert.deepEqual(
        fixture.sourceStarts.map((turn) => [turn.text, turn.selection]),
        [
          ["original work", persistent],
          ["follows the chat", ownerPick],
          ["next turn", ownerPick],
        ],
      );
      assert.deepEqual((yield* o.getThreadProjection(root)).thread.modelSelection, ownerPick);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live("an MCP account change leaves already-queued work on its account and keeps the pick", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("agent-edit-account-queue");
    const fixture = yield* reviewFixture("agent-edit-account-queue");
    yield* Effect.gen(function* () {
      const persistent = level("persistent");
      const next = { ...target, options: [{ id: "reasoningEffort", value: "xhigh" }] };
      const { o, worker, run } = yield* startSource(workspace, persistent);
      yield* queueMessage("already submitted", persistent);
      const before = yield* o.getThreadProjection(root);
      const applied = yield* agentEdit(persistent, next, "agent-account");
      assert.deepEqual(
        applied.storedEvents.map(({ event }) => event.type),
        ["thread.provider-switched", "turn-item.updated"],
      );
      assert.deepEqual((yield* o.getThreadProjection(root)).runs, before.runs);

      const queuedStarted = yield* queuedRunStarts("already submitted");
      yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
      yield* worker.drain();
      yield* Fiber.join(queuedStarted).pipe(Effect.timeout("10 seconds"));
      yield* worker.drain();
      assert.lengthOf(fixture.sourceStarts, 2);
      const during = (yield* o.getThreadProjection(root)).thread;
      assert.deepEqual(during.modelSelection, next);
      assert.equal(during.providerInstanceId, target.instanceId);

      yield* finishSourceTurn(
        fixture.completeSourceTurn,
        runFor((yield* o.getThreadProjection(root)).runs, "already submitted").id,
      );
      yield* worker.drain();
      yield* sendNextTurn;
      yield* worker.drain();
      assert.deepEqual(
        fixture.sourceStarts.map((turn) => [turn.text, turn.selection]),
        [
          ["original work", persistent],
          ["already submitted", persistent],
        ],
      );
      assert.deepEqual(
        (yield* Ref.get(fixture.captured)).map((turn) => [turn.text, turn.modelSelection]),
        [["next turn", next]],
      );
      assert.deepEqual((yield* o.getThreadProjection(root)).thread.modelSelection, next);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

const resumeQueue = (id: string) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({ type: "queue.resume", commandId: CommandId.make(id), threadId: root }),
  );

/** The destination adapter ends its turn on its own event stream, outside the effect worker. */
const sendNextTurnToEnd = Effect.gen(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const ended = yield* watch(
    (e) =>
      e.type === "run.updated" &&
      e.payload.userMessageId === "next turn" &&
      (e.payload.status === "waiting" ||
        e.payload.status === "completed" ||
        e.payload.status === "failed"),
  );
  yield* sendNextTurn;
  yield* worker.drain();
  yield* Fiber.join(ended).pipe(Effect.timeout("10 seconds"));
  yield* worker.drain();
});

/** Ends the source account's turn at a usage limit that resets in an hour. */
const failSourceAtLimit = Effect.fnUntraced(function* (
  failSourceTurn: Map<ThreadId, (failure: OrchestrationV2ProviderFailure) => Effect.Effect<void>>,
  runId: string,
) {
  const failed = yield* watch(
    (e) => e.type === "run.updated" && e.payload.id === runId && e.payload.status === "failed",
  );
  const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
  yield* failSourceTurn.get(root)!({
    class: "usage_limit",
    message: "Usage limit",
    code: null,
    retryable: false,
    resetAt,
  });
  yield* Fiber.join(failed).pipe(Effect.timeout("10 seconds"));
  yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
});

const stopAndHold = Orchestrator.OrchestratorV2.use((o) =>
  o.dispatch({
    type: "thread.stop",
    commandId: CommandId.make("stop"),
    threadId: root,
    // This fixture has no delegated tasks to stop.
    stopDelegatedTasks: false,
  }),
);

it.live.each(["resume", "fresh turn, then resume"] as const)(
  "a limit on the old account keeps its already-queued work after an MCP account change · %s",
  (path) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("agent-account-old-limit");
      const fixture = yield* reviewFixture("agent-account-old-limit");
      yield* Effect.gen(function* () {
        const persistent = level("persistent");
        const next = { ...target, options: [{ id: "reasoningEffort", value: "xhigh" }] };
        const { o, worker, run } = yield* startSource(workspace, persistent);
        yield* queueMessage("queued on the old account", persistent);
        yield* agentEdit(persistent, next, "agent-account");
        yield* failSourceAtLimit(fixture.failSourceTurn, run.id);
        const limited = yield* o.getThreadProjection(root);
        assert.equal(runFor(limited.runs, "queued on the old account").status, "queued");
        assert.lengthOf(fixture.sourceStarts, 1);

        if (path === "fresh turn, then resume") {
          // The first turn on the new account starts past the old account's limit and
          // resumes the old account's conversation, as the shared continuation group allows.
          const native = limited.providerThreads.find(
            (thread) => thread.providerInstanceId === old.instanceId,
          )?.nativeThreadRef?.nativeId;
          assert.isDefined(native);
          yield* sendNextTurnToEnd;
          const fresh = yield* o.getThreadProjection(root);
          assert.deepEqual(
            [
              runFor(fresh.runs, "next turn").status,
              runFor(fresh.runs, "next turn").providerInstanceId,
            ],
            ["completed", target.instanceId],
          );
          assert.deepEqual(
            (yield* Ref.get(fixture.captured)).map((turn) => [
              turn.text,
              turn.modelSelection,
              turn.nativeThreadId,
            ]),
            [["next turn", next, native]],
          );
        }

        // A turn elsewhere does not clear the old account's limit for its own queued work.
        yield* resumeQueue("resume").pipe(Effect.flip);
        yield* worker.drain();
        assert.lengthOf(fixture.sourceStarts, 1);
        assert.equal(
          runFor((yield* o.getThreadProjection(root)).runs, "queued on the old account").status,
          "queued",
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live(
  "an unread steer moves to the new account and leaves the old account's queue at its limit",
  () =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("agent-account-steer-limit");
      const fixture = yield* reviewFixture("agent-account-steer-limit");
      yield* Effect.gen(function* () {
        const persistent = level("persistent");
        const next = { ...target, options: [{ id: "reasoningEffort", value: "xhigh" }] };
        const { o, worker, run } = yield* startSource(workspace, persistent);
        yield* queueMessage("queued on the old account", persistent);
        yield* agentEdit(persistent, next, "agent-account");
        yield* o.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("steer"),
          threadId: root,
          messageId: MessageId.make("steer"),
          text: "a steer the turn never read",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "steer",
          createdBy: "user",
          creationSource: "web",
        });
        // The turn ends at the limit before the steer reaches it, so the steer stays unread
        // and goes back to the queue on the chat's new account.
        const steerStarts = yield* watch(
          (e) =>
            (e.type === "run.created" || e.type === "run.updated") &&
            e.payload.userMessageId === "steer" &&
            e.payload.status === "starting",
        );
        const steerEnds = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === "steer" &&
            (e.payload.status === "waiting" ||
              e.payload.status === "completed" ||
              e.payload.status === "failed"),
        );
        yield* failSourceAtLimit(fixture.failSourceTurn, run.id);
        yield* Fiber.join(steerStarts).pipe(Effect.timeout("10 seconds"));
        yield* worker.drain();
        yield* Fiber.join(steerEnds).pipe(Effect.timeout("10 seconds"));
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(
          [runFor(after.runs, "steer").status, runFor(after.runs, "steer").providerInstanceId],
          ["completed", target.instanceId],
        );
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((turn) => [turn.text, turn.modelSelection]),
          [["a steer the turn never read", next]],
        );
        // The steer's turn on the new account leaves the old account's work behind its own limit.
        assert.lengthOf(fixture.sourceStarts, 1);
        assert.equal(runFor(after.runs, "queued on the old account").status, "queued");
        yield* resumeQueue("resume").pipe(Effect.flip);
        yield* worker.drain();
        assert.lengthOf(fixture.sourceStarts, 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live.each(["old account's work next", "new account's work next"] as const)(
  "a limit on the new account holds only its own queued work · %s",
  (order) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("agent-account-new-limit");
      // Runs 1-3 are the original turn and the two queued messages; the fresh turn is run 4.
      const fixture = yield* reviewFixture("agent-account-new-limit", {
        limitedTargetRunOrdinals: new Set([4]),
      });
      yield* Effect.gen(function* () {
        const persistent = level("persistent");
        const next = { ...target, options: [{ id: "reasoningEffort", value: "xhigh" }] };
        const { o, worker } = yield* startSource(workspace, persistent);
        yield* queueMessage("queued on the old account", persistent);
        yield* agentEdit(persistent, next, "agent-account");
        yield* queueMessage("queued on the new account", next);
        yield* stopAndHold;
        yield* worker.drain();
        const held = yield* o.getThreadProjection(root);
        const oldWork = runFor(held.runs, "queued on the old account");
        const newWork = runFor(held.runs, "queued on the new account");
        if (order === "new account's work next")
          yield* o.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make("new-account-first"),
            threadId: root,
            runId: newWork.id,
            beforeRunId: oldWork.id,
          });
        const oldWorkStarts = yield* queuedRunStarts("queued on the old account");
        // A fresh send releases the held queue, starts first and stops at the new account's limit.
        yield* sendNextTurnToEnd;
        const fresh = runFor((yield* o.getThreadProjection(root)).runs, "next turn");
        assert.deepEqual(
          [fresh.status, fresh.ordinal, fresh.providerInstanceId],
          ["failed", 4, target.instanceId],
        );
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
          ["next turn"],
        );

        if (order === "new account's work next") {
          // The new account's own work waits for its limit, and so does what is queued behind it.
          assert.equal((yield* o.getThreadShell(root))?.lastErrorClass, "usage_limit");
          yield* resumeQueue("resume").pipe(Effect.flip);
          yield* worker.drain();
          assert.lengthOf(fixture.sourceStarts, 1);
          assert.lengthOf(yield* Ref.get(fixture.captured), 1);
          return;
        }
        // The old account's work is not behind the new account's limit.
        yield* Fiber.join(oldWorkStarts).pipe(Effect.timeout("10 seconds"));
        yield* worker.drain();
        assert.deepEqual(
          fixture.sourceStarts.map((turn) => [turn.text, turn.selection]),
          [
            ["original work", persistent],
            ["queued on the old account", persistent],
          ],
        );
        // Its success does not clear the new account's limit for the new account's work.
        yield* finishSourceTurn(fixture.completeSourceTurn, oldWork.id);
        yield* worker.drain();
        yield* resumeQueue("resume").pipe(Effect.flip);
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.equal(runFor(after.runs, "queued on the old account").status, "completed");
        assert.equal(runFor(after.runs, "queued on the new account").status, "queued");
        assert.lengthOf(yield* Ref.get(fixture.captured), 1);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live.each(["already queued", "sent after completion"])(
  "a completed source releases its queue while the move is still pending · %s",
  (timing) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-review-queue-completion");
      const fixture = yield* reviewFixture("queue-completion");
      yield* Effect.gen(function* () {
        const { o, run } = yield* startSource(workspace);
        if (timing === "already queued") yield* queueMessage("next queued turn");
        yield* select(target, "switch-account");
        yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        const waiting = (yield* o.getThreadProjection(root)).runs.find((r) => r.id === run.id)!;
        const admitted = yield* watch(
          (e) =>
            (e.type === "run.updated" || e.type === "run.created") &&
            e.payload.userMessageId === "next queued turn" &&
            e.payload.status === "starting",
        );
        // Reproduce the checkpoint winning the race without draining the pending move.
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            {
              id: EventId.make("source-checkpoint-complete"),
              threadId: root,
              runId: run.id,
              occurredAt: now,
              type: "run.updated",
              payload: { ...waiting, status: "completed", completedAt: now },
            },
          ],
        });
        if (timing === "sent after completion") yield* queueMessage("next queued turn", target);
        yield* Fiber.join(admitted).pipe(Effect.timeout("10 seconds"));
        const done = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === "next queued turn" &&
            e.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Fiber.join(done).pipe(Effect.timeout("15 seconds"));
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(
          after.runs.map((r) => r.status),
          ["completed", "completed"],
        );
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
          ["next queued turn"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live(
  "a turn that finishes before the move's interrupt reaches it stays completed and is not continued",
  () =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-review-finish-race");
      const { layer, captured, completeSourceTurn } = yield* reviewFixture("finish-race");
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        // The move commits while the turn runs; its interrupt is still in the outbox.
        yield* applyImmediately();
        // The provider finishes the turn before it receives the interrupt.
        yield* finishSourceTurn(completeSourceTurn, run.id);
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(
          {
            runs: after.runs.map((r) => ({
              continues: r.restartContinuationOfRunId ?? null,
              status: r.status,
            })),
            sentToNewAccount: (yield* Ref.get(captured)).map((turn) => turn.text),
          },
          { runs: [{ continues: null, status: "completed" }], sentToNewAccount: [] },
          "work that already finished must keep its outcome and get no continuation turn",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.live("a selection change while a finished turn is still finalizing does not interrupt it", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-review-finalizing");
    const { layer, captured, completeSourceTurn } = yield* reviewFixture("finalizing");
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      // The turn is over; only its checkpoint capture is still pending ("waiting").
      yield* finishSourceTurn(completeSourceTurn, run.id);
      const decision = yield* select(target, "switch-after-finish");
      yield* worker.drain();
      const after = yield* o.getThreadProjection(root);
      assert.deepEqual(
        {
          interrupted: decision.storedEvents.some(
            (e) =>
              e.event.type === "turn-item.updated" &&
              e.event.payload.type === "run_interrupt_request",
          ),
          runs: after.runs.map((r) => r.status),
          sentToNewAccount: (yield* Ref.get(captured)).map((turn) => turn.text),
        },
        { interrupted: false, runs: ["completed"], sentToNewAccount: [] },
        "a turn that already finished must not be interrupted or continued by an account change",
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live.each([
  { name: "back to the first account", final: old },
  { name: "another model on the new account", final: { ...target, model: "next-model" } },
])(
  "a selection change made while a move is in flight decides where the turn continues · $name",
  ({ name, final }) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace(`account-move-review-${name}`);
      const { layer, captured, sourceStarts } = yield* reviewFixture(name);
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        yield* applyImmediately();
        // The user changes their mind before the move's interrupt has run.
        yield* select(final, "change-mind");
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(after.thread.modelSelection, final);
        const later = after.runs.filter((r) => r.id !== run.id);
        assert.lengthOf(later, 1);
        if (final.instanceId === old.instanceId) {
          const resumed = sourceStarts.find((start) => start.runId === later[0]?.id);
          assert.equal(resumed?.prompted, true);
          assert.include(resumed!.text, RESTART_CONTINUE_PROMPT);
          assert.equal(
            after.messages.find((m) => m.runId === later[0]?.id)?.notification?.summary,
            `Continued on ${old.instanceId}`,
          );
        }
        assert.deepEqual(
          {
            runs: later.map((r) => r.modelSelection),
            sent: [
              ...(yield* Ref.get(captured)).map((turn) => turn.modelSelection),
              ...sourceStarts.filter((turn) => turn.runId !== run.id).map((turn) => turn.selection),
            ],
          },
          { runs: later.map(() => final), sent: later.map(() => final) },
          "work started after the move must use the selection the thread ended up with",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.live.each([
  { reason: "turned off", end: "turn" },
  { reason: "removed", end: "turn" },
  { reason: "signed out", end: "turn" },
  { reason: "removed", end: "step" },
  { reason: "signed out", end: "step" },
] as const)(
  "a move whose account is $reason before the $end ends is called off",
  ({ reason, end }) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-lost");
      const fixture = yield* reviewFixture("account-lost");
      yield* Effect.gen(function* () {
        const { o } = yield* startSource(workspace);
        yield* select(target, "switch-account");
        yield* queueMessage("next message", target);
        assert.isDefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
        yield* fixture.loseTarget(reason);
        const calledOff = yield* watch(
          (e) => e.type === "turn-item.updated" && e.payload.type === "system_notice",
        );
        const delivered = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === "next message" &&
            e.payload.status === "starting",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        if (end === "step") {
          yield* fixture.emitSourceStep.get(root)!("running");
          yield* fixture.emitSourceStep.get(root)!("completed");
          yield* Fiber.join(calledOff);
          // The turn that goes well on its own account goes on.
          assert.equal((yield* o.getThreadProjection(root)).runs[0]?.status, "running");
        }
        yield* fixture.completeSourceTurn.get(root)!;
        yield* Fiber.join(calledOff);
        yield* Fiber.join(delivered);
        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, old.instanceId);
        assert.isEmpty(fixture.interruptedTurns);
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.providerInstanceId]),
          [
            ["original work", old.instanceId],
            ["next message", old.instanceId],
          ],
        );
        assert.deepEqual(
          after.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
          [
            `Did not switch to Work. Work ${reason === "signed out" ? "is signed out" : "was turned off or removed"}.`,
          ],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("a pending provider probe cannot cancel the chosen account behind a turn", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-checking");
    const fixture = yield* reviewFixture("account-checking");
    yield* Effect.gen(function* () {
      const { o } = yield* startSource(workspace);
      yield* select(target, "switch-account");
      yield* queueMessage("next message", target);
      fixture.checkingTarget();
      const started = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === "next message" &&
          event.payload.status === "starting",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* fixture.completeSourceTurn.get(root)!;
      yield* Fiber.join(started);
      const after = yield* o.getThreadProjection(root);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(
        after.runs
          .filter((run) => run.userMessageId === "next message")
          .map((run) => run.providerInstanceId),
        [target.instanceId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live.each(["disabled", "signed-out", "limited"] as const)(
  "a pending move rejects a %s replacement destination",
  (blocker) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("pending-blocked-" + blocker);
      const fixture = yield* reviewFixture("pending-blocked-" + blocker, {
        secondSwitchBlocker: blocker,
      });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        yield* applyImmediately();
        const result = yield* Effect.result(select(third, "switch-again"));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure")
          assert.include(
            result.failure.message,
            {
              disabled: "is turned off",
              "signed-out": "signed out",
              limited: "Usage limit",
            }[blocker],
          );
        assert.deepEqual((yield* o.getThreadProjection(root)).thread.modelSelection, target);
        yield* worker.drain();
        const continued = (yield* o.getThreadProjection(root)).runs.find(
          (r) => r.restartContinuationOfRunId === run.id,
        );
        assert.deepEqual(continued?.modelSelection, target);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("the continuation and its queued message both use the latest account and model", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-review-retarget-queue");
    const fixture = yield* reviewFixture("retarget-queue");
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      yield* queueMessage("follow the move");
      yield* applyImmediately();
      // Land the second selection in the interval after acknowledgement and before admission.
      assert.isTrue(yield* worker.runOnce);
      yield* select(old, "back-to-source");
      const model = { ...target, model: "latest-model" };
      yield* select(model, "select-model");
      const final = { ...model, options: [{ id: "fastMode", value: true }] };
      yield* select(final, "select-final");
      const done = yield* watch(
        (e) =>
          e.type === "run.updated" &&
          e.payload.userMessageId === "follow the move" &&
          e.payload.status === "completed",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.join(done).pipe(Effect.timeout("15 seconds"));
      const after = yield* o.getThreadProjection(root);
      const continued = after.runs.find((r) => r.restartContinuationOfRunId === run.id)!;
      const queued = after.runs.find((r) => r.userMessageId === "follow the move")!;
      assert.deepEqual(after.thread.modelSelection, final);
      assert.deepEqual(continued.modelSelection, final);
      assert.deepEqual(queued.modelSelection, final);
      assert.equal(queued.providerThreadId, continued.providerThreadId);
      assert.deepEqual(
        (yield* Ref.get(fixture.captured)).map((turn) => turn.modelSelection),
        [final, final],
      );
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live("choosing another model on the way back does not change the running model", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("return-to-running-model");
    const fixture = yield* reviewFixture("return-to-running-model", {
      separateThirdAccount: true,
      fixedSelection: true,
    });
    yield* Effect.gen(function* () {
      const { o, run } = yield* startSource(workspace);
      yield* queueMessage("keep queued");
      yield* select({ ...third, model: "different-model" }, "other-model");
      yield* select(old, "back-to-running-model");
      const after = yield* o.getThreadProjection(root);
      assert.deepEqual(after.thread.modelSelection, old);
      assert.isUndefined(after.thread.pendingAccountMove);
      assert.equal(after.runs[0]?.id, run.id);
      assert.equal(after.runs[0]?.status, "running");
      assert.deepEqual(after.runs[1]?.modelSelection, old);
      assert.equal(after.runs[1]?.providerThreadId, run.providerThreadId);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live(
  "returning to a compatible account before sending moves the running turn and its queue",
  () =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("change-before-send");
      const fixture = yield* reviewFixture("change-before-send", { separateThirdAccount: true });
      yield* Effect.gen(function* () {
        const { o, run } = yield* startSource(workspace);
        yield* queueMessage("follow the selection");
        yield* select(third, "different-home");
        const away = yield* o.getThreadProjection(root);
        assert.deepEqual(away.thread.modelSelection, third);
        assert.equal(away.runs[0]?.providerInstanceId, old.instanceId);
        assert.deepEqual(away.runs[1]?.modelSelection, third);
        yield* select(target, "back-to-original-home");
        const pending = (yield* o.getThreadProjection(root)).thread.pendingAccountMove;
        assert.equal(pending?.sourceRunId, run.id);
        assert.deepEqual(pending?.modelSelection, target);
        const delivered = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === "follow the selection" &&
            e.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* fixture.emitSourceStep.get(root)!("completed");
        yield* Fiber.join(delivered);
        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.deepEqual(after.thread.modelSelection, target);
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((t) => [t.text, t.modelSelection]),
          [
            ["Continue.", target],
            ["follow the selection", target],
          ],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("switching the account of an idle chat does not wait on a usage-limit refresh", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-review-idle-probe");
    const usageProbes = yield* Ref.make(0);
    const { layer, completeSourceTurn } = yield* reviewFixture("idle-probe", { usageProbes });
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      yield* finishSourceTurn(completeSourceTurn, run.id);
      yield* worker.drain();
      assert.deepEqual(
        (yield* o.getThreadProjection(root)).runs.map((r) => r.status),
        ["completed"],
      );
      // getProvidersForUsageLimits can block for up to three seconds on a stale reading,
      // inside this thread's command. Nothing is moved here, so nothing needs it.
      yield* select(target, "idle-switch");
      assert.equal(yield* Ref.get(usageProbes), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.live.each([true, false])(
  "a restart after the move's continuation is admitted still prompts the new account · automatic recovery %s",
  (continueAfterRestart) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "t3-account-move-review-restart-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const databaseLayer = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
      );
      const workspace = yield* checkpointWorkspace("account-move-review-restart");
      // The first process: the move interrupts the turn and admits its continuation,
      // then the server stops before the continuation reaches the new account.
      const first = yield* reviewFixture("restart-first", { databaseLayer });
      const continuation = yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        yield* applyImmediately();
        assert.isTrue(yield* worker.runOnce, "the move's interrupt");
        assert.isTrue(yield* worker.runOnce, "the move's continuation");
        const admitted = (yield* o.getThreadProjection(root)).runs.find(
          (r) => r.restartContinuationOfRunId === run.id,
        );
        assert.equal(admitted?.status, "starting");
        assert.isEmpty(yield* Ref.get(first.captured));
        return admitted!;
      }).pipe(Effect.provide(first.layer), Effect.scoped);
      // A fresh runtime opens the same database and reconciles before starting its worker.
      const second = yield* reviewFixture("restart-second", {
        databaseLayer,
        restarted: true,
        continueAfterRestart,
      });
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const started = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.restartContinuationOfRunId === continuation.id &&
            e.payload.status === "completed",
        );
        const already = (yield* o.getThreadProjection(root)).runs.some(
          (r) => r.restartContinuationOfRunId === continuation.id && r.status === "completed",
        );
        if (!already) yield* Fiber.join(started).pipe(Effect.timeout("20 seconds"));
        const after = yield* o.getThreadProjection(root);
        assert.deepEqual(
          after.runs.map((r) => [r.providerInstanceId, r.status]),
          [
            [old.instanceId, "interrupted"],
            [target.instanceId, "cancelled"],
            [target.instanceId, "completed"],
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(second.captured)).map((turn) => turn.text),
          [RESTART_CONTINUE_PROMPT],
        );
        assert.deepEqual(
          second.nativeResumes,
          [false],
          "the destination must receive a prompt after an explicit interrupt",
        );
      }).pipe(Effect.provide(second.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live.each([
  { choice: "one switch", driver: codex },
  { choice: "one switch", driver: claude },
  { choice: "one switch", driver: grok },
  { choice: "replace", driver: codex },
  { choice: "cancel", driver: codex },
] as const)(
  "keeps the foreground tool and queued message through a deferred choice · $driver · $choice",
  ({ choice, driver }) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-safe-step");
      const fixture = yield* reviewFixture("safe-step", { driver });
      yield* Effect.gen(function* () {
        const { o, run } = yield* startSource(workspace);
        const toolLive = yield* watch(
          (e) =>
            e.type === "turn-item.updated" &&
            e.payload.type === "command_execution" &&
            e.payload.status === "running",
        );
        yield* fixture.emitSourceStep.get(root)!("running");
        yield* Fiber.join(toolLive);
        const source = yield* o.getThreadProjection(root);
        const nativeId = source.providerThreads.find((p) => p.id === run.providerThreadId)
          ?.nativeThreadRef?.nativeId;
        yield* select(target, "switch-at-step");
        const pending = yield* o.getThreadProjection(root);
        assert.equal(pending.thread.providerInstanceId, old.instanceId);
        assert.deepEqual(pending.thread.pendingAccountMove?.modelSelection, target);
        assert.isFalse(pending.thread.pendingAccountMove?.waitingForCommand);
        assert.isEmpty(fixture.interruptedTurns);
        if (choice === "cancel") {
          const cancelled = pending.thread.pendingAccountMove!;
          yield* select(old, "cancel-switch");
          yield* o.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("stale-switch-button"),
            threadId: root,
            modelSelection: target,
            switchNow: cancelled.requestId,
          });
          assert.isUndefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
          const toolDone = yield* watch(
            (e) =>
              e.type === "turn-item.updated" &&
              e.payload.type === "command_execution" &&
              e.payload.status === "completed",
          );
          yield* fixture.emitSourceStep.get(root)!("completed");
          yield* Fiber.join(toolDone);
          const after = yield* o.getThreadProjection(root);
          assert.deepEqual(
            after.runs.map((r) => r.status),
            ["running"],
          );
          assert.isEmpty(after.messages.filter((m) => m.notification?.source.kind === "system"));
          return;
        }
        const final = choice === "replace" ? third : target;
        if (choice === "replace") yield* select(third, "replace-switch");
        yield* queueMessage("send while pending", final);
        assert.equal(
          (yield* o.getThreadProjection(root)).runs[1]?.providerInstanceId,
          old.instanceId,
        );
        const delivered = yield* watch(
          (e) =>
            e.type === "run.updated" &&
            e.payload.userMessageId === "send while pending" &&
            e.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* fixture.emitSourceStep.get(root)!("completed");
        yield* Fiber.join(delivered);
        const after = yield* o.getThreadProjection(root);
        assert.lengthOf(fixture.interruptedTurns, 1);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, final.instanceId);
        assert.isEmpty(
          after.turnItems.filter(
            (item) => item.type === "run_interrupt_result" || item.type === "error",
          ),
        );
        const tool = after.turnItems.find(
          (item) => item.type === "command_execution" && item.runId === run.id,
        );
        assert.deepInclude(tool, { status: "completed", output: "fixture tool result" });
        assert.deepEqual(
          after.messages.flatMap((m) => (m.notification ? [m.notification.summary] : [])),
          [`Continued on ${choice === "replace" ? "Third" : "Work"}`],
        );
        const starts = yield* Ref.get(fixture.captured);
        assert.deepEqual(
          starts.map((start) => start.text),
          ["Continue.", "send while pending"],
        );
        assert.isDefined(nativeId);
        assert.equal(
          starts[0]?.nativeThreadId,
          nativeId,
          "resume the native conversation containing the tool result",
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live(
  "a natural turn finish applies the selection to the queued turn without a continuation",
  () =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-turn-finish");
      const fixture = yield* reviewFixture("turn-finish");
      yield* Effect.gen(function* () {
        const { o } = yield* startSource(workspace);
        yield* select(target, "switch-before-turn-finishes");
        yield* queueMessage("next turn", target);
        const delivered = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === "next turn" &&
            event.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* fixture.completeSourceTurn.get(root)!;
        yield* Fiber.join(delivered);
        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, target.instanceId);
        assert.isEmpty(fixture.interruptedTurns);
        assert.deepEqual(
          after.runs.map((run) => run.status),
          ["completed", "completed"],
        );
        assert.isEmpty(after.messages.filter((message) => message.notification !== undefined));
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
          ["next turn"],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.effect.each([
  "command ends",
  "command ends during another tool",
  "deadline",
  "deadline after turn ends",
  "switch now",
] as const)("waits at a safe point while a native background shell is running · %s", (reason) =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-background");
    const fixture = yield* reviewFixture("background");
    yield* Effect.gen(function* () {
      const { o, run } = yield* startSource(workspace);
      const rostered = yield* watch(
        (e) =>
          e.type === "provider-thread.updated" &&
          e.payload.pendingBackgroundTasks?.some((task) => task.taskId === "suite") === true,
      );
      yield* fixture.setSourceRoster.get(root)!(true);
      yield* Fiber.join(rostered);
      yield* select(target, "switch-with-shell");
      // The cap is measured from the request, even if the first safe point is much later.
      yield* TestClock.adjust("10 minutes");
      const waiting = yield* watch(
        (e) =>
          e.type === "thread.metadata-updated" &&
          e.payload.pendingAccountMove?.waitingForCommand === true,
      );
      yield* fixture.emitSourceStep.get(root)!("completed");
      yield* Fiber.join(waiting);
      assert.isEmpty(fixture.interruptedTurns);
      if (reason === "deadline after turn ends") {
        const settled = yield* watch(
          (e) =>
            e.type === "run.updated" && e.payload.id === run.id && e.payload.status === "waiting",
        );
        yield* fixture.completeSourceTurn.get(root)!;
        yield* Fiber.join(settled);
        const settledSource = yield* o.getThreadProjection(root);
        assert.deepInclude(settledSource.thread.pendingAccountMove, { waitingForCommand: true });
        assert.isTrue(
          settledSource.providerThreads.some((thread) =>
            thread.pendingBackgroundTasks?.some((task) => task.taskId === "suite"),
          ),
        );
      }
      if (reason === "command ends during another tool") {
        const started = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "file_change" &&
            event.payload.status === "running",
        );
        yield* fixture.emitTool.get(root)!("file_change", "running");
        yield* Fiber.join(started);
      }
      const continued = yield* watch(
        (e) =>
          e.type === "run.updated" &&
          e.payload.restartContinuationOfRunId === run.id &&
          e.payload.status === "completed",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      if (reason === "command ends") {
        yield* fixture.setSourceRoster.get(root)!(false);
      } else if (reason === "command ends during another tool") {
        const waitingForTool = yield* watch(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.payload.pendingAccountMove?.waitingForCommand === false,
        );
        yield* fixture.setSourceRoster.get(root)!(false);
        yield* Fiber.join(waitingForTool);
        assert.isEmpty(fixture.interruptedTurns);
        yield* fixture.emitTool.get(root)!("file_change", "completed");
      } else if (reason === "switch now") {
        yield* applyImmediately();
      } else {
        yield* TestClock.adjust("4 minutes");
        assert.isEmpty(fixture.interruptedTurns);
        assert.isDefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
        yield* TestClock.adjust("1 minute");
      }
      yield* Fiber.join(continued);
      const after = yield* o.getThreadProjection(root);
      if (reason !== "switch now")
        assert.isEmpty(after.turnItems.filter((item) => item.type === "run_interrupt_result"));
      const [replacement] = yield* Ref.get(fixture.captured);
      if (reason === "command ends" || reason === "command ends during another tool")
        assert.equal(replacement?.text, "Continue.");
      else assert.include(replacement!.text, "Run the suite");
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live.each(["usage limit", "account refusal"] as const)(
  "an unavailable source account switches immediately without a step event · %s",
  (sourceUnavailable) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-source-limited");
      const fixture = yield* reviewFixture("source-limited", { sourceUnavailable });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        const decision = yield* select(target, "switch-at-limit");
        assert.isTrue(
          decision.storedEvents.some(
            ({ event }) =>
              event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
          ),
        );
        assert.isUndefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
        yield* worker.drain();
        assert.lengthOf(fixture.interruptedTurns, 1);
        assert.equal(
          (yield* o.getThreadProjection(root)).runs.find(
            (r) => r.restartContinuationOfRunId === run.id,
          )?.providerInstanceId,
          target.instanceId,
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("startup applies a deferred account choice even with automatic recovery disabled", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix: "t3-account-move-deferred-restart-" }),
      (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
    );
    const databaseLayer = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`).pipe(
      Layer.provide(NodeServices.layer),
    );
    const workspace = yield* checkpointWorkspace("account-move-deferred-restart");
    const first = yield* reviewFixture("deferred-restart-first", { databaseLayer });
    const source = yield* Effect.gen(function* () {
      const { o, run } = yield* startSource(workspace);
      yield* select(target, "switch-before-restart");
      yield* queueMessage("survives restart", target);
      assert.isDefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
      assert.isEmpty(first.interruptedTurns);
      return run.id;
    }).pipe(Effect.provide(first.layer), Effect.scoped);
    const second = yield* reviewFixture("deferred-restart-second", {
      databaseLayer,
      restarted: true,
    });
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const delivered = yield* watch(
        (e) =>
          e.type === "run.updated" &&
          e.payload.userMessageId === "survives restart" &&
          e.payload.status === "completed",
      );
      const restored = yield* o.getThreadProjection(root);
      if (
        !restored.runs.some(
          (run) => run.userMessageId === "survives restart" && run.status === "completed",
        )
      )
        yield* Fiber.join(delivered);
      const after = yield* o.getThreadProjection(root);
      assert.isUndefined(after.thread.pendingAccountMove);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.lengthOf(
        after.runs.filter((run) => run.restartContinuationOfRunId === source),
        1,
      );
      assert.isEmpty(after.turnItems.filter((item) => item.type === "system_notice"));
      assert.equal(
        after.runs.find((run) => run.userMessageId === "survives restart")?.providerInstanceId,
        target.instanceId,
      );
      assert.deepEqual(
        (yield* Ref.get(second.captured)).map((turn) => turn.text),
        ["Continue.", "survives restart"],
      );
      assert.deepEqual(
        after.messages.flatMap((m) => (m.notification ? [m.notification.summary] : [])),
        ["Continued on Work"],
      );
    }).pipe(Effect.provide(second.layer));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live.each([
  { stop: "crash", account: "there" },
  { stop: "clean stop", account: "there" },
  { stop: "crash", account: "gone" },
  { stop: "clean stop", account: "gone" },
] as const)(
  "a pending move with a queued message goes on after a $stop · chosen account $account",
  ({ stop, account }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-account-move-lost-restart-" });
      const databaseLayer = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
      );
      const recoveryLayer = recoveryOf(databaseLayer, true);
      const workspace = yield* checkpointWorkspace("account-move-lost-restart");
      const first = yield* reviewFixture("lost-restart-first", { databaseLayer });
      yield* Effect.gen(function* () {
        yield* startSource(workspace);
        yield* select(target, "switch-before-restart");
        yield* queueMessage("survives restart", target);
        if (stop === "crash") return;
        yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
          (recovery) => recovery.prepareForShutdown,
        ).pipe(Effect.provide(recoveryLayer));
        yield* ProviderSessionManagerV2.use((sessions) => sessions.shutdown);
      }).pipe(Effect.provide(first.layer), Effect.scoped);
      if (stop === "clean stop")
        yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use((recovery) =>
          recovery.reconcile("shutdown"),
        ).pipe(Effect.provide(recoveryLayer), Effect.scoped);
      const second = yield* reviewFixture("lost-restart-second", {
        databaseLayer,
        restarted: true,
        continueAfterRestart: true,
        targetOff: account === "gone",
      });
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const going = account === "gone" ? old : target;
        /** Waits for what the start may have brought about already. */
        const reached = Effect.fnUntraced(function* (
          happens: (event: OrchestrationV2DomainEvent) => boolean,
          happened: (now: OrchestrationV2ThreadProjection) => boolean,
        ) {
          const later = yield* watch(happens);
          if (!happened(yield* o.getThreadProjection(root))) yield* Fiber.join(later);
        });
        const delivered = (status: OrchestrationV2Run["status"]) =>
          reached(
            (e) =>
              e.type === "run.updated" &&
              e.payload.userMessageId === "survives restart" &&
              e.payload.status === status,
            ({ runs }) =>
              runs.some((run) => run.userMessageId === "survives restart" && run.status === status),
          );
        if (account === "gone") {
          yield* reached(
            (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
            ({ providerTurns }) => providerTurns.some((turn) => turn.status === "running"),
          );
          yield* second.completeSourceTurn.get(root)!;
          yield* delivered("running");
        } else yield* delivered("completed");
        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, going.instanceId);
        assert.sameDeepMembers(
          after.runs.map((run) => [run.userMessageId, run.providerInstanceId]),
          [
            ["original work", old.instanceId],
            [`message:restart-continuation:${after.runs[0]!.id}`, going.instanceId],
            ["survives restart", going.instanceId],
          ],
        );
        assert.deepEqual(
          after.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
          account === "gone" ? ["Did not switch to Work. Work was turned off or removed."] : [],
        );
      }).pipe(Effect.provide(second.layer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("a steer reaches the source, and assistant prose alone does not apply the move", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-steer");
    const fixture = yield* reviewFixture("steer");
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      yield* select(target, "after-assistant-message");
      yield* o.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("live-steer"),
        threadId: root,
        messageId: MessageId.make("live-steer"),
        text: "Use the existing test fixture",
        attachments: [],
        modelSelection: target,
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      assert.deepEqual(fixture.acceptedSteers, ["Use the existing test fixture"]);
      assert.isEmpty(fixture.interruptedTurns);
      const assistantMessage = yield* watch(
        (event) => event.type === "turn-item.updated" && event.payload.type === "assistant_message",
      );
      yield* fixture.finishAssistantMessage.get(root)!;
      yield* Fiber.join(assistantMessage);
      const projection = yield* o.getThreadProjection(root);
      assert.isDefined(projection.thread.pendingAccountMove);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "assistant_message",
      )!;
      assert.isUndefined(accountMoveItemBoundary(item, item.updatedAt));
      yield* queueMessage("next message after assistant prose", target);
      const delivered = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === "next message after assistant prose" &&
          event.payload.status === "completed",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* fixture.completeSourceTurn.get(root)!;
      yield* Fiber.join(delivered);
      const after = yield* o.getThreadProjection(root);
      assert.equal(after.runs.find((candidate) => candidate.id === run.id)?.status, "completed");
      assert.isUndefined(after.thread.pendingAccountMove);
      assert.isEmpty(fixture.interruptedTurns);
      assert.lengthOf(
        after.messages.filter((message) => message.id === "live-steer"),
        1,
      );
      assert.lengthOf(fixture.acceptedSteers, 1);
      assert.deepEqual(
        (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
        ["next message after assistant prose"],
      );
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live.each([true, false])(
  "continues the pending move through a graceful restart · automatic recovery %s",
  (continueAfterRestart) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-account-move-graceful-" });
      const databaseLayer = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
      );
      const recoveryLayer = recoveryOf(databaseLayer, continueAfterRestart);
      const workspace = yield* checkpointWorkspace("account-move-graceful");
      const first = yield* reviewFixture("graceful-first", { databaseLayer, continueAfterRestart });
      const source = yield* Effect.gen(function* () {
        const { o, run } = yield* startSource(workspace);
        yield* select(target, "switch-before-graceful-restart");
        assert.isDefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);
        yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
          (recovery) => recovery.prepareForShutdown,
        ).pipe(Effect.provide(recoveryLayer));
        yield* ProviderSessionManagerV2.use((sessions) => sessions.shutdown);
        return run.id;
      }).pipe(Effect.provide(first.layer), Effect.scoped);
      // The fake provider session's scope has closed before the shutdown reconciliation.
      yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use((recovery) =>
        recovery.reconcile("shutdown"),
      ).pipe(Effect.provide(recoveryLayer), Effect.scoped);
      const second = yield* reviewFixture("graceful-second", {
        databaseLayer,
        restarted: true,
        continueAfterRestart,
      });
      yield* Effect.gen(function* () {
        const o = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.equal(after.thread.providerInstanceId, target.instanceId);
        assert.isUndefined(after.thread.pendingAccountMove);
        const continuations = after.runs.filter((run) => run.restartContinuationOfRunId === source);
        assert.lengthOf(continuations, 1);
        assert.equal(continuations[0]?.providerInstanceId, target.instanceId);
        assert.deepEqual(
          (yield* Ref.get(second.captured)).map((turn) => turn.text),
          ["Continue."],
        );
      }).pipe(Effect.provide(second.layer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("a tool finishing cannot move the account while a second tool is running", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-parallel-tools");
    const planObserved = yield* Deferred.make<void>();
    const observePlan = yield* Ref.make(false);
    const fixture = yield* reviewFixture("parallel-tools", {
      onSwitchPlan: Ref.get(observePlan).pipe(
        Effect.flatMap((armed) =>
          armed ? Deferred.succeed(planObserved, undefined) : Effect.void,
        ),
        Effect.asVoid,
      ),
    });
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      const toolBRunning = yield* watch(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "file_change" &&
          event.payload.status === "running",
      );
      const emitTool = fixture.emitTool.get(root)!;
      yield* emitTool("dynamic_tool", "running");
      yield* emitTool("file_change", "running");
      yield* Fiber.join(toolBRunning);
      yield* select(target, "switch-with-parallel-tools");
      yield* Ref.set(observePlan, true);

      const firstFinished = yield* watch(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "dynamic_tool" &&
          event.payload.status === "completed",
      );
      yield* emitTool("dynamic_tool", "completed");
      yield* Fiber.join(firstFinished);
      yield* Deferred.await(planObserved);
      // The boundary's switch plan holds the same dispatch lock as this command.
      yield* o.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("after-tool-boundary"),
        threadId: root,
        title: "After the first tool",
      });
      yield* worker.drain();
      const before = yield* o.getThreadProjection(root);
      assert.equal(before.thread.providerInstanceId, old.instanceId);
      assert.isDefined(before.thread.pendingAccountMove);
      assert.isEmpty(fixture.interruptedTurns);

      const continued = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.restartContinuationOfRunId === run.id &&
          event.payload.status === "completed",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* emitTool("file_change", "completed");
      yield* Fiber.join(continued);
      const after = yield* o.getThreadProjection(root);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepInclude(
        after.turnItems.find((item) => item.type === "file_change"),
        {
          status: "completed",
        },
      );
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.effect.each([claude, codex])(
  "selecting another account after the turn ends waits for its shell from the request time · %s",
  (driver) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-settled-shell");
      const fixture = yield* reviewFixture("settled-shell", { driver });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        const rostered = yield* watch(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.pendingBackgroundTasks?.some((task) => task.taskId === "suite") === true,
        );
        yield* fixture.setSourceRoster.get(root)!(true);
        yield* Fiber.join(rostered);
        yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        yield* worker.drain();
        assert.equal((yield* o.getThreadProjection(root)).runs[0]?.status, "completed");

        yield* select(target, "switch-after-turn-with-shell");
        const pending = (yield* o.getThreadProjection(root)).thread.pendingAccountMove;
        assert.deepInclude(pending, { waitingForCommand: true });
        yield* TestClock.adjust("14 minutes");
        assert.equal(
          (yield* o.getThreadProjection(root)).thread.providerInstanceId,
          old.instanceId,
        );
        const continued = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.restartContinuationOfRunId === run.id &&
            event.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(continued);
        const [replacement] = yield* Ref.get(fixture.captured);
        assert.include(replacement?.text, "Run the suite");
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.effect.each(["wake during checkpoint", "wake after checkpoint", "quiet"] as const)(
  "processes a command exit after the source turn ended · %s",
  (mode) =>
    Effect.gen(function* () {
      const wakes = mode !== "quiet";
      const workspace = yield* checkpointWorkspace("account-move-command-exit");
      const fixture = yield* reviewFixture("command-exit", {
        driver: wakes ? claude : codex,
        wakeWorker: wakes,
      });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        const rostered = yield* watch(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.pendingBackgroundTasks?.some((task) => task.taskId === "suite") === true,
        );
        yield* fixture.setSourceRoster.get(root)!(true);
        yield* Fiber.join(rostered);
        yield* select(target, "switch-before-command-exit");
        const pending = yield* watch(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.payload.pendingAccountMove?.waitingForCommand === true,
        );
        yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        yield* Fiber.join(pending);
        if (mode !== "wake during checkpoint") yield* worker.drain();

        const next = yield* watch(
          (event) =>
            event.type === "thread.provider-switched" ||
            (event.type === "provider-turn.updated" && event.payload.status === "running"),
        );
        const waitingForWake =
          mode === "wake after checkpoint"
            ? yield* watch(
                (event) =>
                  event.type === "thread.provider-switched" ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.pendingAccountMove?.waitingForAgentWake === true),
              )
            : undefined;
        yield* fixture.setSourceRoster.get(root)!(false);
        if (waitingForWake) {
          yield* Fiber.join(waitingForWake);
          yield* TestClock.adjust("14 minutes");
          assert.equal(
            (yield* o.getThreadProjection(root)).thread.providerInstanceId,
            old.instanceId,
          );
          assert.isFalse(
            (yield* o.getThreadProjection(root)).thread.pendingAccountMove?.waitingForCommand,
          );
        }
        if (wakes) {
          yield* fixture.offerWake.get(root)!;
          yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        }
        yield* Fiber.join(next);

        if (wakes) {
          const afterExit = yield* o.getThreadProjection(root);
          assert.equal(afterExit.thread.providerInstanceId, old.instanceId);
          assert.isDefined(afterExit.thread.pendingAccountMove);
          const wake = afterExit.runs.at(-1)!;
          assert.notEqual(wake.id, run.id);
          assert.equal(wake.providerInstanceId, old.instanceId);
          if (mode === "wake during checkpoint") {
            const switched = yield* watch((event) => event.type === "thread.provider-switched");
            yield* fixture.completeSourceTurn.get(root)!;
            yield* Fiber.join(switched);
            assert.isEmpty(yield* Ref.get(fixture.captured));
          } else {
            const continued = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.restartContinuationOfRunId === wake.id &&
                event.payload.status === "completed",
            );
            yield* fixture.emitSourceStep.get(root)!("completed");
            yield* Fiber.join(continued);
            assert.deepEqual(
              (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
              ["Continue."],
            );
          }
        } else {
          yield* worker.drain();
          assert.deepEqual(
            (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
            ["Continue."],
          );
        }
        const after = yield* o.getThreadProjection(root);
        assert.equal(after.thread.providerInstanceId, target.instanceId);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.isEmpty(after.turnItems.filter((item) => item.type === "run_interrupt_result"));
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.effect.each([
  "deadline",
  "switch now",
  "session error",
  "session stopped",
  "session detached",
  "session error before roster clears",
] as const)(
  "releases a queued message when a settled shell never wakes the source · %s",
  (fallback) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-missing-wake");
      const fixture = yield* reviewFixture("missing-wake", { driver: claude, wakeWorker: true });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        const rostered = yield* watch(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.pendingBackgroundTasks?.some((task) => task.taskId === "suite") === true,
        );
        yield* fixture.setSourceRoster.get(root)!(true);
        yield* Fiber.join(rostered);
        yield* finishSourceTurn(fixture.completeSourceTurn, run.id);
        yield* worker.drain();
        yield* select(target, "switch-before-missing-wake");
        yield* TestClock.adjust("10 minutes");
        const rosterStillPresent = fallback === "session error before roster clears";
        if (!rosterStillPresent) {
          const waitingForWake = yield* watch(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.payload.pendingAccountMove?.waitingForAgentWake === true,
          );
          yield* fixture.setSourceRoster.get(root)!(false);
          yield* Fiber.join(waitingForWake);
        }
        yield* queueMessage("owner message while waiting", target);
        yield* TestClock.adjust("4 minutes");
        const before = yield* o.getThreadProjection(root);
        assert.equal(before.thread.providerInstanceId, old.instanceId);
        if (rosterStillPresent) assert.isTrue(before.thread.pendingAccountMove?.waitingForCommand);
        else assert.isTrue(before.thread.pendingAccountMove?.waitingForAgentWake);
        assert.equal(before.runs.at(-1)?.status, "queued");

        const delivered = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === "owner message while waiting" &&
            event.payload.status === "completed",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        const providerSessionId = before.providerThreads.find(
          (thread) => thread.id === run.providerThreadId,
        )?.providerSessionId;
        if (fallback === "deadline") {
          yield* TestClock.adjust("1 minute");
        } else if (fallback === "switch now") {
          yield* o.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("switch-now-without-wake"),
            threadId: root,
            modelSelection: target,
            switchNow: before.thread.pendingAccountMove!.requestId,
          });
        } else if (fallback === "session detached") {
          yield* o.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("detach-without-wake"),
            threadId: root,
            providerSessionId: providerSessionId!,
          });
        } else {
          const sessions = yield* ProviderSessionManagerV2;
          yield* sessions.release({
            providerSessionId: providerSessionId!,
            reason: fallback === "session stopped" ? "manual_shutdown" : "runtime_error",
          });
        }
        yield* Fiber.join(delivered);

        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, target.instanceId);
        assert.equal(
          after.runs.find((candidate) => candidate.userMessageId === "owner message while waiting")
            ?.providerInstanceId,
          target.instanceId,
        );
        const prompts = (yield* Ref.get(fixture.captured)).map((turn) => turn.text);
        if (rosterStillPresent) {
          assert.lengthOf(prompts, 2);
          assert.include(prompts[0], "Run the suite");
          assert.equal(prompts[1], "owner message while waiting");
        } else {
          assert.deepEqual(
            prompts,
            fallback === "switch now"
              ? ["owner message while waiting"]
              : ["Continue.", "owner message while waiting"],
          );
        }
        assert.isEmpty(after.turnItems.filter((item) => item.type === "run_interrupt_result"));
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("news the old account never read reaches the new one once", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("account-move-unread-news");
    const fixture = yield* reviewFixture("unread-news", { sourceLeavesSteersUnread: true });
    yield* Effect.gen(function* () {
      const { o, worker } = yield* startSource(workspace);
      const id = MessageId.make(`${THREAD_SEND_COMPLETION_MESSAGE_ID_PREFIX}peer`);
      const unread = yield* watch(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "notification" &&
          event.payload.status === "pending",
      );
      yield* o.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("peer-answer"),
        threadId: root,
        messageId: id,
        text: "peer answered",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "peer answered",
        },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* worker.drain();
      yield* Fiber.join(unread);
      assert.deepEqual(fixture.acceptedSteers, ["peer answered"]);
      const delivered = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === id &&
          event.payload.status === "completed",
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* applyImmediately();
      yield* Fiber.join(delivered);
      yield* worker.drain();
      const turns = yield* Ref.get(fixture.captured);
      assert.lengthOf(
        turns.filter((turn) => turn.text.includes("peer answered")),
        1,
      );
      assert.isTrue(turns.every((turn) => turn.modelSelection.instanceId === target.instanceId));
      assert.lengthOf(fixture.sourceStarts, 1);
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.live.each(["steer", "queue"] as const)(
  "a newer explicit selection clears the pending move and releases the queue · %s",
  (delivery) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-newer-selection");
      const fixture = yield* reviewFixture("newer-selection");
      yield* Effect.gen(function* () {
        const { o, run } = yield* startSource(workspace);
        yield* select(target, "switch-before-newer-selection");
        assert.isDefined((yield* o.getThreadProjection(root)).thread.pendingAccountMove);

        const selection = delivery === "steer" ? third : { ...old, model: "new-model" };
        if (delivery === "steer") {
          yield* o.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("steer-third"),
            threadId: root,
            messageId: MessageId.make("steer-third"),
            text: "Use the third account",
            attachments: [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "steer",
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* queueMessage("queued after the new choice", selection);
        const chosen = yield* o.getThreadProjection(root);
        assert.isUndefined(chosen.thread.pendingAccountMove);
        assert.deepEqual(chosen.thread.modelSelection, selection);

        const delivered = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === "queued after the new choice" &&
            event.payload.status === "running",
        );
        yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
        if (chosen.runs[0]?.activeAttemptId === run.activeAttemptId) {
          yield* fixture.completeSourceTurn.get(root)!;
        }
        yield* Fiber.join(delivered);
        const after = yield* o.getThreadProjection(root);
        assert.equal(after.runs.at(-1)?.userMessageId, "queued after the new choice");
        assert.deepEqual(after.runs.at(-1)?.modelSelection, selection);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.scoped),
);

it.live("a failed worktree setup keeps the queued turn held after the account move", () =>
  Effect.gen(function* () {
    const fixture = yield* reviewFixture("missing-worktree");
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      yield* o.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        projectId,
        threadId: root,
        title: "Worktree failure",
        modelSelection: old,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* o.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("prepare"),
        threadId: root,
        messageId: MessageId.make("prepare"),
        text: "Prepare a worktree",
        attachments: [],
        modelSelection: old,
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
      });
      const {
        runs: [run],
      } = yield* o.getThreadProjection(root);
      assert.equal(run?.status, "preparing");
      yield* select(target, "switch-during-worktree-setup");
      yield* queueMessage("queued behind worktree", target);
      const queueDecision = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === "queued behind worktree" &&
          (event.payload.queueHeld === true || event.payload.status !== "queued"),
      );
      yield* o.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("worktree-failed"),
        threadId: root,
        runId: run!.id,
        failure: {
          class: "validation_error",
          message: "Worktree setup failed",
          code: null,
          retryable: false,
        },
      });
      yield* Fiber.join(queueDecision);
      const after = yield* o.getThreadProjection(root);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepInclude(after.runs[1], { status: "queued", queueHeld: true });
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);

it.effect.each(["usage_limit", "transient"] as const)(
  "a source failure continues on the chosen account · %s",
  (kind) =>
    Effect.gen(function* () {
      const workspace = yield* checkpointWorkspace("account-move-source-failure");
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-account-move-failure-" });
      const databaseLayer = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
      );
      const fixture = yield* reviewFixture("source-failure", { databaseLayer });
      yield* Effect.gen(function* () {
        const { o, worker, run } = yield* startSource(workspace);
        yield* select(target, "switch-before-source-failure");
        const switched = yield* watch((event) => event.type === "thread.provider-switched");
        const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* fixture.failSourceTurn.get(root)!(
          kind === "usage_limit"
            ? { class: kind, message: "Usage limit", code: null, retryable: false, resetAt }
            : {
                class: "provider_error",
                message: "Temporary upstream error",
                code: "500",
                retryable: true,
              },
        );
        yield* Fiber.join(switched);
        const now = yield* DateTime.now;
        const recoveryCandidates = yield* ProjectionStore.ProjectionStoreV2.use((projections) =>
          Effect.gen(function* () {
            return kind === "usage_limit"
              ? yield* projections.getLimitRecoveryCandidates({
                  now,
                  autoResume: true,
                  snooze: true,
                })
              : yield* projections.getProviderRetryCandidates(DateTime.add(now, { minutes: 1 }));
          }),
        ).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provide(databaseLayer))));
        assert.isEmpty(recoveryCandidates);
        if (kind === "usage_limit") {
          assert.isNull((yield* o.getThreadShell(root))?.lastErrorClass);
        }
        const continuationEffect = yield* EffectOutbox.EffectOutboxV2.use((outbox) =>
          outbox.get(`effect:restart-continuation:${run.id}`),
        ).pipe(Effect.provide(EffectOutbox.layer.pipe(Layer.provide(databaseLayer))));
        assert.isTrue(Option.isSome(continuationEffect));
        yield* worker.drain();
        const after = yield* o.getThreadProjection(root);
        assert.isUndefined(after.thread.pendingAccountMove);
        assert.equal(after.thread.providerInstanceId, target.instanceId);
        assert.equal(
          after.runs.find((r) => r.restartContinuationOfRunId === run.id)?.providerInstanceId,
          target.instanceId,
        );
        if (kind === "transient") {
          assert.equal(
            after.runs.find((r) => r.id === run.id)?.automaticProviderRetry?.status,
            "cancelled",
          );
          assert.lengthOf(fixture.sourceStarts, 1);
        }
        assert.deepEqual(
          (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
          ["Continue."],
        );
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("changing accounts carries a waiting retry and the news queued behind it", () =>
  Effect.gen(function* () {
    const workspace = yield* checkpointWorkspace("waiting-retry");
    const fixture = yield* reviewFixture("waiting-retry");
    yield* Effect.gen(function* () {
      const { o, worker, run } = yield* startSource(workspace);
      const failure = yield* watch(
        (e) => e.type === "run.updated" && e.payload.id === run.id && e.payload.status === "failed",
      );
      yield* fixture.failSourceTurn.get(root)!({
        class: "provider_error",
        message: "Temporary upstream error",
        code: "500",
        retryable: true,
      });
      yield* Fiber.join(failure);
      yield* worker.drain();
      const read = o.getThreadProjection(root);
      assert.equal((yield* read).runs[0]?.automaticProviderRetry?.status, "scheduled");
      const news = "The build finished";
      yield* o.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("build-news"),
        threadId: root,
        messageId: MessageId.make("build-news"),
        text: news,
        notification: { source: { kind: "monitor" }, outcome: "updated", summary: news },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      assert.equal((yield* read).runs[1]?.queueHoldReason?.kind, "failure");
      const queued = yield* watch(
        (e) =>
          e.type === "run.updated" &&
          e.payload.userMessageId === "build-news" &&
          e.payload.status === "completed",
      );
      yield* select(target, "switch-after-failure");
      yield* worker.drain();
      yield* select(target, "switch-after-failure");
      assert.lengthOf(
        (yield* read).runs.filter((r) => r.restartContinuationOfRunId === run.id),
        1,
      );
      yield* EffectWorker.runDaemon.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Fiber.join(queued);
      assert.deepEqual(
        (yield* Ref.get(fixture.captured)).map((turn) => turn.text),
        ["Continue.", news],
      );
      assert.lengthOf(fixture.sourceStarts, 1);
      assert.equal((yield* read).runs[0]?.automaticProviderRetry?.status, "cancelled");
    }).pipe(Effect.provide(fixture.layer));
  }).pipe(Effect.scoped),
);
