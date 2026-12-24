import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-acp-run-window")),
  getDescriptor: Effect.die("unused"),
});

const makeAcpWindowStack = Effect.fnUntraced(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly environment: Readonly<Record<string, string>>;
  readonly onSessionUpdateHandler: (
    handler: (
      notification: EffectAcpSchema.SessionNotification,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>,
  ) => void;
  readonly onGetConfigOptions?: () => Effect.Effect<void>;
  readonly onPersistedCompacted: Deferred.Deferred<void>;
  readonly onRunWaiting?: Deferred.Deferred<void>;
  readonly onRunFailed?: Deferred.Deferred<void>;
}) {
  const path = yield* Path.Path;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDatabase),
  );
  const layerBaseEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const observeWrittenEvents = (
    events: ReadonlyArray<
      Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"][number]
    >,
  ) =>
    Effect.gen(function* () {
      for (const event of events) {
        // ACP stores the compaction mark and the dropped reading in two writes; wait for both.
        if (
          event.type === "provider-thread.updated" &&
          event.payload.nativeMetadata?.acpInstructions?.compacted === true &&
          event.payload.contextUsage?.usedTokens === 31_382
        ) {
          yield* Deferred.succeed(input.onPersistedCompacted, undefined);
        }
        if (event.type === "run.updated" && event.payload.status === "waiting") {
          if (input.onRunWaiting !== undefined) {
            yield* Deferred.succeed(input.onRunWaiting, undefined);
          }
        }
        if (event.type === "run.updated" && event.payload.status === "failed") {
          if (input.onRunFailed !== undefined) {
            yield* Deferred.succeed(input.onRunFailed, undefined);
          }
        }
      }
    });

  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const delegate = yield* EventSink.EventSinkV2;
      return EventSink.EventSinkV2.of({
        ...delegate,
        write: (writeInput) =>
          delegate
            .write(writeInput)
            .pipe(Effect.tap(() => observeWrittenEvents(writeInput.events))),
        writeWithEffects: (writeInput) =>
          delegate
            .writeWithEffects(writeInput)
            .pipe(Effect.tap(() => observeWrittenEvents(writeInput.events))),
        writeIfRunCurrent: (writeInput) =>
          delegate
            .writeIfRunCurrent(writeInput)
            .pipe(
              Effect.tap((result) =>
                result.committed ? observeWrittenEvents(writeInput.events) : Effect.void,
              ),
            ),
      });
    }),
  ).pipe(Layer.provide(layerBaseEventSink));

  const layerHost = TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer));
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
    Layer.provide(NodeServices.layer),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        ServerConfig.layerTest(process.cwd(), { prefix: "acp-run-window-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  const layerAdapter = Layer.unwrap(
    makeAcpAdapterV2({
      instanceId: input.instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        supportsCompaction: true,
        makeRuntime: (runtimeInput) =>
          Effect.gen(function* () {
            const context = yield* Layer.build(
              AcpSessionRuntime.layer({
                ...runtimeInput,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  cwd: runtimeInput.cwd,
                  env: {
                    T3_ACP_SESSION_LIFECYCLE: "1",
                    ...runtimeInput.processEnvironment,
                    ...input.environment,
                  },
                },
                authMethodId: "test",
              }),
            ).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            );
            const peer = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
              Effect.provide(context),
            );
            return {
              ...peer,
              handleSessionUpdate: (handler) => {
                input.onSessionUpdateHandler(handler);
                return peer.handleSessionUpdate(handler);
              },
              getConfigOptions: peer.getConfigOptions.pipe(
                Effect.tap(() => input.onGetConfigOptions?.() ?? Effect.void),
              ),
              prompt: (payload, options) =>
                peer.prompt(payload, options).pipe(Effect.tap(() => peer.drainEvents)),
            } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
          }),
      },
      selfInvocation: {
        command: process.execPath,
        entrypoint: undefined,
      },
    }).pipe(Effect.map(ProviderAdapterRegistry.layerSingle)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer, layerHost),
    ),
  );

  const layerSessionManager = ProviderSessionManager.layerWithOptions({
    idleTimeoutMs: 60_000,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerAdapter,
        McpProviderSessions.layer,
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
        layerEventSink,
        IdAllocator.layer,
        layerIngestor,
        layerMcpRegistry,
        layerStores,
        ServerSettings.layerTest(),
      ),
    ),
  );

  const layerRunExecution = RunExecutionService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        McpAppModelContext.layerEmpty,
        Layer.mock(CheckpointService.CheckpointServiceV2)({ captureBaseline: () => Effect.void }),
        layerEventSink,
        IdAllocator.layer,
        layerIngestor,
        ServerSettings.layerTest(),
      ),
    ),
  );

  return Layer.mergeAll(
    IdAllocator.layer,
    layerStores,
    layerEventSink,
    layerSessionManager,
    layerRunExecution,
  ).pipe(Layer.provideMerge(NodeServices.layer));
});

const seedThreadAndRun = Effect.fnUntraced(function* (input: {
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly instanceId: ProviderInstanceId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly checkpointScopeId: CheckpointScopeId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly userMessageId: MessageId;
  readonly ordinal: number;
  readonly createThread: boolean;
  readonly now: DateTime.Utc;
}) {
  const modelSelection = { instanceId: input.instanceId, model: "default" } as const;
  const projectId = yield* input.idAllocator.allocate.project({
    fixtureName: "acp-run-window",
  });
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId,
    title: "ACP run window",
    providerInstanceId: input.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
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
  };
  const run: OrchestrationV2Run = {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: input.instanceId,
    modelSelection,
    providerThreadId: input.providerThread.id,
    userMessageId: input.userMessageId,
    rootNodeId: input.rootNodeId,
    activeAttemptId: input.attemptId,
    status: "running",
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const rootNode: OrchestrationV2ExecutionNode = {
    id: input.rootNodeId,
    threadId: input.threadId,
    runId: input.runId,
    parentNodeId: null,
    rootNodeId: input.rootNodeId,
    kind: "root_turn",
    status: "running",
    countsForRun: true,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: input.checkpointScopeId,
    startedAt: input.now,
    completedAt: null,
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: input.attemptId,
    runId: input.runId,
    attemptOrdinal: 1,
    rootNodeId: input.rootNodeId,
    providerInstanceId: input.instanceId,
    providerThreadId: input.providerThread.id,
    providerTurnId: null,
    reason: "initial",
    status: "running",
    startedAt: input.now,
    completedAt: null,
  };
  const checkpointScope: OrchestrationV2CheckpointScope = {
    id: input.checkpointScopeId,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: input.rootNodeId,
    parentScopeId: null,
    providerThreadId: input.providerThread.id,
    kind: "root_run",
    ordinalWithinParent: 0,
    advancesAppRunCount: true,
    cwd: process.cwd(),
    createdAt: input.now,
  };
  const allocateEventId = () => input.idAllocator.allocate.event({ threadId: input.threadId });
  yield* input.eventSink.write({
    events: [
      ...(input.createThread
        ? [
            {
              id: yield* allocateEventId(),
              type: "thread.created" as const,
              threadId: input.threadId,
              occurredAt: input.now,
              payload: appThread,
            },
          ]
        : []),
      {
        id: yield* allocateEventId(),
        type: "provider-thread.updated" as const,
        threadId: input.threadId,
        occurredAt: input.now,
        payload: input.providerThread,
      },
      {
        id: yield* allocateEventId(),
        type: "run.created" as const,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        providerInstanceId: input.instanceId,
        occurredAt: input.now,
        payload: run,
      },
      {
        id: yield* allocateEventId(),
        type: "node.updated" as const,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        providerInstanceId: input.instanceId,
        occurredAt: input.now,
        payload: rootNode,
      },
      {
        id: yield* allocateEventId(),
        type: "run-attempt.updated" as const,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        providerInstanceId: input.instanceId,
        occurredAt: input.now,
        payload: attempt,
      },
      {
        id: yield* allocateEventId(),
        type: "checkpoint-scope.created" as const,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        providerInstanceId: input.instanceId,
        occurredAt: input.now,
        payload: checkpointScope,
      },
    ],
  });
  return { appThread, run, rootNode, attempt, checkpointScope };
});

describe("ACP instruction records across the run's final writes", () => {
  it.live(
    "post-turn session-scoped compaction mark is not overwritten by RunExecutionService.finalizeRootRun",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-case-post-turn");
        const threadId = ThreadId.make("thread-acp-case-post-turn");
        const sessionCompactedPersisted = yield* Deferred.make<void>();
        const runWaiting = yield* Deferred.make<void>();
        let sessionUpdateHandler:
          | ((
              notification: EffectAcpSchema.SessionNotification,
            ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;

        const stack = yield* makeAcpWindowStack({
          instanceId,
          environment: { T3_ACP_USAGE_USED_TOKENS: "511423" },
          onSessionUpdateHandler: (handler) => {
            sessionUpdateHandler = handler;
          },
          onPersistedCompacted: sessionCompactedPersisted,
          onRunWaiting: runWaiting,
        });

        yield* Effect.gen(function* () {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const now = yield* DateTime.now;
          const modelSelection = { instanceId, model: "default" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const session = yield* sessionManager.open({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-case-post-turn"),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const nativeSessionId = providerThread.nativeThreadRef!.nativeId!;
          const seeded = yield* seedThreadAndRun({
            eventSink,
            idAllocator,
            instanceId,
            threadId,
            runId: RunId.make("run-case-post-turn-1"),
            attemptId: RunAttemptId.make("attempt-case-post-turn-1"),
            rootNodeId: NodeId.make("node-case-post-turn-1"),
            checkpointScopeId: CheckpointScopeId.make("scope-case-post-turn-1"),
            providerThread,
            userMessageId: MessageId.make("msg-case-post-turn-1"),
            ordinal: 1,
            createThread: true,
            now,
          });

          let injectedDrop = false;
          let asked = 0;
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd-case-post-turn-1"),
            appThread: seeded.appThread,
            providerSessionId: session.providerSessionId,
            session,
            run: seeded.run,
            rootNode: seeded.rootNode,
            checkpointScope: seeded.checkpointScope,
            providerThread,
            attempt: seeded.attempt,
            attemptId: seeded.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: MessageId.make("msg-case-post-turn-1"),
              text: "Fill context to 511K, then report a post-prompt compaction drop.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy,
            // Asked first when the turn is reported (a Stop may have come before it). The second
            // time is inside finalizeRootRun, right after the adapter's turn ended and right
            // before writeFinalRunEvents commits latestProviderThread.
            shouldFinalizeRun: () =>
              Effect.gen(function* () {
                if (asked++ > 0 && !injectedDrop) {
                  injectedDrop = true;
                  assert.isDefined(sessionUpdateHandler);
                  // Kimi-style post-prompt usage_update carrying a silent compaction drop.
                  yield* sessionUpdateHandler!({
                    sessionId: nativeSessionId,
                    update: {
                      sessionUpdate: "usage_update",
                      used: 31_382,
                      size: 1_048_576,
                    },
                  }).pipe(Effect.orDie);
                  yield* Deferred.await(sessionCompactedPersisted);
                  const beforeFinalWrite = yield* projectionStore.getThreadRecords(threadId, [
                    "providerThreads",
                  ]);
                  const midRow = beforeFinalWrite.providerThreads.find(
                    (row) => row.id === providerThread.id,
                  );
                  assert.isTrue(
                    midRow?.nativeMetadata?.acpInstructions?.compacted,
                    "ProviderSessionManager must persist the session-scoped compaction mark first",
                  );
                  assert.equal(midRow?.contextUsage?.usedTokens, 31_382);
                }
                return true;
              }),
          });

          yield* Deferred.await(runWaiting);
          const afterFinalWrite = yield* projectionStore.getThreadRecords(threadId, [
            "providerThreads",
          ]);
          const stored = afterFinalWrite.providerThreads.find(
            (row) => row.id === providerThread.id,
          );
          assert.isTrue(
            stored?.nativeMetadata?.acpInstructions?.compacted,
            "RunExecutionService.finalizeRootRun must not overwrite the newer session-scoped compacted mark",
          );
          assert.equal(
            stored?.contextUsage?.usedTokens,
            31_382,
            "RunExecutionService.finalizeRootRun must not overwrite the newer post-turn contextUsage",
          );
        }).pipe(Effect.provide(stack));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "usage drop arriving while startTurn is pending is not overwritten when startTurn fails",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-case-pending-start");
        const threadId = ThreadId.make("thread-acp-case-pending-start");
        const sessionCompactedPersisted = yield* Deferred.make<void>();
        const run1Waiting = yield* Deferred.make<void>();
        const run2Failed = yield* Deferred.make<void>();
        let sessionUpdateHandler:
          | ((
              notification: EffectAcpSchema.SessionNotification,
            ) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;
        let nativeSessionId: string | undefined;
        let armStartDrop = false;
        let injectedStartDrop = false;

        const stack = yield* makeAcpWindowStack({
          instanceId,
          environment: { T3_ACP_USAGE_USED_TOKENS: "511423" },
          onSessionUpdateHandler: (handler) => {
            sessionUpdateHandler = handler;
          },
          onGetConfigOptions: () =>
            Effect.gen(function* () {
              if (!armStartDrop || injectedStartDrop || !sessionUpdateHandler || !nativeSessionId) {
                return;
              }
              injectedStartDrop = true;
              // Silent compaction drop arrives while Run 2's startTurn is pending in configureSession.
              yield* sessionUpdateHandler({
                sessionId: nativeSessionId,
                update: {
                  sessionUpdate: "usage_update",
                  used: 31_382,
                  size: 1_048_576,
                },
              }).pipe(Effect.ignore);
              yield* Deferred.await(sessionCompactedPersisted);
            }),
          onPersistedCompacted: sessionCompactedPersisted,
          onRunWaiting: run1Waiting,
          onRunFailed: run2Failed,
        });

        yield* Effect.gen(function* () {
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const sessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const runExecution = yield* RunExecutionService.RunExecutionServiceV2;
          const now = yield* DateTime.now;
          const modelSelection = { instanceId, model: "default" } as const;
          const defaultPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "plan",
            cwd: process.cwd(),
          });
          const session = yield* sessionManager.open({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-case-pending-start"),
            modelSelection,
            runtimePolicy: defaultPolicy,
          });
          const initialThread = yield* session.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy: defaultPolicy,
          });
          nativeSessionId = initialThread.nativeThreadRef!.nativeId!;

          // Run 1 establishes 511,423 tokens and delivered instruction blocks.
          const seeded1 = yield* seedThreadAndRun({
            eventSink,
            idAllocator,
            instanceId,
            threadId,
            runId: RunId.make("run-case-pending-start-1"),
            attemptId: RunAttemptId.make("attempt-case-pending-start-1"),
            rootNodeId: NodeId.make("node-case-pending-start-1"),
            checkpointScopeId: CheckpointScopeId.make("scope-case-pending-start-1"),
            providerThread: initialThread,
            userMessageId: MessageId.make("msg-case-pending-start-1"),
            ordinal: 1,
            createThread: true,
            now,
          });
          yield* runExecution.startRootRun({
            commandId: CommandId.make("cmd-case-pending-start-1"),
            appThread: seeded1.appThread,
            providerSessionId: session.providerSessionId,
            session,
            run: seeded1.run,
            rootNode: seeded1.rootNode,
            checkpointScope: seeded1.checkpointScope,
            providerThread: initialThread,
            attempt: seeded1.attempt,
            attemptId: seeded1.attempt.id,
            providerTurnOrdinal: 1,
            nativeThreadHasTurns: false,
            message: {
              messageId: MessageId.make("msg-case-pending-start-1"),
              text: "Turn 1 fills context to 511K.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection,
            runtimePolicy: defaultPolicy,
          });
          yield* Deferred.await(run1Waiting);
          const afterRun1 = (yield* projectionStore.getThreadRecords(threadId, [
            "providerThreads",
          ])).providerThreads.find((row) => row.id === initialThread.id)!;
          assert.equal(afterRun1.contextUsage?.usedTokens, 511_423);
          assert.isDefined(afterRun1.nativeMetadata?.acpInstructions?.blocks);

          // Run 2 requests an unavailable model (invoking configureSession -> validateModelSelection ->
          // getConfigOptions while startTurn is pending), then fails startTurn with AcpModelSelectionError
          // right after the 31,382 usage drop persists.
          armStartDrop = true;
          const badModelSelection = { instanceId, model: "unavailable-model" } as const;
          const seeded2 = yield* seedThreadAndRun({
            eventSink,
            idAllocator,
            instanceId,
            threadId,
            runId: RunId.make("run-case-pending-start-2"),
            attemptId: RunAttemptId.make("attempt-case-pending-start-2"),
            rootNodeId: NodeId.make("node-case-pending-start-2"),
            checkpointScopeId: CheckpointScopeId.make("scope-case-pending-start-2"),
            providerThread: afterRun1,
            userMessageId: MessageId.make("msg-case-pending-start-2"),
            ordinal: 2,
            createThread: false,
            now,
          });
          yield* runExecution
            .startRootRun({
              commandId: CommandId.make("cmd-case-pending-start-2"),
              appThread: seeded2.appThread,
              providerSessionId: session.providerSessionId,
              session,
              run: seeded2.run,
              rootNode: seeded2.rootNode,
              checkpointScope: seeded2.checkpointScope,
              providerThread: afterRun1,
              attempt: seeded2.attempt,
              attemptId: seeded2.attempt.id,
              providerTurnOrdinal: 2,
              nativeThreadHasTurns: true,
              message: {
                messageId: MessageId.make("msg-case-pending-start-2"),
                text: "Turn 2 whose startTurn fails after a pending usage drop.",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: badModelSelection,
              runtimePolicy: planPolicy,
            })
            .pipe(Effect.ignore);

          yield* Deferred.await(run2Failed);
          assert.isTrue(injectedStartDrop);
          const afterRun2 = (yield* projectionStore.getThreadRecords(threadId, [
            "providerThreads",
          ])).providerThreads.find((row) => row.id === initialThread.id);
          assert.isTrue(
            afterRun2?.nativeMetadata?.acpInstructions?.compacted,
            "RunExecutionService start-failure write must not overwrite a compacted mark persisted while startTurn was pending",
          );
          assert.equal(
            afterRun2?.contextUsage?.usedTokens,
            31_382,
            "RunExecutionService start-failure write must not overwrite newer contextUsage",
          );
        }).pipe(Effect.provide(stack));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
