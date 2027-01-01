import { resolveTurnModelSelection, applyHarnessDefaults } from "../provider/harnessDefaults.ts";
import { OrchestratorMcpDelegateTaskInput, type OrchestratorMcpTarget } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as LocalFiles from "../assets/LocalFileAttachments.ts";
import { modelRankingSelectionKey } from "@t3tools/shared/modelRankings";
import { formatOutOfCredit } from "@t3tools/client-runtime/providerHealth";
import * as WorkflowsService from "../workflows/WorkflowsService.ts";
import { byteCount, volume } from "../../../../scripts/lib/agentQuality.ts";
import { writeAgentQualityArtifact } from "../orchestration-v2/testkit/AgentQualityRecorder.ts";
import { ProviderSessionId, RuntimeRequestId } from "@t3tools/contracts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import * as DelegationModes from "./delegationModes.ts";
import { noWorktreeRefusalMessage } from "./delegateTaskDetails.ts";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { assert, describe } from "vite-plus/test";
import {
  CommandId,
  ComposerContextId,
  EventId,
  SecretRef,
  SecretRequestError,
  type OrchestratorMcpRequestSecretInput,
  ContextTransferId,
  MessageId,
  EnvironmentId,
  NodeId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  ApiKeyName,
  OrchestratorMcpCapabilitiesResult,
  type ScheduledTask,
  ScheduledTaskId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ServerSettingsError,
  SubagentRankingsError,
  WorkflowId,
  WorkflowRunId,
  WorkflowsError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
  type ModelSelection,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as PlatformError from "effect/PlatformError";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../orchestration-v2/DispatchModeLimit.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorSteerBlockedByQuestionError,
  OrchestratorThreadAboveModeLimitError,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AccountLoadService from "../provider/AccountLoadService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ModelRoutingHook from "../modelRouting/ModelRoutingHook.ts";
import { google, weekly } from "../provider/accountAvailability.testkit.ts";
import { buildUnavailableProviderSnapshot } from "../provider/unavailableProviderSnapshot.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import { layerThreadManagementMock } from "./ThreadManagement.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { resolveTaskReference, taskReference } from "../orchestration-v2/taskReference.ts";
import { SubagentRankings } from "../subagentRankings/SubagentRankings.ts";
import type { RecordedGrade } from "../subagentRankings/records.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const encodeCapabilities = Schema.encodeEffect(OrchestratorMcpCapabilitiesResult);
const decodeDelegation = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskInput);

const mockProviderRegistry = (overrides: Partial<ProviderRegistry.ProviderRegistry["Service"]>) =>
  Layer.mock(ProviderRegistry.ProviderRegistry)({
    getModelFailures: Effect.succeed(new Map()),
    ...overrides,
  });

const layerNoScratchFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
  namedProjectsRoot: "/unused",
  folderForThread: () => Effect.succeedNone,
  isScratchProject: () => Effect.succeed(false),
});
const layerOrchestratorMcpWithoutScratch = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
  Layer.provide(layerNoScratchFolders),
);
const layerWithProviderStubs = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(LocalFiles.LocalFileAttachments)({})),
  Layer.provide(
    Layer.mock(UsageLimitSources.UsageLimitSources)({
      current: Effect.succeed([]),
      refreshStale: Effect.void,
    }),
  ),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);
const layerOrchestratorService = layerWithProviderStubs.pipe(Layer.provide(layerNoScratchFolders));

/** A subagent and its idle parent; `sent` records what reaches the parent. */
const makeHeldParentHarness = Effect.gen(function* () {
  const parentThreadId = ThreadId.make("thread:mcp-held-parent");
  const childThreadId = ThreadId.make("thread:mcp-held-child");
  /** The chat that takes the subagent over, once `childTaken` is set. */
  const newLeadId = ThreadId.make("thread:mcp-held-new-lead");
  const childShell = liveThreadShell(childThreadId);
  const childProjection: OrchestrationV2ThreadProjection = {
    ...idleThreadProjection(childShell),
    thread: {
      ...idleThreadProjection(childShell).thread,
      title: "sol-moe",
      lineage: {
        rootThreadId: parentThreadId,
        parentThreadId,
        relationshipToParent: "subagent",
      },
    },
    runs: [
      {
        id: RunId.make("run:mcp-held-child"),
        status: "running",
        providerInstanceId: ProviderInstanceId.make("codex"),
        ordinal: 1,
      } as unknown as OrchestrationV2ThreadProjection["runs"][number],
    ],
  };
  const parentShell = liveThreadShell(parentThreadId, { activeRunId: null });
  const parentProjection = idleThreadProjection(parentShell);
  const childGone = yield* Ref.make(false);
  const childTaken = yield* Ref.make(false);
  const parentDeleted = yield* Ref.make(false);
  const parentRunning = yield* Ref.make(false);
  const parentModes = yield* Ref.make<DispatchModes>({
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  const parentResetAt = yield* Ref.make<string | null>(null);
  const parentAsking = yield* Ref.make(false);
  const parentLinked = yield* Ref.make(false);
  const parentMoveState = yield* Ref.make<
    Partial<Pick<OrchestrationV2ThreadShell, "movedTo" | "moveImport">>
  >({});
  const currentParentProjection = Effect.gen(function* () {
    const running = yield* Ref.get(parentRunning);
    const modes = yield* Ref.get(parentModes);
    return {
      ...parentProjection,
      thread: { ...parentProjection.thread, ...modes },
      runs: running
        ? [
            {
              id: RunId.make("run:mcp-held-parent"),
              status: "running",
              activeAttemptId: "attempt:mcp-held-parent",
              providerInstanceId: ProviderInstanceId.make("codex"),
            } as unknown as OrchestrationV2ThreadProjection["runs"][number],
          ]
        : [],
      providerTurns: running
        ? [
            {
              runAttemptId: "attempt:mcp-held-parent",
              status: "running",
            } as unknown as OrchestrationV2ThreadProjection["providerTurns"][number],
          ]
        : [],
    };
  });
  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  /** What a lead that waits for its usage limit still listens to. */
  const leadEvents = {
    moved: yield* Queue.unbounded<OrchestrationV2StoredEvent>(),
    deleted: yield* Queue.unbounded<OrchestrationV2StoredEvent>(),
  };
  const failedSends = yield* Ref.make(0);
  /** Commands the orchestrator refused. It refuses each of them for good. */
  const refuseNext = yield* Ref.make(false);
  const refused = yield* Ref.make<ReadonlySet<CommandId>>(new Set());
  const failConfirmation = yield* Ref.make(false);
  const sendError = yield* Ref.make<ThreadManagementService.ThreadManagementError | null>(null);
  const intakeGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const sendGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  /** What a takeover leaves in the old lead. */
  const movedNotice = {
    sequence: 1,
    commandId: null,
    event: {
      type: "turn-item.updated",
      threadId: parentThreadId,
      payload: {
        id: "subagents-moved:take-over:from",
        type: "system_notice",
        movedSubagents: { threadId: newLeadId, taskIds: [] },
      },
    },
  } as unknown as Extract<OrchestrationV2StoredEvent, unknown> & {
    readonly event: { readonly type: "turn-item.updated" };
  };
  const takeOver = Ref.set(childTaken, true).pipe(
    Effect.andThen(Queue.offer(events, movedNotice)),
    Effect.andThen(Queue.offer(leadEvents.moved, movedNotice)),
  );
  const attempts = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
  const accepted = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
  const sent = yield* Ref.make<ReadonlyArray<ThreadManagementService.ThreadManagementSendInput>>(
    [],
  );
  const layerDependencies = Layer.mergeAll(
    NodeServices.layer,
    layerThreadManagementMock({
      mayHaveThreadLink: () => Effect.succeed(false),
      getThreadRecords: (threadId) =>
        threadId === childThreadId
          ? Effect.succeed(childProjection)
          : threadId === newLeadId
            ? Effect.succeed(idleThreadProjection(liveThreadShell(newLeadId)))
            : currentParentProjection,
      getThreadShell: (id) =>
        Effect.gen(function* () {
          if (id === childThreadId && (yield* Ref.get(childGone))) return null;
          if (id === newLeadId) return liveThreadShell(newLeadId, { activeRunId: null });
          if (id === childThreadId && (yield* Ref.get(childTaken)))
            return {
              ...childShell,
              lineage: {
                rootThreadId: newLeadId,
                parentThreadId: newLeadId,
                relationshipToParent: "subagent" as const,
              },
            };
          const modes = yield* Ref.get(parentModes);
          const linked = yield* Ref.get(parentLinked);
          const resetAt = yield* Ref.get(parentResetAt);
          const moveState = yield* Ref.get(parentMoveState);
          return {
            ...parentShell,
            ...modes,
            ...moveState,
            ...((yield* Ref.get(parentDeleted)) ? { deletedAt: yield* DateTime.now } : {}),
            ...(resetAt === null
              ? {}
              : {
                  status: "failed" as const,
                  lastErrorClass: "usage_limit" as const,
                  usageLimitResetAt: resetAt,
                }),
            ...(linked
              ? {
                  threadLink: {
                    id: CommandId.make("link:mcp-held-parent"),
                    memberIds: [parentThreadId, childThreadId],
                    anchorThreadId: parentThreadId,
                  },
                }
              : {}),
          };
        }),
      getProjectThreadRecords: () => currentParentProjection,
      getThreadEventSequence: () => Effect.succeed(0),
      streamStoredEventsFrom: (input) =>
        input?.threadId === newLeadId
          ? Stream.never
          : input?.eventType === undefined || input.eventType === "provider-turn.updated"
            ? Stream.fromQueue(events)
            : Stream.fromQueue(
                input.eventType === "thread.deleted" ? leadEvents.deleted : leadEvents.moved,
              ),
      hasReceipt: (id, options) =>
        Ref.get(sent).pipe(
          Effect.map(
            (requests) =>
              options?.acceptedOnly !== false &&
              requests.some(
                (request) =>
                  request.commandId === id &&
                  (options?.threadId === undefined || request.threadId === options.threadId),
              ),
          ),
        ),
      withIntakeReceipt: (command, run) => {
        const accepted = Ref.get(sent).pipe(
          Effect.map((requests) =>
            requests.some(
              (request) =>
                request.commandId === command.commandId && request.threadId === command.threadId,
            ),
          ),
        );
        return Ref.get(intakeGate).pipe(
          Effect.flatten,
          Effect.andThen(accepted),
          Effect.flatMap((alreadySent) => run(alreadySent, accepted)),
        );
      },
      // The parent is idle, so it has no turn to steer.
      sendToThread: (input) =>
        input.mode === "steer"
          ? Effect.fail(
              new ThreadManagementService.ThreadManagementNoSteerableRunError({
                threadId: input.threadId,
                mode: "steer",
              }),
            )
          : Effect.gen(function* () {
              yield* Queue.offer(attempts, input);
              yield* Effect.flatten(Ref.get(sendGate));
              if ((yield* Ref.get(refused)).has(input.commandId))
                return yield* new OrchestratorCommandPreviouslyRejectedError({
                  commandId: input.commandId,
                  commandType: "message.dispatch",
                  detail: "Archived meanwhile.",
                });
              if (yield* Ref.getAndSet(refuseNext, false)) {
                yield* Ref.update(refused, (ids) => new Set([...ids, input.commandId]));
                return yield* new OrchestratorDispatchError({
                  commandId: input.commandId,
                  commandType: "message.dispatch",
                  cause: "Archived meanwhile.",
                });
              }
              if (input.mode !== "queue" && (yield* Ref.get(parentAsking))) {
                return yield* new OrchestratorSteerBlockedByQuestionError({
                  commandId: input.commandId,
                  threadId: input.threadId,
                  requestIds: [RuntimeRequestId.make("question:held")],
                });
              }
              const permanentError = yield* Ref.get(sendError);
              if (permanentError !== null && input.threadId !== newLeadId) {
                return yield* permanentError;
              }
              if ((yield* Ref.get(failedSends)) > 0) {
                yield* Ref.update(failedSends, (count) => count - 1);
                return yield* new ThreadManagementService.ThreadManagementNoSteerableRunError({
                  threadId: input.threadId,
                  mode: "steer",
                });
              }
              // As the server does, a used command id answers with its first message.
              const first = (yield* Ref.get(sent)).find(
                (earlier) => earlier.commandId === input.commandId,
              );
              if (first === undefined) {
                yield* Ref.update(sent, (inputs) => [...inputs, input]);
                yield* Queue.offer(accepted, input);
                if (yield* Ref.get(failConfirmation))
                  return yield* new ThreadManagementService.ThreadManagementProjectionLoadError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                    cause: "read failed",
                  });
              }
              return {
                message: {
                  id: input.messageId,
                  text: (first ?? input).text,
                  notifySenderOnCompletion: input.notifySenderOnCompletion,
                },
                run: { id: RunId.make("run:mcp-held-parent"), status: "queued" },
                delivery: "queued",
              } as never;
            }),
    }),
    ServerSettings.layerTest(),
    mockProviderRegistry({ getProviders: Effect.succeed([]) }),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  );
  const childScope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-held"),
    requestNamespace: "provider-session:mcp-held-child",
    thread: {
      threadId: childThreadId,
      providerSessionId: "provider-session:mcp-held-child",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  return {
    parentThreadId,
    childThreadId,
    newLeadId,
    childScope,
    events,
    leadEvents,
    takeOver,
    parentDeleted,
    refuseNext,
    failedSends,
    failConfirmation,
    sendError,
    intakeGate,
    sendGate,
    childGone,
    parentRunning,
    parentModes,
    parentAsking,
    parentResetAt,
    parentMoveState,
    parentLinked,
    attempts,
    accepted,
    sent,
    layer: layerOrchestratorService.pipe(Layer.provide(layerDependencies)),
  };
});

describe("OrchestratorMcpService", () => {
  it.effect(
    "holds a subagent's updates for its idle parent and sends them with its next turn",
    () =>
      Effect.gen(function* () {
        const { parentThreadId, childThreadId, childScope, events, sent, accepted, layer } =
          yield* makeHeldParentHarness;

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const [index, message] of ["Kernel exact.", "Kernel at 1.4 TB/s."].entries()) {
            const result = yield* service.sendToThread(childScope, {
              threadId: parentThreadId,
              message,
              clientRequestId: `held-update-${index}`,
            });
            assert.equal(result.delivery, "held");
            assert.equal(
              result.notice,
              "Tries within 2m or next turn if out of quota. Queue mode sends now.",
            );
            assert.isNull(result.runId);
          }
          // An explicit mode still wakes the parent at once.
          const urgent = yield* service.sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Blocked on the reference fixture.",
            mode: "queue",
            clientRequestId: "held-update-urgent",
          });
          assert.isUndefined(urgent.notice);
          assert.deepEqual(
            (yield* Ref.get(sent)).map((input) => input.text),
            ["Blocked on the reference fixture."],
          );

          yield* Queue.take(accepted);
          // The parent's next running turn takes both held updates as one message.
          yield* Queue.offer(events, {
            sequence: 1,
            commandId: null,
            event: {
              type: "provider-turn.updated",
              threadId: parentThreadId,
              payload: { status: "running" },
            },
          } as unknown as OrchestrationV2StoredEvent);
          const delivery = yield* Queue.take(accepted);
          assert.equal(delivery.threadId, parentThreadId);
          assert.equal(delivery.mode, "auto");
          assert.equal(delivery.senderThreadId, childThreadId);
          assert.equal(
            delivery.text,
            [
              "Your subagents sent 2 updates while you were idle:",
              `From "sol-moe" (thread ${childThreadId}):\nKernel exact.`,
              `From "sol-moe" (thread ${childThreadId}):\nKernel at 1.4 TB/s.`,
            ].join("\n\n"),
          );
          if (process.env.T3_AGENT_QUALITY_DIR)
            yield* Effect.promise(() =>
              writeAgentQualityArtifact(
                "app-message-held-updates",
                volume(byteCount(delivery.text)),
              ),
            );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "distinguishes a committed send from an unconfirmed one when the target read fails",
    () =>
      Effect.gen(function* () {
        const { parentThreadId, childScope, sent, layer, failConfirmation, sendError } =
          yield* makeHeldParentHarness;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const send = (clientRequestId?: string) =>
          service.sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Results",
            mode: "queue",
            ...(clientRequestId === undefined ? {} : { clientRequestId }),
          });
        yield* Ref.set(failConfirmation, true);
        const accepted = yield* send().pipe(Effect.flip);
        assert.lengthOf(yield* Ref.get(sent), 1);
        assert.include(accepted.message, "accepted");
        assert.include(accepted.message, "t3_thread_read");
        yield* Ref.set(failConfirmation, false);
        yield* Ref.set(
          sendError,
          new ThreadManagementService.ThreadManagementProjectionLoadError({
            projectId: ProjectId.make("project:mcp-test"),
            threadId: parentThreadId,
            cause: "first read failed",
          }),
        );
        const unknown = yield* send().pipe(Effect.flip);
        assert.include(unknown.message, "unconfirmed");
        const key = unknown.message.match(/clientRequestId "([^"]+)"/u)?.[1];
        assert.isDefined(key);
        yield* Ref.set(sendError, null);
        const retry = yield* send(key);
        assert.equal((yield* send(key)).messageId, retry.messageId);
        assert.lengthOf(yield* Ref.get(sent), 2);
      }),
  );

  it.effect(
    "never reports a reused clientRequestId with different words or another target as accepted when reading fails",
    () =>
      Effect.gen(function* () {
        const { parentThreadId, childThreadId, childScope, sent, layer, sendError } =
          yield* makeHeldParentHarness;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        // 1. Original send succeeds with key "k-reused".
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "First words",
          mode: "queue",
          clientRequestId: "k-reused",
        });
        assert.lengthOf(yield* Ref.get(sent), 1);

        // 2. Same key, DIFFERENT words, read fails -> must never claim "Send accepted".
        yield* Ref.set(
          sendError,
          new ThreadManagementService.ThreadManagementProjectionLoadError({
            projectId: ProjectId.make("project:mcp-test"),
            threadId: parentThreadId,
            cause: "read failed",
          }),
        );
        const differentWords = yield* service
          .sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Different words",
            mode: "queue",
            clientRequestId: "k-reused",
          })
          .pipe(Effect.flip);
        assert.notInclude(differentWords.message, "Send accepted");

        // 3. Same key aimed at ANOTHER thread (childThreadId) -> must refuse as reused key, never "Send accepted".
        const otherTarget = yield* service
          .sendToThread(childScope, {
            threadId: childThreadId,
            message: "For another thread",
            mode: "queue",
            clientRequestId: "k-reused",
          })
          .pipe(Effect.flip);
        assert.equal(otherTarget.code, "invalid_request");
        assert.notInclude(otherTarget.message, "Send accepted");

        // 4. Fresh send to a thread that disappeared before dispatch -> thread_not_found, not "Send unconfirmed".
        yield* Ref.set(
          sendError,
          new ThreadManagementService.ThreadManagementThreadNotFoundError({
            projectId: ProjectId.make("project:mcp-test"),
            threadId: parentThreadId,
          }),
        );
        const missing = yield* service
          .sendToThread(childScope, {
            threadId: parentThreadId,
            message: "To vanished thread",
            mode: "queue",
            clientRequestId: "k-vanished",
          })
          .pipe(Effect.flip);
        assert.equal(missing.code, "thread_not_found");
        assert.notInclude(missing.message, "unconfirmed");
      }),
  );

  it.effect("keeps the original held deadline and batch receipts when the server restarts", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, accepted, sent, childGone } =
        yield* makeHeldParentHarness;
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const server = layer.pipe(
        Layer.provideMerge(
          EffectOutbox.layer.pipe(
            Layer.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
          ),
        ),
      );
      const send = (message: string, clientRequestId = message) =>
        OrchestratorMcpService.OrchestratorMcpService.use((service) =>
          service.sendToThread(childScope, { threadId: parentThreadId, message, clientRequestId }),
        );
      yield* Effect.gen(function* () {
        assert.equal((yield* send("first")).delivery, "held");
        assert.equal((yield* send("second")).delivery, "held");
        yield* TestClock.adjust("90 seconds");
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // The notes stay pending until the lead receives them.
        assert.isTrue(yield* outbox.hasPendingContinuation(parentThreadId));
        // The effect worker may still start the very turn that will take these notes.
        yield* outbox.enqueue([
          {
            id: "start",
            threadId: parentThreadId,
            commandId: CommandId.make("parent-start"),
            request: { type: "provider-turn.start", runId: RunId.make("new-turn") },
          },
        ]);
        const claim = yield* outbox.claimNext({ workerId: "worker", leaseDurationMs: 30_000 });
        assert.equal(Option.getOrThrow(claim).id, "start");
      }).pipe(Effect.provide(server));

      yield* Effect.gen(function* () {
        // The subagent has ended and its chat has been cleaned up.
        yield* Ref.set(childGone, true);
        yield* TestClock.adjust("29 seconds");
        assert.isEmpty(yield* Ref.get(sent));
        yield* TestClock.adjust("1 second");
        const batch = yield* Queue.take(accepted);
        assert.include(batch.text, "first");
        assert.include(batch.text, "second");
      }).pipe(Effect.provide(server));

      yield* Effect.gen(function* () {
        yield* Ref.set(childGone, false);
        const retry = yield* send("second");
        assert.include(retry.notice ?? "", "Already sent");
        assert.equal((yield* send("third", "second").pipe(Effect.flip)).code, "invalid_request");
        yield* TestClock.adjust("2 minutes");
        assert.lengthOf(yield* Ref.get(sent), 1);
        assert.isFalse(
          yield* (yield* EffectOutbox.EffectOutboxV2).hasPendingContinuation(parentThreadId),
        );
      }).pipe(Effect.provide(server));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "starts and delivers the other notes when one saved by another build is unreadable",
    () =>
      Effect.gen(function* () {
        const { parentThreadId, childScope, layer, accepted } = yield* makeHeldParentHarness;
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const database = SqlitePersistence.layerFromPath(`${dir}/state.sqlite`);
        const server = layer.pipe(
          Layer.provideMerge(EffectOutbox.layer),
          Layer.provideMerge(database),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          for (const message of ["broken", "readable"])
            yield* service.sendToThread(childScope, {
              threadId: parentThreadId,
              message,
              clientRequestId: message,
            });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_remove(payload_json, '$.message.projectId')
          WHERE json_extract(payload_json, '$.message.text') = 'broken'`;
        }).pipe(Effect.provide(server));
        yield* Effect.gen(function* () {
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Queue.take(accepted)).text, "readable");
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.isFalse(yield* outbox.hasPendingContinuation(parentThreadId));
        }).pipe(Effect.provide(server));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["delivers", "forgets after a week"] as const)(
    "%s a note that an older build could not read",
    (outcome) =>
      Effect.gen(function* () {
        const { parentThreadId, childScope, layer, accepted } = yield* makeHeldParentHarness;
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const server = layer.pipe(
          Layer.provideMerge(EffectOutbox.layer),
          Layer.provideMerge(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.sendToThread(childScope, { threadId: parentThreadId, message: "Kept." });
        }).pipe(Effect.provide(server));
        // What the build before held notes does with a row once it is due.
        yield* TestClock.adjust("2 minutes");
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'failed', attempt_count = 1,
            completed_at = ${DateTime.formatIso(yield* DateTime.now)},
            last_error = 'This server build cannot decode the subagent-update.held effect.'`;
        }).pipe(Effect.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)));
        if (outcome === "delivers") {
          yield* Queue.take(accepted).pipe(
            Effect.tap((input) => Effect.sync(() => assert.equal(input.text, "Kept."))),
            Effect.andThen(TestClock.adjust("2 minutes")),
            Effect.andThen(EffectOutbox.EffectOutboxV2),
            Effect.flatMap((outbox) => outbox.hasPendingContinuation(parentThreadId)),
            Effect.tap((waits) => Effect.sync(() => assert.isFalse(waits))),
            Effect.provide(server),
          );
          assert.equal(yield* Queue.size(accepted), 0);
          return;
        }
        yield* TestClock.adjust("8 days");
        yield* Effect.gen(function* () {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.equal(yield* outbox.pruneSettled, 1);
          assert.lengthOf(yield* outbox.heldUpdates, 0);
        }).pipe(
          Effect.provide(
            EffectOutbox.layer.pipe(
              Layer.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not regroup a committed batch with notes that arrived during a lost reply", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, accepted, sent, failConfirmation } =
        yield* makeHeldParentHarness;
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const server = layer.pipe(
        Layer.provide(
          EffectOutbox.layer.pipe(
            Layer.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (message: string) =>
          service.sendToThread(childScope, {
            threadId: parentThreadId,
            message,
            clientRequestId: message,
          });
        yield* Ref.set(failConfirmation, true);
        yield* send("first");
        yield* send("second");
        yield* TestClock.adjust("2 minutes");
        yield* Queue.take(accepted);
        yield* send("later");
      }).pipe(Effect.provide(server));
      yield* Ref.set(failConfirmation, false);
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const retry = yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "first",
          clientRequestId: "first",
        });
        assert.include(retry.notice ?? "", "Already sent");
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Queue.take(accepted)).text, "later");
        assert.lengthOf(yield* Ref.get(sent), 2);
      }).pipe(Effect.provide(server));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a note held before archive waits until the lead returns", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, attempts, accepted, sendError, events } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Saved note",
        });
        yield* Ref.set(
          sendError,
          new ThreadManagementService.ThreadManagementThreadArchivedError({
            threadId: parentThreadId,
          }),
        );
        yield* TestClock.adjust("2 minutes");
        yield* Queue.take(attempts);
        yield* Ref.set(sendError, null);
        yield* Queue.offer(events, {
          sequence: 1,
          commandId: null,
          event: { type: "thread.unarchived", threadId: parentThreadId },
        } as unknown as OrchestrationV2StoredEvent);
        assert.equal((yield* Queue.take(accepted)).text, "Saved note");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves overdue notes alone until the restarted server is ready", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, attempts, accepted } =
        yield* makeHeldParentHarness;
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const server = layer.pipe(
        Layer.provide(
          EffectOutbox.layer.pipe(
            Layer.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
          ),
        ),
      );
      yield* OrchestratorMcpService.OrchestratorMcpService.use((service) =>
        service.sendToThread(childScope, { threadId: parentThreadId, message: "overdue" }),
      ).pipe(Effect.provide(server));
      yield* TestClock.adjust("5 minutes");
      const ready = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        // The lead's turn that the restart cut still looks like a running one.
        yield* TestClock.adjust("1 minute");
        assert.equal(yield* Queue.size(attempts), 0);
        yield* Deferred.succeed(ready, undefined);
        assert.equal((yield* Queue.take(accepted)).text, "overdue");
      }).pipe(
        Effect.provide(
          server.pipe(
            Layer.provide(Layer.succeed(ServerActivation.ServerActivation, Deferred.await(ready))),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a note waits two minutes at most after a start with the clock set back", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, accepted } = yield* makeHeldParentHarness;
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const server = layer.pipe(
        Layer.provide(
          EffectOutbox.layer.pipe(
            Layer.provide(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
          ),
        ),
      );
      yield* TestClock.setTime(Duration.toMillis(Duration.days(2)));
      yield* OrchestratorMcpService.OrchestratorMcpService.use((service) =>
        service.sendToThread(childScope, { threadId: parentThreadId, message: "Yesterday." }),
      ).pipe(Effect.provide(server));
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Queue.take(accepted)).text, "Yesterday.");
      }).pipe(Effect.provide(server));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["out of usage", "archived"] as const)(
    "a note for a lead that is %s goes to the chat that took its subagent over",
    (lead) =>
      Effect.gen(function* () {
        const harness = yield* makeHeldParentHarness;
        const { parentThreadId, newLeadId, childScope, accepted } = harness;
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Progress.",
          });
          if (lead === "archived")
            yield* Ref.set(
              harness.sendError,
              new ThreadManagementService.ThreadManagementThreadArchivedError({
                threadId: parentThreadId,
              }),
            );
          else
            yield* Ref.set(
              harness.parentResetAt,
              DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 3 })),
            );
          yield* TestClock.adjust("3 minutes");
          assert.equal(yield* Queue.size(accepted), 0);
          yield* harness.takeOver;
          yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Queue.take(accepted)).threadId, newLeadId);
          assert.lengthOf(yield* Ref.get(harness.sent), 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("a note for a lead deleted while out of usage ends, and nothing private stays", () =>
    Effect.gen(function* () {
      const harness = yield* makeHeldParentHarness;
      const { parentThreadId, childScope, leadEvents } = harness;
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sql = yield* SqlClient.SqlClient;
        yield* service.sendToThread(childScope, { threadId: parentThreadId, message: "Progress." });
        yield* Ref.set(
          harness.parentResetAt,
          DateTime.formatIso(DateTime.add(yield* DateTime.now, { days: 3 })),
        );
        yield* TestClock.adjust("3 minutes");
        yield* Ref.set(harness.parentDeleted, true);
        yield* Ref.set(
          harness.sendError,
          new ThreadManagementService.ThreadManagementThreadNotFoundError({
            projectId: ProjectId.make("project:mcp-held"),
            threadId: parentThreadId,
          }),
        );
        yield* Queue.offer(leadEvents.deleted, {
          sequence: 1,
          commandId: null,
          event: { type: "thread.deleted", threadId: parentThreadId },
        } as unknown as OrchestrationV2StoredEvent);
        yield* TestClock.adjust("1 minute");
        const rows = yield* sql<{ status: string; payload_json: string }>`
          SELECT status, payload_json FROM orchestration_v2_effect_outbox`;
        assert.deepEqual(
          rows.map(({ status }) => status),
          ["cancelled"],
        );
        for (const { payload_json } of rows) {
          assert.notInclude(payload_json.toLowerCase(), "progress.");
          assert.notInclude(payload_json, "sol-moe");
        }
      }).pipe(
        Effect.provide(
          harness.layer.pipe(
            Layer.provideMerge(EffectOutbox.layer),
            Layer.provideMerge(SqlitePersistence.layerFromPath(`${dir}/state.sqlite`)),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("delivers a held note whose first command was refused for good", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, refuseNext, accepted, sent, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.sendToThread(childScope, { threadId: parentThreadId, message: "Refused." });
        // The lead was archived between the look at it and the send, and came back since.
        yield* Ref.set(refuseNext, true);
        yield* TestClock.adjust("3 minutes");
        assert.equal((yield* Queue.take(accepted)).text, "Refused.");
        yield* TestClock.adjust("10 minutes");
        assert.lengthOf(yield* Ref.get(sent), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps delivering held notes after a send that crashed", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, sendGate, accepted, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.sendToThread(childScope, { threadId: parentThreadId, message: "Crashed." });
        yield* Ref.set(sendGate, Effect.die("broken once"));
        yield* TestClock.adjust("2 minutes");
        yield* Ref.set(sendGate, Effect.void);
        yield* TestClock.adjust("1 minute");
        assert.equal((yield* Queue.take(accepted)).text, "Crashed.");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a full held batch does not evict an accepted note", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, accepted } = yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const updates = ["first", "second", "third"].map((label) => label + "x".repeat(7000));
        for (const message of updates) {
          yield* service.sendToThread(childScope, { threadId: parentThreadId, message });
        }
        yield* TestClock.adjust("2 minutes");
        const batch = yield* Queue.take(accepted);
        assert.include(batch.text, updates[0]!);
        assert.include(batch.text, updates[1]!);
        assert.equal((yield* Queue.take(accepted)).text, updates[2]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("wakes a parent still idle two minutes after the first held update", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, sent, layer } = yield* makeHeldParentHarness;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Harness definitions ready for core.",
          clientRequestId: "held-update-ready",
        });
        assert.equal(result.delivery, "held");
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });

        yield* TestClock.adjust("119 seconds");
        yield* Effect.repeat(Effect.yieldNow, { times: 20 });
        assert.deepEqual(yield* Ref.get(sent), []);

        yield* TestClock.adjust("1 second");
        yield* Effect.repeat(Ref.get(sent).pipe(Effect.map((inputs) => inputs.length)), {
          until: (count) => count === 1,
        });
        const delivery = (yield* Ref.get(sent))[0]!;
        assert.equal(delivery.threadId, parentThreadId);
        assert.equal(delivery.mode, "auto");
        assert.equal(delivery.text, "Harness definitions ready for core.");
        if (process.env.T3_AGENT_QUALITY_DIR)
          yield* Effect.promise(() =>
            writeAgentQualityArtifact("app-message-idle-wake", volume(byteCount(delivery.text))),
          );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("batches progress past the idle deadline until a quota-limited parent resumes", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, parentResetAt, events, attempts, accepted, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const update = (message: string) =>
          service.sendToThread(childScope, {
            threadId: parentThreadId,
            message,
            clientRequestId: message,
          });
        yield* update("first");
        // The parent can hit its limit after accepting the note but before the idle wake.
        yield* Ref.set(
          parentResetAt,
          DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 5 })),
        );
        yield* TestClock.adjust("3 minutes");
        assert.equal(yield* Queue.size(attempts), 0);
        yield* update("second");
        yield* TestClock.adjust("3 minutes");
        assert.equal(yield* Queue.size(attempts), 0);

        yield* Ref.set(parentResetAt, null);
        yield* Queue.offer(events, {
          sequence: 1,
          commandId: null,
          event: {
            type: "provider-turn.updated",
            threadId: parentThreadId,
            payload: { status: "running" },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const batch = yield* Queue.take(accepted);
        assert.include(batch.text, "first");
        assert.include(batch.text, "second");
        yield* TestClock.adjust("5 hours");
        assert.equal(yield* Queue.size(attempts), 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("lets the idle wake through after the parent's quota reset", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, parentResetAt, accepted, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* Ref.set(
          parentResetAt,
          DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
        );
        yield* service.sendToThread(childScope, { threadId: parentThreadId, message: "progress" });
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* Queue.take(accepted)).text, "progress");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not redeliver one member of an accepted batch on a client retry", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, accepted, sent, layer } = yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (message: string, scope = childScope) =>
          service.sendToThread(scope, {
            threadId: parentThreadId,
            clientRequestId: message,
            message,
          });
        yield* send("first");
        yield* send("second");
        yield* TestClock.adjust("2 minutes");
        const batch = yield* Queue.take(accepted);
        assert.include(batch.text, "first");
        assert.include(batch.text, "second");
        // Retries may arrive with a fresh value-equal scope for the same requestNamespace.
        const replay = yield* send("first", { ...childScope, thread: { ...childScope.thread! } });
        assert.include(replay.notice ?? "", "Already sent");
        assert.notInclude(replay.notice ?? "", "within 2m");
        yield* TestClock.adjust("2 minutes");
        const distinct = new Set((yield* Ref.get(sent)).map((delivery) => delivery.commandId));
        assert.equal(distinct.size, 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("queues an accepted held update if the parent opens a question before delivery", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, parentAsking, accepted, attempts, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const held = yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Reviewed.",
          clientRequestId: "held-question",
        });
        assert.equal(held.delivery, "held");
        yield* Ref.set(parentAsking, true);
        yield* TestClock.adjust("2 minutes");
        const first = yield* Queue.take(attempts);
        const queued = yield* Queue.take(accepted);
        assert.equal(first.mode, "auto");
        assert.equal(queued.commandId, first.commandId);
        assert.equal(queued.messageId, first.messageId);
        assert.equal(queued.mode, "queue");
        const refused = yield* service
          .sendToThread(childScope, {
            threadId: parentThreadId,
            mode: "steer",
            message: "Further detail.",
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "thread_not_sendable");
        assert.include(refused.message, "question:held");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("retries the same held batch and keeps updates arriving before acceptance", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, events, failedSends, attempts, accepted, layer } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* Ref.set(failedSends, 1);
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "First update",
          clientRequestId: "fake-first",
        });
        const event = {
          sequence: 1,
          commandId: null,
          event: {
            type: "provider-turn.updated",
            threadId: parentThreadId,
            payload: { status: "running" },
          },
        } as unknown as OrchestrationV2StoredEvent;
        yield* Queue.offer(events, event);
        const failed = yield* Queue.take(attempts);
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Later update",
          clientRequestId: "fake-later",
        });
        yield* TestClock.adjust("5 seconds");
        const retried = yield* Queue.take(accepted);
        assert.equal(retried.messageId, failed.messageId);
        assert.equal(retried.commandId, failed.commandId);
        assert.equal(retried.text, "First update");
        yield* Queue.offer(events, event);
        const later = yield* Queue.take(accepted);
        assert.equal(later.text, "Later update");
        assert.notEqual(later.messageId, failed.messageId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["archived", "deleted", "disabled"] as const)(
    "stops retrying held subagent updates when the parent thread is %s",
    (state) =>
      Effect.gen(function* () {
        const { parentThreadId, childScope, sendError, attempts, layer } =
          yield* makeHeldParentHarness;
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Progress note.",
            clientRequestId: `held-permanent-${state}`,
          });
          yield* Ref.set(
            sendError,
            state === "archived"
              ? new ThreadManagementService.ThreadManagementThreadArchivedError({
                  threadId: parentThreadId,
                })
              : state === "deleted"
                ? new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId: ProjectId.make("project:mcp-held"),
                    threadId: parentThreadId,
                  })
                : new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId: ProjectId.make("project:mcp-held"),
                    instanceId: ProviderInstanceId.make("codex"),
                  }),
          );
          yield* TestClock.adjust("2 minutes");
          yield* Queue.take(attempts);
          yield* TestClock.adjust("3 minutes");
          assert.equal(yield* Queue.size(attempts), 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("sends a steer as a new turn when the chat's turn already ended", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, sent, layer } = yield* makeHeldParentHarness;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Use the second fixture instead.",
          mode: "steer",
          clientRequestId: "steer-after-end",
        });
        assert.equal(result.runId, RunId.make("run:mcp-held-parent"));
        assert.deepEqual(
          (yield* Ref.get(sent)).map((input) => [input.mode, input.text]),
          [["auto", "Use the second fixture instead."]],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a second message under a used clientRequestId says it was not sent", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, sent, layer } = yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (message: string, mode: "auto" | "queue") =>
          service.sendToThread(childScope, {
            threadId: parentThreadId,
            message,
            mode,
            clientRequestId: `progress-${mode}`,
          });
        for (const mode of ["auto", "queue"] as const) {
          const { delivery } = yield* send("Half done.", mode);
          assert.equal((yield* send("Half done.", mode)).delivery, delivery);
          assert.include(
            (yield* send("All done.", mode).pipe(Effect.flip)).message,
            "this one was not sent",
          );
        }
        assert.notInclude(
          (yield* Ref.get(sent)).map((input) => input.text),
          "All done.",
        );
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("compares the original update on retry even when only its tail fits", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, accepted, layer } = yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const send = (prefix: string) =>
          service.sendToThread(childScope, {
            threadId: parentThreadId,
            clientRequestId: "long-update",
            message: prefix + "x".repeat(9_000),
          });
        const first = yield* send("first");
        assert.include(first.notice ?? "", "Only the end");
        assert.deepEqual(yield* send("first"), first);
        assert.equal((yield* send("changed").pipe(Effect.flip)).code, "invalid_request");
        yield* TestClock.adjust("2 minutes");
        assert.include((yield* Queue.take(accepted)).text, "Earlier text omitted");
        assert.deepEqual(yield* send("first"), {
          ...first,
          notice: "Already sent from held updates. Only the end fit.",
        });
        assert.equal((yield* send("changed").pipe(Effect.flip)).code, "invalid_request");
      }).pipe(Effect.provide(layer));
    }),
  );
  it.effect("records a receipt for a local subagent note steered directly into its parent", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, parentRunning, sent, layer } =
        yield* makeHeldParentHarness;

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* Ref.set(parentRunning, true);
        const input = {
          threadId: parentThreadId,
          message: "Direct progress.",
          clientRequestId: "direct-steer-note",
        } as const;
        const first = yield* service.sendToThread(childScope, input);
        assert.notEqual(first.delivery, "held");
        assert.equal((yield* Ref.get(sent)).length, 1);

        yield* Ref.set(parentRunning, false);
        const retry = yield* service.sendToThread(childScope, input);
        assert.equal(retry.delivery, first.delivery);
        assert.equal(retry.runId, first.runId);
        assert.isNull(retry.status);
        assert.include(retry.notice ?? "", "Already sent");
        yield* TestClock.adjust("2 minutes");
        yield* Effect.repeat(Effect.yieldNow, { times: 50 });
        assert.deepEqual(
          (yield* Ref.get(sent)).map((delivery) => delivery.text),
          ["Direct progress."],
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("refuses a concurrent held call that reuses clientRequestId with different words", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, layer, intakeGate } = yield* makeHeldParentHarness;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(layer),
      );
      const gate = yield* Deferred.make<void>();
      const entered = yield* Queue.unbounded<void>();
      yield* Ref.set(
        intakeGate,
        Queue.offer(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
      );
      const first = yield* service
        .sendToThread(childScope, {
          threadId: parentThreadId,
          message: "First held words",
          clientRequestId: "concurrent-key",
        })
        .pipe(Effect.forkScoped);
      yield* Queue.take(entered);
      const second = yield* service
        .sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Different held words",
          clientRequestId: "concurrent-key",
        })
        .pipe(Effect.result, Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(gate, undefined);
      const firstResult = yield* Fiber.join(first);
      const secondResult = yield* Fiber.join(second);
      assert.equal(firstResult.delivery, "held");
      assert.equal(secondResult._tag, "Failure");
      if (secondResult._tag === "Failure") {
        assert.equal(secondResult.failure.code, "invalid_request");
      }
    }),
  );

  it.effect(
    "never double-sends when a retry arrives after the parent goes idle while the first direct send is still in flight",
    () =>
      Effect.gen(function* () {
        const {
          parentThreadId,
          childScope,
          parentRunning,
          sent,
          layer,
          sendGate,
          attempts,
          accepted,
        } = yield* makeHeldParentHarness;
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const gate = yield* Deferred.make<void>();
          yield* Ref.set(parentRunning, true);
          yield* Ref.set(sendGate, Deferred.await(gate));
          const first = yield* service
            .sendToThread(childScope, {
              threadId: parentThreadId,
              message: "In-flight update",
              clientRequestId: "inflight-key",
            })
            .pipe(Effect.forkScoped);
          yield* Queue.take(attempts);
          // Parent finishes its turn while the first send is still in flight.
          yield* Ref.set(parentRunning, false);
          const retry = yield* service
            .sendToThread(childScope, {
              threadId: parentThreadId,
              message: "In-flight update",
              clientRequestId: "inflight-key",
            })
            .pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* Deferred.succeed(gate, undefined);
          yield* Ref.set(sendGate, Effect.void);
          const firstResult = yield* Fiber.join(first);
          const retryResult = yield* Fiber.join(retry);
          assert.equal(retryResult.delivery, firstResult.delivery);
          yield* Queue.take(accepted);
          // A later held note must not batch a duplicate of the first message.
          yield* service.sendToThread(childScope, {
            threadId: parentThreadId,
            message: "Later note",
            clientRequestId: "later-key",
          });
          yield* TestClock.adjust("2 minutes");
          yield* Queue.take(accepted);
          assert.deepEqual(
            (yield* Ref.get(sent)).map((item) => item.text),
            ["In-flight update", "Later note"],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("refuses reusing a held or batched clientRequestId on another target thread", () =>
    Effect.gen(function* () {
      const { parentThreadId, childThreadId, childScope, layer, sent, accepted } =
        yield* makeHeldParentHarness;
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Held for parentThreadId.
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Note A",
          clientRequestId: "cross-thread-held",
        });
        // Reusing the same key for another thread while held must fail.
        const whileHeld = yield* service
          .sendToThread(childScope, {
            threadId: childThreadId,
            message: "Note B",
            clientRequestId: "cross-thread-held",
          })
          .pipe(Effect.flip);
        assert.equal(whileHeld.code, "invalid_request");

        // Batch-deliver with a second note so the key is recorded in acceptedHeldByNamespace.
        yield* service.sendToThread(childScope, {
          threadId: parentThreadId,
          message: "Note C",
          clientRequestId: "cross-thread-second",
        });
        yield* TestClock.adjust("2 minutes");
        yield* Queue.take(accepted);
        assert.lengthOf(yield* Ref.get(sent), 1);

        // Reusing the delivered batched key for another thread must also fail.
        const afterBatch = yield* service
          .sendToThread(childScope, {
            threadId: childThreadId,
            message: "Note D",
            clientRequestId: "cross-thread-held",
          })
          .pipe(Effect.flip);
        assert.equal(afterBatch.code, "invalid_request");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a restarted service never batches a delivered local note with a new update", () =>
    Effect.gen(function* () {
      const { parentThreadId, childScope, parentRunning, sent, layer } =
        yield* makeHeldParentHarness;
      const send = (message: string) =>
        OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((service) =>
            service.sendToThread(childScope, {
              threadId: parentThreadId,
              message,
              clientRequestId: message,
            }),
          ),
        );
      yield* Ref.set(parentRunning, true);
      const first = yield* send("first").pipe(Effect.provide(layer));
      yield* Ref.set(parentRunning, false);
      yield* Effect.gen(function* () {
        const replay = yield* send("first");
        yield* send("second");
        yield* TestClock.adjust("2 minutes");
        assert.deepEqual(
          (yield* Ref.get(sent)).map((item) => item.text),
          ["first", "second"],
        );
        assert.equal(replay.delivery, first.delivery);
        assert.equal(replay.runId, first.runId);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reports a child run the provider has not started yet as starting", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-starting-parent");
      const childThreadId = ThreadId.make("thread:mcp-starting-child");
      const childRunId = RunId.make("run:mcp-starting-child");
      const taskId = NodeId.make("node:mcp-starting-task");
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: null,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let providerStarted = false;
      const childProjection = () =>
        ({
          thread: { id: childThreadId, title: "Child task" },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: providerStarted ? "running" : "starting",
              startedAt: providerStarted ? DateTime.makeUnsafe("2026-10-24T10:00:00Z") : null,
              delegatedTaskId: taskId,
            },
          ],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [{ status: "not_loaded", pendingBackgroundTasks: [] }],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection()),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-starting"),
        requestNamespace: "provider-session:mcp-starting",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-starting",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service.taskStatus(scope, taskId);
        assert.equal(waiting.status, "starting");
        assert.equal(waiting.workState, "working");
        assert.equal(waiting.childRunId, childRunId);
        providerStarted = true;
        const started = yield* service.taskStatus(scope, taskId);
        assert.equal(started.status, "running");
        assert.equal(started.workState, "working");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("retries terminal acknowledgement with a fresh command id", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-ack-parent");
      const childThreadId = ThreadId.make("thread:mcp-ack-child");
      const childRunId = RunId.make("run:mcp-ack-child");
      const taskId = NodeId.make("node:mcp-ack-task");
      const acknowledgementCommandIds = yield* Ref.make<ReadonlyArray<string>>([]);
      const acknowledgementAttempts = yield* Ref.make(0);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: "terminal result",
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [
          {
            id: childRunId,
            userMessageId: MessageId.make("message:mcp-ack-prompt"),
            ordinal: 1,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:10:00Z"),
          },
          {
            id: RunId.make("run:mcp-ack-continuation"),
            ordinal: 2,
            status: "failed",
            startedAt: DateTime.makeUnsafe("2026-10-03T10:02:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
        ],
        contextTransfers: [],
        messages: [
          {
            id: MessageId.make("message:mcp-ack-monitor-steer"),
            runId: childRunId,
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Output" },
          },
        ],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let hasNestedWork = true;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? hasNestedWork
                  ? {
                      ...parentProjection,
                      subagents: parentProjection.subagents.map((task) => ({
                        ...task,
                        result: null,
                        status: "running" as const,
                      })),
                    }
                  : parentProjection
                : hasNestedWork
                  ? {
                      ...childProjection,
                      subagents: [
                        { ...parentProjection.subagents[0]!, status: "running" as const },
                      ],
                    }
                  : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(acknowledgementCommandIds, (commandIds) => [
              ...commandIds,
              String(command.commandId),
            ]).pipe(
              Effect.andThen(Ref.updateAndGet(acknowledgementAttempts, (count) => count + 1)),
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(new Error("simulated acknowledgement failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-ack"),
        requestNamespace: "provider-session:mcp-ack",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-ack",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const pending = yield* service.taskStatus(scope, taskId);
        if (process.env.T3_AGENT_QUALITY_DIR)
          yield* Effect.promise(() =>
            writeAgentQualityArtifact(
              "mcp-result-task-status-running",
              volume(byteCount(JSON.stringify(pending))),
            ),
          );
        assert.equal(pending.status, "running");
        assert.equal(pending.workState, "waiting_for_children");
        assert.isUndefined(pending.summary);
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        hasNestedWork = false;
        const inspected = yield* service.taskStatus(scope, taskId, undefined, {
          acknowledge: false,
        });
        assert.equal(inspected.status, "completed");
        assert.equal(yield* Ref.get(acknowledgementAttempts), 0);
        const error = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(error.code, "orchestration_error");

        const result = yield* service.taskStatus(scope, taskId);
        assert.equal(result.status, "completed");
        if (process.env.T3_AGENT_QUALITY_DIR)
          yield* Effect.promise(() =>
            writeAgentQualityArtifact(
              "mcp-result-task-status-completed",
              volume(byteCount(JSON.stringify(result))),
            ),
          );
        assert.equal(result.summary, "terminal result");
        // Left out because it is the task's own run.
        assert.isUndefined(result.latestTerminalRunId);
        assert.equal(result.latestTerminalStatus, "completed");
        const commandIds = yield* Ref.get(acknowledgementCommandIds);
        assert.equal(commandIds.length, 2);
        assert.notEqual(commandIds[0], commandIds[1]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("reports a restart-cut child as working until its continuation settles", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-restart-parent");
      const childThreadId = ThreadId.make("thread:mcp-restart-child");
      const taskId = NodeId.make("node:mcp-restart-task");
      const dispatched = yield* Ref.make(0);
      let awaitsRestart = true;
      let readFails = true;
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      let childProjection = {
        thread: { id: childThreadId },
        runs: [
          {
            id: RunId.make("run:mcp-restart-child"),
            ordinal: 1,
            status: "cancelled",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-10-03T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00Z"),
          },
          // An unrelated later run cannot supply this follow-up's result.
          { id: RunId.make("run:mcp-restart-later"), ordinal: 2, status: "running" },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          recoverDelegatedTask: () => Effect.void,
          delegatedTaskResultPending: () =>
            readFails
              ? Effect.fail(new OrchestratorProjectionError({ threadId: childThreadId }))
              : Effect.succeed(awaitsRestart),
          dispatch: () => Ref.update(dispatched, (count) => count + 1).pipe(Effect.as({} as never)),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-restart"),
        requestNamespace: "provider-session:mcp-restart",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-restart",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const failed = yield* service.taskStatus(scope, taskId).pipe(Effect.flip);
        assert.equal(failed.code, "orchestration_error");
        assert.equal(yield* Ref.get(dispatched), 0);
        readFails = false;
        const held = yield* service.taskStatus(scope, taskId);
        assert.equal(held.status, "running");
        assert.equal(held.workState, "working");
        assert.isUndefined(held.summary);
        // The cut run has no outcome while its continuation is pending.
        assert.isNotOk(held.latestTerminalRunId);
        assert.isNotOk(held.latestTerminalStatus);
        // Acknowledging the cut run would suppress the real result's wake.
        assert.equal(yield* Ref.get(dispatched), 0);
        awaitsRestart = false;
        const settled = yield* service.taskStatus(scope, taskId);
        assert.equal(settled.status, "cancelled");
        assert.equal(yield* Ref.get(dispatched), 1);
        childProjection = {
          ...childProjection,
          runs: [
            childProjection.runs[0]!,
            {
              ...childProjection.runs[1]!,
              status: "completed",
              restartContinuationOfRunId: childProjection.runs[0]!.id,
            },
          ],
          messages: [
            {
              id: MessageId.make("message:recovered"),
              role: "assistant",
              runId: childProjection.runs[1]!.id,
              text: "Recovered result",
              streaming: false,
              createdAt: DateTime.makeUnsafe(1),
              updatedAt: DateTime.makeUnsafe(1),
            } as unknown as OrchestrationV2ThreadProjection["messages"][number],
          ],
        };
        const recovered = yield* service.taskStatus(scope, taskId);
        assert.equal(recovered.summary, "Recovered result");
        assert.equal(recovered.latestTerminalRunId, childProjection.runs[1]!.id);
        assert.equal(recovered.latestTerminalStatus, "completed");
        assert.isUndefined(recovered.latestTerminalSummary);
        // Nor has a failed try that is being repeated.
        const cut = childProjection.runs[0]!;
        const failedTry = (status: "scheduled" | "started") => ({
          ...cut,
          status: "failed" as const,
          automaticProviderRetry: { attempt: 1, status, scheduledAt: null },
        });
        childProjection = { ...childProjection, runs: [failedTry("scheduled")], messages: [] };
        const scheduled = yield* service.taskStatus(scope, taskId);
        assert.equal(scheduled.status, "running");
        assert.isNotOk(scheduled.latestTerminalStatus);
        const offline = failedTry("scheduled");
        childProjection = {
          ...childProjection,
          runs: [
            {
              ...offline,
              automaticProviderRetry: {
                ...offline.automaticProviderRetry,
                networkDeadline: "2026-10-03T12:05:00Z",
                scheduledAt: "2026-10-03T10:05:05Z",
              },
            },
          ],
        };
        const waiting = yield* service.taskStatus(scope, taskId);
        assert.equal(waiting.status, "running");
        assert.equal(waiting.notice, "Waiting for internet");
        assert.isUndefined(waiting.failure);
        assert.isUndefined(waiting.summary);
        assert.isUndefined(waiting.latestTerminalStatus);
        childProjection = {
          ...childProjection,
          runs: [
            failedTry("started"),
            {
              ...cut,
              id: RunId.make("run:mcp-restart-retry"),
              ordinal: 2,
              status: "running",
              completedAt: null,
              providerRetryContinuationOfRunId: cut.id,
            },
          ],
        };
        const retrying = yield* service.taskStatus(scope, taskId);
        assert.equal(retrying.status, "running");
        assert.isNotOk(retrying.latestTerminalStatus);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("task_status keeps the report but drops a closed question after a wake reply", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-wake-reply-parent");
      const childThreadId = ThreadId.make("thread:mcp-wake-reply-child");
      const taskId = NodeId.make("node:mcp-wake-reply-task");
      const reportRunId = RunId.make("run:mcp-wake-reply-report");
      const wakeRunId = RunId.make("run:mcp-wake-reply-wake");
      const wakeMessageId = MessageId.make("message:mcp-wake-reply-wake");
      const report = "Report: ".padEnd(300, "x");
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const assistant = (runId: RunId, text: string, at: number) =>
        ({
          id: MessageId.make(`message:${runId}:reply`),
          role: "assistant",
          runId,
          text,
          streaming: false,
          createdAt: DateTime.makeUnsafe(at),
          updatedAt: DateTime.makeUnsafe(at),
        }) as unknown as OrchestrationV2ThreadProjection["messages"][number];
      const childProjection = {
        thread: { id: childThreadId },
        runs: [
          {
            id: reportRunId,
            userMessageId: MessageId.make("message:mcp-wake-reply-prompt"),
            ordinal: 1,
            status: "completed",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-11-28T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
          },
          {
            id: wakeRunId,
            userMessageId: wakeMessageId,
            ordinal: 2,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-11-28T10:30:00Z"),
            completedAt: DateTime.makeUnsafe("2026-11-28T10:31:00Z"),
          },
        ],
        contextTransfers: [],
        messages: [
          {
            id: wakeMessageId,
            role: "user",
            runId: wakeRunId,
            text: "Monitor ended",
            notification: { source: { kind: "monitor" }, outcome: "unknown", summary: "Gate" },
            createdAt: DateTime.makeUnsafe(3),
            updatedAt: DateTime.makeUnsafe(3),
          },
          assistant(reportRunId, report, 1),
          assistant(wakeRunId, "Nothing to add.", 4),
        ],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("request:late-question"),
            nodeId: NodeId.make("node:late-question"),
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      let closed = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          // Honours the filters, so the result can only use records it asked for.
          getThreadRecords: (threadId, _records, options) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection
                : {
                    ...childProjection,
                    runtimeRequests: closed ? [] : childProjection.runtimeRequests,
                    messages: childProjection.messages.filter(
                      (message) =>
                        (options?.messageRoles === undefined ||
                          options.messageRoles.includes(message.role)) &&
                        (options?.messageRunIds === undefined ||
                          (message.runId !== null &&
                            options.messageRunIds.includes(message.runId))),
                    ),
                  },
            ),
          recoverDelegatedTask: () =>
            Effect.sync(() => {
              closed = true;
            }),
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-wake-reply"),
        requestNamespace: "provider-session:mcp-wake-reply",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-wake-reply",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const status = yield* service.taskStatus(scope, taskId);
        assert.equal(status.status, "completed");
        assert.equal(status.summary, `Nothing to add.\n\nEarlier reply in this task:\n\n${report}`);
        assert.isTrue(closed);
        assert.isUndefined(status.pendingRequests);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  const settledReport = "Report: ".padEnd(300, "x");
  it.effect.each([
    {
      name: "task_status reads a settled report without opening the child's transcript",
      settledResult: settledReport,
      wakeReply: undefined,
      latestTerminalSummary: undefined,
    },
    {
      name: "review-1 defect: task_status must not emit duplicate latestTerminalSummary or fetch earlier runs when task.result is already settled",
      settledResult: `Nothing to add.\n\nEarlier reply in this task:\n\n${settledReport}`,
      wakeReply: "Nothing to add.",
      latestTerminalSummary: undefined,
    },
    {
      name: "task_status still shows a later wake turn's reply beside a result settled before it",
      settledResult: settledReport,
      wakeReply: "The watch found a new failure in suite B.",
      latestTerminalSummary: "The watch found a new failure in suite B.",
    },
  ])("$name", (scenario) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-review1-parent");
      const childThreadId = ThreadId.make("thread:mcp-review1-child");
      const taskId = NodeId.make("node:mcp-review1-task");
      const reportRunId = RunId.make("run:mcp-review1-report");
      const wakeRunId = RunId.make("run:mcp-review1-wake");
      const wakeMessageId = MessageId.make("message:mcp-review1-wake");
      const report = settledReport;
      const settledResult = scenario.settledResult;
      const queriedAssistantRunIds: Array<ReadonlyArray<RunId>> = [];
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "completed",
            result: settledResult,
            completionDelivery: { state: "delivered" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const assistant = (runId: RunId, text: string, at: number) =>
        ({
          id: MessageId.make(`message:${runId}:reply`),
          role: "assistant",
          runId,
          text,
          streaming: false,
          createdAt: DateTime.makeUnsafe(at),
          updatedAt: DateTime.makeUnsafe(at),
        }) as unknown as OrchestrationV2ThreadProjection["messages"][number];
      const childProjection = {
        thread: { id: childThreadId },
        runs: [
          {
            id: reportRunId,
            userMessageId: MessageId.make("message:mcp-review1-prompt"),
            ordinal: 1,
            status: "completed",
            delegatedTaskId: taskId,
            startedAt: DateTime.makeUnsafe("2026-11-28T10:00:00Z"),
            completedAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
          },
          {
            id: wakeRunId,
            userMessageId: wakeMessageId,
            ordinal: 2,
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-11-28T10:30:00Z"),
            completedAt: DateTime.makeUnsafe("2026-11-28T10:31:00Z"),
          },
        ],
        contextTransfers: [],
        messages: [
          {
            id: wakeMessageId,
            role: "user",
            runId: wakeRunId,
            text: "Monitor ended",
            notification: { source: { kind: "monitor" }, outcome: "unknown", summary: "Gate" },
            createdAt: DateTime.makeUnsafe(3),
            updatedAt: DateTime.makeUnsafe(3),
          },
          assistant(reportRunId, report, 1),
          ...(scenario.wakeReply === undefined
            ? []
            : [assistant(wakeRunId, scenario.wakeReply, 4)]),
        ],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
        turnItems: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const child =
        scenario.wakeReply === undefined
          ? {
              ...childProjection,
              runs: childProjection.runs.filter((run) => run.id !== wakeRunId),
              messages: childProjection.messages.filter((message) => message.runId !== wakeRunId),
            }
          : childProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId, _records, options) =>
            Effect.sync(() => {
              if (
                threadId === childThreadId &&
                options?.messageRoles?.includes("assistant") &&
                options.messageRunIds !== undefined
              ) {
                queriedAssistantRunIds.push(options.messageRunIds);
              }
              return threadId === parentThreadId
                ? parentProjection
                : {
                    ...child,
                    messages: child.messages.filter(
                      (message) =>
                        (options?.messageRoles === undefined ||
                          options.messageRoles.includes(message.role)) &&
                        (options?.messageRunIds === undefined ||
                          (message.runId !== null &&
                            options.messageRunIds.includes(message.runId))),
                    ),
                  };
            }),
          recoverDelegatedTask: () => Effect.void,
          delegatedTaskResultPending: () => Effect.succeed(false),
          dispatch: () => Effect.succeed({} as never),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-review1"),
        requestNamespace: "provider-session:mcp-review1",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-review1",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const status = yield* service.taskStatus(scope, taskId);
        assert.equal(status.summary, settledResult);
        // task.result is already settled: no need to query earlier runs' assistant messages,
        // and terminalRun IS taskResultRun so latestTerminalSummary must not repeat the wake line.
        assert.deepEqual(
          {
            latestTerminalSummary: status.latestTerminalSummary,
            queriedReportRun: queriedAssistantRunIds.some((runIds) => runIds.includes(reportRunId)),
          },
          {
            latestTerminalSummary: scenario.latestTerminalSummary,
            queriedReportRun: false,
          },
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each([
    "wake only",
    "silent wake",
    "plan only",
    "report with plan",
    "clipped plan",
    "plan omitted",
    "clipped report",
    "changed report",
    "changed final reply",
  ] as const)(
    "t3_thread_read acknowledges only a whole task report after a wake (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-review1-ack-parent");
        const childThreadId = ThreadId.make("thread:mcp-review1-ack-child");
        const taskId = NodeId.make("node:mcp-review1-ack-task");
        const reportRunId = RunId.make("run:mcp-review1-ack-report");
        const wakeRunId = RunId.make("run:mcp-review1-ack-wake");
        const wakeMessageId = MessageId.make("message:mcp-review1-ack-wake");
        const wakeReplyMessageId = MessageId.make("message:mcp-review1-ack-wake-reply");
        const wakeReplyItemId = TurnItemId.make("item:mcp-review1-ack-wake-reply");
        const plan =
          scenario === "report with plan" || scenario === "clipped plan"
            ? "# Plan".padEnd(scenario === "clipped plan" ? 1001 : 600, "p")
            : undefined;
        const report =
          scenario === "changed final reply" || scenario === "plan omitted"
            ? ""
            : "Report: ".padEnd(plan ? 600 : 300, "x");
        const fullReport = plan ? `${report}\n\n${plan}` : report;
        const silent =
          plan === undefined &&
          scenario !== "wake only" &&
          scenario !== "changed final reply" &&
          scenario !== "plan omitted";
        const reply = silent ? "" : "Nothing to add.";
        const now = DateTime.makeUnsafe("2026-11-28T10:31:00Z");
        const acknowledgements: NodeId[] = [];
        const parentProjection = {
          thread: {
            id: parentThreadId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: parentThreadId,
            },
          },
          runs: [
            {
              id: RunId.make("run:mcp-review1-ack-parent"),
              ordinal: 1,
              status: "running",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          ],
          contextTransfers: [
            {
              id: ContextTransferId.make("transfer:mcp-review1-ack"),
              type: "subagent_result",
              sourceThreadId: childThreadId,
              targetThreadId: parentThreadId,
              sourcePoint: { runId: wakeRunId, turnItemId: wakeReplyItemId },
            },
          ],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: "completed",
              result: silent
                ? fullReport
                : fullReport
                  ? `${reply}\n\nEarlier reply in this task:\n\n${fullReport}`
                  : reply,
              completionDelivery: { state: "pending", observedByRunId: null },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const childProjection = {
          thread: {
            id: childThreadId,
            title: "Child",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.6-terra",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            archivedAt: null,
            deletedAt: null,
            createdAt: now,
            updatedAt: now,
            forkedFrom: { type: "node", nodeId: taskId },
            lineage: {
              parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: parentThreadId,
            },
          },
          runs: [
            {
              id: reportRunId,
              userMessageId: MessageId.make("message:mcp-review1-ack-prompt"),
              ordinal: 1,
              status: "completed",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.6-terra",
              },
              requestedAt: DateTime.makeUnsafe("2026-11-28T10:00:00Z"),
              startedAt: DateTime.makeUnsafe("2026-11-28T10:00:00Z"),
              completedAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
            },
            {
              id: wakeRunId,
              userMessageId: wakeMessageId,
              ordinal: 2,
              status: "completed",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.6-terra",
              },
              requestedAt: DateTime.makeUnsafe("2026-11-28T10:30:00Z"),
              startedAt: DateTime.makeUnsafe("2026-11-28T10:30:00Z"),
              completedAt: now,
            },
          ],
          contextTransfers: [],
          messages: [
            {
              id: wakeMessageId,
              role: "user",
              runId: wakeRunId,
              text: "Monitor ended",
              notification: { source: { kind: "monitor" }, outcome: "completed", summary: "Gate" },
              createdAt: now,
              updatedAt: now,
            },
            {
              id: MessageId.make("message:mcp-review1-ack-report-reply"),
              role: "assistant",
              runId: reportRunId,
              text: scenario === "plan only" ? "" : report,
              streaming: false,
              createdAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
              updatedAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
            },
            {
              id: wakeReplyMessageId,
              role: "assistant",
              runId: wakeRunId,
              text: reply,
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("item:mcp-review1-ack-report-reply"),
              type: "assistant_message",
              runId: reportRunId,
              ordinal: 1,
              messageId: MessageId.make("message:mcp-review1-ack-report-reply"),
              text: report,
              ...(scenario === "plan only"
                ? {
                    type: "proposed_plan",
                    markdown: report,
                    status: "completed",
                    streaming: false,
                    parentItemId: null,
                  }
                : {}),
              updatedAt: DateTime.makeUnsafe("2026-11-28T10:05:00Z"),
            },
            ...(plan === undefined
              ? []
              : [
                  {
                    id: TurnItemId.make("report-plan"),
                    updatedAt: now,
                    type: "proposed_plan",
                    markdown: plan,
                    status: "completed",
                    streaming: false,
                    parentItemId: null,
                    runId: reportRunId,
                    ordinal: 2,
                  },
                ]),
            {
              id: wakeReplyItemId,
              type: "assistant_message",
              runId: wakeRunId,
              ordinal: plan ? 3 : 2,
              messageId: wakeReplyMessageId,
              text: reply,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            ...(scenario === "plan omitted"
              ? [
                  {
                    id: TurnItemId.make("missing-plan"),
                    type: "proposed_plan",
                    markdown: "# Implement",
                    status: "completed",
                    streaming: false,
                    parentItemId: null,
                    runId: wakeRunId,
                    ordinal: 3,
                  },
                ]
              : []),
          ],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const rows = plan
          ? childProjection.turnItems
          : [childProjection.turnItems[silent ? 0 : 1]!];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadShell: (threadId) =>
              Effect.succeed(
                threadId === childThreadId
                  ? ({
                      id: childThreadId,
                      deletedAt: null,
                      lineage: childProjection.thread.lineage,
                    } as never)
                  : null,
              ),
            getThreadRecords: (threadId, _records, options) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection
                  : {
                      ...childProjection,
                      messages: childProjection.messages.filter(
                        (message) =>
                          (options?.messageRoles === undefined ||
                            options.messageRoles.includes(message.role)) &&
                          (options?.messageRunIds === undefined ||
                            (message.runId !== null &&
                              options.messageRunIds.includes(message.runId))),
                      ),
                      turnItems: childProjection.turnItems.filter(
                        (item) =>
                          options?.turnItemRunIds === undefined ||
                          (item.runId !== null && options.turnItemRunIds.includes(item.runId)),
                      ),
                    },
              ),
            getProjectThreadRecords: () => Effect.succeed(childProjection),
            getTimelinePage: () =>
              Effect.succeed({
                items: rows.map((row, index) => ({
                  position: index + 1,
                  visibility: "local",
                  sourceThreadId: childThreadId,
                  sourceItemId: row.id,
                  item: scenario.startsWith("changed") ? { ...row, text: "Old draft" } : row,
                })),
                totalItems: childProjection.turnItems.length,
                hasMore: rows.length < childProjection.turnItems.length,
              } as never),
            recoverDelegatedTask: () => Effect.void,
            delegatedTaskResultPending: () => Effect.succeed(false),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "delegated_task.completion-delivery.acknowledge")
                  acknowledgements.push(command.taskId);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-review1-ack"),
          requestNamespace: "provider-session:mcp-review1-ack",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-review1-ack",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const page = yield* service.readThread(scope, {
            threadId: childThreadId,
            limit: rows.length,
            ...(plan ? { maxCharsPerItem: 1000 } : {}),
            fromEnd: true,
            ...(scenario === "clipped report" ? { maxCharsPerItem: 200 } : {}),
          });
          if (scenario === "silent wake") assert.equal(page.items[0]?.text, report);
          assert.deepEqual(
            acknowledgements,
            scenario === "silent wake" ||
              scenario === "plan only" ||
              scenario === "report with plan"
              ? [taskId]
              : [],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect.each(["monitor", "nested", "background"] as const)(
    "keeps task_status waiting for %s work",
    (kind) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:mcp-monitor-parent");
        const childThreadId = ThreadId.make("thread:mcp-monitor-child");
        const parentRunId = RunId.make("run:mcp-monitor-parent");
        const taskId = NodeId.make("node:mcp-monitor");
        const now = DateTime.makeUnsafe("2026-10-03T10:00:00Z");
        let open = true;
        const parent = {
          thread: { id: parentThreadId },
          runs: [{ id: parentRunId, status: "completed" }],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              childThreadId,
              runId: parentRunId,
              origin: "app_owned",
              status: "running",
              result: null,
              completionWake: "always",
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const child = {
          thread: { id: childThreadId, forkedFrom: { type: "node", nodeId: taskId } },
          runs: [
            {
              id: RunId.make("run:mcp-monitor"),
              ordinal: 1,
              ...(kind === "monitor" ? {} : { delegatedTaskId: taskId }),
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          ],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [],
          turnItems: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(MonitorService.MonitorService)({
            canDeliver: () => true,
            ownsCwd: () => false,
            hasOpenWork: () => kind === "monitor" && open,
          }),
          layerThreadManagementMock({
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: (input) =>
              input?.eventType === "run.updated"
                ? Stream.fromEffect(
                    Effect.sync(() => {
                      open = false;
                      return {} as never;
                    }),
                  )
                : Stream.never,
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parent
                  : ({
                      ...child,
                      subagents:
                        kind === "nested" && open
                          ? [{ status: "running", runId: child.runs[0]!.id }]
                          : [],
                      providerThreads:
                        kind === "background" && open
                          ? [
                              {
                                pendingBackgroundTasks: [
                                  { taskId: "background", kind: "background_task" },
                                ],
                              },
                            ]
                          : [],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            recoverDelegatedTask: () => Effect.void,
            delegatedTaskResultPending: () => Effect.succeed(false),
            dispatch: () => Effect.succeed({} as never),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-monitor"),
          requestNamespace: "monitor-test",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "monitor-test",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const waiting = yield* service.taskStatus(scope, taskId);
          assert.equal(waiting.status, "running");
          assert.equal(waiting.workState, "waiting_for_children");
          assert.isUndefined(waiting.summary);
          assert.isUndefined(waiting.notice);
          // A second check with nothing changed points at the wake-up instead.
          const again = yield* service.taskStatus(scope, taskId);
          assert.equal(
            again.notice,
            "Unchanged; you'll be woken when it finishes or asks. Do your own work or end the turn.",
          );
          const finished = yield* service.taskStatus(scope, taskId, 5_000);
          assert.equal(finished.status, "completed");
          assert.isUndefined(finished.notice);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([true, false])(
    "keeps finished task results stable and lists pending questions with legacy spawn transfer %s",
    (withSpawn) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make("thread:recovered-parent");
        const childThreadId = ThreadId.make("thread:recovered-child");
        const originalId = NodeId.make("node:recovered-original");
        const followupId = NodeId.make("node:recovered-followup");
        const now = DateTime.makeUnsafe("2026-10-03T11:00:00Z");
        const originalRunId = RunId.make("run:recovered-original");
        const followupRunId = RunId.make("run:recovered-followup");
        const resultRunId = withSpawn ? RunId.make("run:recovered-continuation") : followupRunId;
        const task = {
          threadId: parentThreadId,
          childThreadId,
          origin: "app_owned",
          status: "completed",
          startedAt: now,
          completionDelivery: { state: "delivered" },
          prompt: "Check the follow-up.",
        };
        const transfer = (sourceRunId: RunId, name: string) => ({
          id: ContextTransferId.make(name),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { runId: sourceRunId },
        });
        const projectId = ProjectId.make("project:recovered");
        const acknowledgements: NodeId[] = [];
        const parent = {
          thread: {
            id: parentThreadId,
            projectId,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: parentThreadId,
            },
          },
          runs: [],
          subagents: [
            { ...task, id: originalId, result: "Original result." },
            { ...task, id: followupId, result: "Follow-up result." },
          ],
          contextTransfers: [
            transfer(originalRunId, "result-original"),
            transfer(resultRunId, "result-followup"),
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const child = {
          thread: {
            ...idleThreadProjection(liveThreadShell(childThreadId)).thread,
            id: childThreadId,
            projectId,
            deletedAt: null,
            lineage: { parentThreadId, relationshipToParent: "subagent" },
            forkedFrom: { type: "node", nodeId: originalId },
          },
          runs: [...new Set([originalRunId, followupRunId, resultRunId])].map((id, index) => ({
            ...(id === resultRunId && id !== followupRunId
              ? { restartContinuationOfRunId: followupRunId }
              : {}),
            id,
            ordinal: index + 1,
            status: "completed",
            modelSelection: liveThreadShell(childThreadId).modelSelection,
            requestedAt: now,
            userMessageId: MessageId.make(`message:${id}`),
            startedAt: now,
            completedAt: DateTime.add(now, { seconds: index }),
          })),
          messages: [
            {
              id: MessageId.make("message:lost-followup"),
              role: "user",
              runId: followupRunId,
              text: task.prompt,
              createdAt: now,
            },
          ],
          contextTransfers: withSpawn
            ? [
                {
                  type: "subagent_spawn",
                  sourceThreadId: parentThreadId,
                  targetThreadId: childThreadId,
                  targetRunId: originalRunId,
                },
              ]
            : [],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [
            // The task result committed, but closing this run's async card is still in flight.
            {
              id: RuntimeRequestId.make("request:closing-question"),
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
            },
            {
              id: RuntimeRequestId.make("request:finished-child-question"),
              kind: "user_input",
              status: "pending",
              responseCapability: withSpawn
                ? {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("session:finished-child"),
                  }
                : { type: "message" },
            },
          ],
          turnItems: [
            {
              type: "user_input_request",
              requestId: RuntimeRequestId.make("request:closing-question"),
              runId: resultRunId,
              questions: [{ header: "Closing" }],
            },
            {
              type: "user_input_request",
              requestId: RuntimeRequestId.make("request:finished-child-question"),
              runId: RunId.make("run:later-question"),
              questions: [{ header: "Choose target" }],
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: (threadId, _fields, filter) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parent
                  : ({
                      ...child,
                      messages: filter?.messageRoles?.includes("assistant")
                        ? filter.messageRunIds?.includes(resultRunId)
                          ? [
                              {
                                id: MessageId.make("message:recovered-result"),
                                role: "assistant",
                                runId: resultRunId,
                                text: "Follow-up result.",
                                updatedAt: now,
                              },
                            ]
                          : []
                        : child.messages,
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
            getThreadShell: () =>
              Effect.succeed(child.thread as unknown as OrchestrationV2ThreadShell),
            getProjectThreadRecords: () => Effect.succeed(child),
            getTimelinePage: () =>
              Effect.succeed({
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: childThreadId,
                    sourceItemId: TurnItemId.make("item:recovered-result"),
                    item: {
                      id: TurnItemId.make("item:recovered-result"),
                      type: "assistant_message",
                      runId: resultRunId,
                      messageId: MessageId.make("message:recovered-result"),
                      text: "Follow-up result.",
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                  {
                    position: 1,
                    visibility: "local",
                    sourceThreadId: childThreadId,
                    sourceItemId: TurnItemId.make("item:legacy-board-note"),
                    item: {
                      id: TurnItemId.make("item:legacy-board-note"),
                      type: "user_message",
                      runId: resultRunId,
                      messageId: MessageId.make("team-board:legacy-note"),
                      text: "A sibling posted on the board.",
                      updatedAt: now,
                    },
                  },
                ],
                totalItems: 2,
                hasMore: false,
              } as never),
            dispatch: (command) =>
              Effect.sync(() => {
                if (command.type === "delegated_task.completion-delivery.acknowledge")
                  acknowledgements.push(command.taskId);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:recovered"),
          requestNamespace: "recovered-test",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "recovered-test",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.taskStatus(scope, followupId);
          assert.equal(result.summary, "Follow-up result.");
          assert.equal(result.status, "completed");
          assert.deepEqual(result.pendingRequests, [
            {
              id: RuntimeRequestId.make("request:finished-child-question"),
              kind: "user_input",
              label: "Choose target",
            },
          ]);
          assert.equal(result.hasPendingQuestion, withSpawn ? true : undefined);
          assert.equal(result.childRunId, followupRunId);
          assert.equal(result.resultContextTransferId, ContextTransferId.make("result-followup"));
          const original = yield* service.taskStatus(scope, originalId);
          assert.equal(original.summary, "Original result.");
          assert.equal(original.childRunId, originalRunId);
          assert.equal(original.resultContextTransferId, ContextTransferId.make("result-original"));
          const unresolved = { ...child, messages: [] };
          assert.isUndefined(
            OrchestratorMcpService.delegatedTaskRun(unresolved, parent.subagents[1]!),
          );
          acknowledgements.length = 0;
          const read = yield* service.readThread(scope, { threadId: childThreadId });
          const boardNote = read.items.find(
            ({ messageId }) => messageId === "team-board:legacy-note",
          );
          assert.equal(boardNote?.type, "notification");
          if (process.env.T3_AGENT_QUALITY_DIR)
            yield* Effect.promise(() =>
              writeAgentQualityArtifact(
                `mcp-result-thread-recovered-${withSpawn}`,
                volume(byteCount(JSON.stringify(read))),
              ),
            );
          assert.deepEqual(acknowledgements, [followupId]);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("does not dispose delivery when a nonterminal task has no active child run", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-child");
      const taskId = NodeId.make("node:mcp-cancel-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          // The child still runs within the parent's modes.
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel"),
        requestNamespace: "provider-session:mcp-cancel",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-unstarted-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("does not dispose delivery when the child stop fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          // The child still runs within the parent's modes.
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.fail(
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: new Error("simulated stop failure"),
                  }) as never,
                ),
              ),
            ),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-failed"),
        requestNamespace: "provider-session:mcp-cancel-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-failed-task" })
          .pipe(Effect.flip);
        assert.equal(error.code, "task_not_cancellable");
        assert.equal(
          error.message,
          `Unable to stop delegated task ${taskId}: simulated stop failure`,
        );
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("returns cancel requested when post-stop disposal fails", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          // The child still runs within the parent's modes.
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId: taskReference(taskId),
          clientRequestId: "cancel-dispose-failed-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.equal(result.taskId, taskReference(taskId));
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["failed", "cancelled"] as const)(
    "cancels a delegated task waiting on an automatic provider retry (%s run)",
    (runStatus) =>
      Effect.gen(function* () {
        const parentThreadId = ThreadId.make(`thread:mcp-cancel-retry-parent:${runStatus}`);
        const childThreadId = ThreadId.make(`thread:mcp-cancel-retry-child:${runStatus}`);
        const childRunId = RunId.make(`run:mcp-cancel-retry-child:${runStatus}`);
        const taskId = NodeId.make(`node:mcp-cancel-retry-task:${runStatus}`);
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const parentProjection = {
          thread: { id: parentThreadId },
          runs: [],
          contextTransfers: [],
          subagents: [
            {
              id: taskId,
              threadId: parentThreadId,
              origin: "app_owned",
              childThreadId,
              driver: "codex",
              model: "gpt-5.6-terra",
              status: "running",
              result: null,
              completionDelivery: { state: "pending" },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        const childProjection = {
          thread: { id: childThreadId },
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status: runStatus,
              automaticProviderRetry: {
                attempt: 1,
                status: "scheduled",
                scheduledAt: "2099-01-01T00:00:00.000Z",
              },
            },
          ],
          contextTransfers: [],
          messages: [],
          subagents: [],
          providerThreads: [],
          runtimeRequests: [],
        } as unknown as OrchestrationV2ThreadProjection;
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
            getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.as({} as never),
              ),
            stopDelegatedTasks: () => Effect.void,
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({ getProviders: Effect.succeed([]) }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:mcp-cancel-retry"),
          requestNamespace: "provider-session:mcp-cancel-retry",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:mcp-cancel-retry",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.cancelTask(scope, {
            taskId: taskReference(taskId),
            clientRequestId: `cancel-retry-task-${runStatus}`,
          });
          assert.equal(result.status, "cancel_requested");
          assert.deepEqual(
            (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
            ["thread.stop", "delegated_task.completion-delivery.dispose"],
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("cancels a delegated task during provider continuation grace", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-continuation-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-continuation-child");
      const childRunId = RunId.make("run:mcp-cancel-continuation-child");
      const taskId = NodeId.make("node:mcp-cancel-continuation-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const parentProjection = {
        thread: { id: parentThreadId },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            status: "running",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [
          {
            id: childRunId,
            ordinal: 1,
            status: "completed",
          },
        ],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          stopDelegatedTasks: () => Effect.void,
          delegatedTaskResultPending: () => Effect.succeed(true),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-continuation"),
        requestNamespace: "provider-session:mcp-cancel-continuation",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-continuation",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.cancelTask(scope, {
          taskId: taskReference(taskId),
          clientRequestId: "cancel-continuation-grace-task",
        });
        assert.equal(result.status, "cancel_requested");
        assert.deepEqual(
          (yield* Ref.get(dispatched)).map((command) => (command as { type: string }).type),
          ["thread.stop", "delegated_task.completion-delivery.dispose"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("refuses to cancel a task whose child now runs above the parent's modes", () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-dispose-failed-child");
      const childRunId = RunId.make("run:mcp-cancel-dispose-failed-child");
      const taskId = NodeId.make("node:mcp-cancel-dispose-failed-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      // The parent runs Supervised in plan mode.
      const parentProjection = {
        thread: { id: parentThreadId, runtimeMode: "approval-required", interactionMode: "plan" },
        runs: [],
        contextTransfers: [],
        subagents: [
          {
            id: taskId,
            threadId: parentThreadId,
            origin: "app_owned",
            childThreadId,
            driver: "codex",
            model: "gpt-5.6-terra",
            result: null,
            completionDelivery: { state: "pending" },
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection;
      const childProjection = {
        thread: { id: childThreadId },
        runs: [{ id: childRunId, status: "running" }],
        contextTransfers: [],
        messages: [],
        subagents: [],
        providerThreads: [],
        runtimeRequests: [],
      } as unknown as OrchestrationV2ThreadProjection;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(threadId === parentThreadId ? parentProjection : childProjection),
          // Its user has since raised the child to full access.
          getThreadShell: (threadId) => Effect.succeed(liveThreadShell(threadId)),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                command.type === "delegated_task.completion-delivery.dispose"
                  ? Effect.fail(new Error("simulated disposal failure") as never)
                  : Effect.succeed({} as never),
              ),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-dispose-failed"),
        requestNamespace: "provider-session:mcp-cancel-dispose-failed",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-dispose-failed",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-above-modes" })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.deepEqual(yield* Ref.get(dispatched), []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  /**
   * A Supervised parent cancels its Supervised child, under which a task
   * now runs at full access. Reports what the cancel did.
   */
  const cancelOverRaisedGrandchild = (child: {
    readonly deleted: boolean;
    /** The grandchild passes the check, and its user raises it before the stop reaches it. */
    readonly raisedDuringStop?: boolean;
  }) =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("thread:mcp-cancel-grandchild-parent");
      const childThreadId = ThreadId.make("thread:mcp-cancel-grandchild-child");
      const grandchildThreadId = ThreadId.make("thread:mcp-cancel-grandchild-grandchild");
      const taskId = NodeId.make("node:mcp-cancel-grandchild-task");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const stoppedBelow = yield* Ref.make(false);
      const appOwnedTask = (id: string, threadId: ThreadId, childId: ThreadId) => ({
        id: NodeId.make(id),
        threadId,
        origin: "app_owned",
        childThreadId: childId,
        driver: "codex",
        model: "gpt-5.6-terra",
        result: null,
        completionDelivery: { state: "pending" },
      });
      // A Supervised parent delegated a Supervised child, which delegated a task of its own.
      const projections = new Map([
        [
          parentThreadId,
          {
            thread: {
              id: parentThreadId,
              runtimeMode: "approval-required",
              interactionMode: "default",
            },
            runs: [],
            contextTransfers: [],
            subagents: [appOwnedTask(taskId, parentThreadId, childThreadId)],
          },
        ],
        [
          childThreadId,
          {
            thread: { id: childThreadId },
            runs: [{ id: RunId.make("run:mcp-cancel-grandchild-child"), status: "running" }],
            contextTransfers: [],
            messages: [],
            subagents: [
              appOwnedTask("node:mcp-cancel-grandchild-below", childThreadId, grandchildThreadId),
            ],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
        [
          grandchildThreadId,
          {
            thread: { id: grandchildThreadId },
            runs: [],
            contextTransfers: [],
            messages: [],
            subagents: [],
            providerThreads: [],
            runtimeRequests: [],
          },
        ],
      ]) as unknown as ReadonlyMap<ThreadId, OrchestrationV2ThreadProjection>;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) => Effect.succeed(projections.get(threadId)!),
          // The child still runs Supervised; its user has since raised the task under it
          // to full access.
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === grandchildThreadId && child.raisedDuringStop !== true
                ? liveThreadShell(threadId)
                : threadId === childThreadId && child.deleted
                  ? null
                  : liveThreadShell(threadId, { runtimeMode: "approval-required" }),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.as({} as never),
            ),
          // Stands in for the orchestrator, which finds the grandchild raised
          // under its lock, when the stop runs under the parent's limit.
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              const limit = yield* DispatchModeLimit;
              if (child.raisedDuringStop === true && limit?.refused !== undefined) {
                const refusal: DispatchModeRefusal = {
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                yield* Ref.set(limit.refused, refusal);
                return yield* new OrchestratorThreadAboveModeLimitError({
                  commandId: CommandId.make("stop-grandchild"),
                  threadId: grandchildThreadId,
                  mode: "runtime",
                  runtimeMode: "full-access",
                  interactionMode: "default",
                });
              }
              yield* Ref.set(stoppedBelow, true);
            }),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({ getProviders: Effect.succeed([]) }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:mcp-cancel-grandchild"),
        requestNamespace: "provider-session:mcp-cancel-grandchild",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:mcp-cancel-grandchild",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };

      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .cancelTask(scope, { taskId, clientRequestId: "cancel-grandchild-above-modes" })
          .pipe(Effect.flip);
        return {
          code: error.code,
          dispatched: yield* Ref.get(dispatched),
          stoppedBelow: yield* Ref.get(stoppedBelow),
        };
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    });

  it.effect("refuses to cancel a task when a task under it now runs above the parent's modes", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: false }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );

  it.effect("reports a task under the child that its user raises while it is being stopped", () =>
    Effect.gen(function* () {
      const outcome = yield* cancelOverRaisedGrandchild({ deleted: false, raisedDuringStop: true });
      assert.equal(outcome.code, "runtime_mode_escalation_denied");
      assert.isFalse(outcome.stoppedBelow);
    }),
  );

  it.effect("checks the tasks under a deleted child before cancelling it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* cancelOverRaisedGrandchild({ deleted: true }), {
        code: "runtime_mode_escalation_denied",
        dispatched: [],
        stoppedBelow: false,
      });
    }),
  );
});

describe("OrchestratorMcpService provider resolution", () => {
  const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
  const childThreadId = ThreadId.make("thread:mcp-providers-child");
  const parentRunId = RunId.make("run:mcp-providers-parent");
  const parentNodeId = NodeId.make("node:mcp-providers-root");
  const taskId = NodeId.make("node:mcp-providers-task");
  const projectId = ProjectId.make("project:mcp-providers");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const antigravityInstanceId = ProviderInstanceId.make("antigravity");

  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:mcp-providers"),
    requestNamespace: "provider-session:mcp-providers",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:mcp-providers",
      providerInstanceId: codexInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };

  const providerSnapshot = (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly model?: string;
    readonly enabled?: boolean;
  }): ServerProvider => ({
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-13T00:00:00.000Z",
    models:
      input.model === undefined
        ? []
        : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  /** A registry whose probes report the same snapshots it already holds. */
  const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
    mockProviderRegistry({
      getProviders: Effect.succeed(providers),
      getProvidersForUsageLimits: () => Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });

  const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Layer.succeed(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
        list: () => Effect.succeed(instanceIds),
        get: (instanceId) =>
          instanceIds.includes(instanceId)
            ? Effect.succeed({
                instanceId,
              } as unknown as ProviderAdapter.ProviderAdapterV2["Service"])
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
      }),
    );

  const parentProjection = (
    subagents: ReadonlyArray<unknown>,
    modelSelection: {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } = { instanceId: codexInstanceId, model: "gpt-5.4" },
  ): OrchestrationV2ThreadProjection =>
    ({
      thread: {
        id: parentThreadId,
        projectId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentThreadId },
        title: "MCP parent",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      },
      runs: [
        {
          id: parentRunId,
          ordinal: 1,
          status: "running",
          rootNodeId: parentNodeId,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
        },
      ],
      contextTransfers: [],
      runtimeRequests: [],
      subagents,
    }) as unknown as OrchestrationV2ThreadProjection;

  const childProjection = {
    thread: { id: childThreadId },
    runs: [],
    contextTransfers: [],
    messages: [],
    subagents: [],
    providerThreads: [],
    runtimeRequests: [],
    turnItems: [],
  } as unknown as OrchestrationV2ThreadProjection;

  it.effect("keeps capabilities byte-identical without an incident and measures one incident", () =>
    Effect.gen(function* () {
      const incident = {
        title: "STATUSPAGE_MARKER_DO_NOT_LEAK",
        since: "2026-11-10T20:35:00.000Z",
        url: "https://status.example/incident",
        impact: "major",
      } as const;
      const baseProvider = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      const dependenciesFor = (providers: ReadonlyArray<ServerProvider>) =>
        Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer(providers),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
      const capabilitiesFor = (providers: ReadonlyArray<ServerProvider>) =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.capabilities(scope, { providerInstanceId: codexInstanceId });
        }).pipe(
          Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependenciesFor(providers)))),
        );
      const bytes = (value: string) => new TextEncoder().encode(value).length;
      const withoutIncident = yield* capabilitiesFor([baseProvider]);
      const baselineJson = JSON.stringify(withoutIncident);
      assert.isFalse(baselineJson.includes('"incident"'));
      assert.isFalse("incident" in withoutIncident.providers[0]!);

      const withIncident = yield* capabilitiesFor([{ ...baseProvider, incident }]);
      const note = withIncident.providers[0]?.incident;
      assert.equal(note, "major incident since Nov 10, 8:35 PM UTC");
      assert.isFalse(JSON.stringify(withIncident).includes("STATUSPAGE_MARKER_DO_NOT_LEAK"));
      const addedBytes = bytes(JSON.stringify(withIncident)) - bytes(baselineJson);
      assert.equal(
        addedBytes,
        bytes(',"incident":') + bytes(JSON.stringify(note)),
        `incident field overhead plus its note (${addedBytes} bytes)`,
      );
      assert.equal(addedBytes, 54);
    }),
  );

  it.effect.each([
    {
      name: "scratch",
      parentPath: "/scratch/2026-11-18-parent",
      childPath: "/scratch/2026-11-18-child",
      branch: null,
    },
    {
      name: "checkout",
      parentPath: "/repo-worktrees/parent",
      childPath: "/repo-worktrees/parent",
      branch: "feature",
    },
  ])("create_threads uses the correct folder for a $name parent", (test) =>
    Effect.gen(function* () {
      const parent = parentProjection([]);
      const parentWithWorkspace = {
        ...parent,
        thread: { ...parent.thread, worktreePath: test.parentPath, branch: test.branch },
      };
      type CreateCommand = Extract<OrchestrationV2ServerCommand, { type: "thread.create" }>;
      const created = new Map<CommandId, CreateCommand>();
      const folderClaims: ThreadId[] = [];
      const child = () => {
        const command = [...created.values()][0]!;
        return {
          ...childProjection,
          thread: { ...parent.thread, ...command, id: command.threadId },
        };
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          folderForThread: ({ threadId, text }) =>
            Effect.sync(() => {
              folderClaims.push(threadId);
              assert.equal(text, "New top-level chat");
              return test.name === "scratch" ? Option.some(test.childPath) : Option.none();
            }),
        }),
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: (id) => Effect.sync(() => created.has(id)),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadEventSequence: () => Effect.succeed(0),
          waitForThreadStartup: () => Effect.succeed({ startup: "still starting" as const }),
          getThreadRecords: (id) =>
            Effect.sync(() => (id === parentThreadId ? parentWithWorkspace : child())),
          getProjectThreadRecords: () => Effect.sync(child),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "thread.create" && !created.has(command.commandId))
                created.set(command.commandId, command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = {
          clientRequestId: "create-workspace",
          threads: [{ title: "New top-level chat" }],
        };
        const first = yield* service.createThreads(scope, input);
        const second = yield* service.createThreads(scope, input);
        const threadId = first.threads[0]?.threadId;
        assert.equal(second.threads[0]?.threadId, threadId);
        assert.equal(created.size, 1);
        assert.equal(child().thread.worktreePath, test.childPath);
        assert.equal(child().thread.branch, test.branch);
        if (test.name === "scratch") assert.deepEqual(folderClaims, [threadId]);
      }).pipe(Effect.provide(layerWithProviderStubs.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each(["saved", "native"])(
    "create_threads skips a hidden %s default when nothing is listed",
    (kind) =>
      Effect.gen(function* () {
        const chosen = { instanceId: codexInstanceId, model: "hidden" };
        const provider = {
          ...providerSnapshot({ ...chosen, driver: ProviderDriverKind.make("codex") }),
          isHarnessDefault: true,
        };
        const launched: string[] = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "thread.create") launched.push(command.modelSelection.model);
                return yield* Effect.fail(
                  new OrchestratorProjectionError({ threadId: childThreadId }),
                );
              }),
          }),
          ServerSettings.layerTest({
            defaultModelSelection: kind === "saved" ? chosen : null,
            providerModelPreferences: {
              [codexInstanceId]: { hiddenModels: [chosen.model], modelOrder: [] },
            },
          }),
          providerRegistryLayer([provider]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(Option.some({ id, defaultModelSelection: null } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))),
        );
        const error = yield* service
          .createThreads(
            {
              ...scope,
              thread: undefined,
              client: { sessionId: "caller", label: "Fixture", access: "full-access" },
            },
            { projectId, threads: [{ title: "New chat" }] },
          )
          .pipe(Effect.flip);
        assert.deepEqual(launched, []);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "no default model");
      }),
  );

  it.effect("create_threads starts nothing when an entry is wrong, and names what it started", () =>
    Effect.gen(function* () {
      const started: string[] = [];
      let first: OrchestrationV2ThreadProjection["messages"][number] | undefined;
      let failAt = Number.POSITIVE_INFINITY;
      let unreadable = false;
      let unreportable = false;
      type CreateCommand = Extract<OrchestrationV2ServerCommand, { type: "thread.create" }>;
      const created = new Map<ThreadId, CreateCommand>();
      const parent = parentProjection([]);
      const chat = (id: ThreadId) => {
        const command = created.get(id)!;
        return { ...childProjection, thread: { ...parent.thread, ...command, id } };
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: (id) =>
            Effect.sync(() => [...created.values()].some((command) => command.commandId === id)),
          getProjectThreadRecords: ({ threadId }) =>
            Effect.sync(() => ({ ...chat(threadId), messages: [first!] })),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadEventSequence: () => Effect.succeed(0),
          waitForThreadStartup: ({ threadId }) =>
            unreadable
              ? Effect.fail(new OrchestratorProjectionError({ threadId }))
              : Effect.succeed({ startup: "started" as const }),
          getThreadRecords: (id) =>
            Effect.sync(() => (id === parentThreadId ? parent : chat(id as ThreadId))),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type === "thread.created.report" && unreportable)
                return yield* Effect.fail(
                  new OrchestratorProjectionError({ threadId: command.threadId }),
                );
              if (command.type === "thread.create") {
                if (created.size + 1 === failAt)
                  return yield* Effect.fail(
                    new OrchestratorProjectionError({ threadId: command.threadId }),
                  );
                created.set(command.threadId, command);
              }
              if (command.type === "message.dispatch") {
                started.push(command.text);
                first = { id: command.messageId, text: command.text } as typeof first;
              }
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const wrong = yield* service
          .createThreads(scope, {
            threads: [
              { prompt: "First." },
              { prompt: "Second.", target: { model: "no-such-model" } },
            ],
          })
          .pipe(Effect.flip);
        assert.include(wrong.message, "no-such-model");
        assert.deepEqual(started, []);
        assert.equal(created.size, 0);

        failAt = 2;
        const cut = yield* service
          .createThreads(scope, { threads: [{ prompt: "First." }, { prompt: "Second." }] })
          .pipe(Effect.flip);
        assert.deepEqual(started, ["First."]);
        assert.include(cut.message, "Unable to create thread 2");
        assert.include(
          cut.message,
          `Already created: ${[...created.keys()].join()}. Don't create it again.`,
        );

        // They run, whatever goes wrong while looking how they start.
        failAt = Number.POSITIVE_INFINITY;
        for (const startup of ["still starting", "started"] as const) {
          unreadable = startup === "still starting";
          unreportable = !unreadable;
          created.clear();
          const { threads } = yield* service.createThreads(scope, {
            threads: [{ prompt: "Third." }],
          });
          assert.deepEqual(
            threads.map((thread) => [thread.threadId, thread.startup]),
            [...created.keys()].map((id) => [id, startup]),
          );
        }

        // A used key brings back its chats, but not for another prompt.
        const create = (prompt: string) =>
          service.createThreads(scope, { clientRequestId: "batch", threads: [{ prompt }] });
        const { threads } = yield* create("Fourth.");
        assert.equal((yield* create("Fourth.")).threads[0]?.threadId, threads[0]?.threadId);
        started.length = 0;
        assert.include(
          (yield* create("Fifth.").pipe(Effect.flip)).message,
          "clientRequestId already created",
        );
        assert.deepEqual(started, []);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  describe("roomier sibling accounts", () => {
    const model = "gpt-5.4";
    const peerId = ProviderInstanceId.make("codex_work");
    const driver = ProviderDriverKind.make("codex");
    const window = {
      id: "weekly_model",
      kind: "weekly",
      label: "Weekly · GPT-5.4",
      usedPercent: 94,
    } as const;
    const usageFailure = {
      kind: "usage_limit",
      message: "Usage limit reached.",
      occurredAt: "2000-01-01T00:00:00.000Z",
      resetAt: "2999-01-01T00:00:00.000Z",
    } as const;
    const account = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
      ...providerSnapshot({ instanceId, driver, model }),
      displayName: instanceId === codexInstanceId ? "Codex" : "Plus-2",
      continuation: { groupKey: "codex:shared-home" },
      usageLimits: { checkedAt: "2026-11-16T12:00:00.000Z", windows: [{ ...window, usedPercent }] },
    });

    const harness = (
      input: {
        from?: Partial<ServerProvider>;
        sibling?: Partial<ServerProvider>;
        currentProviders?: Effect.Effect<ReadonlyArray<ServerProvider>>;
        siblingAdapter?: boolean;
        siblingEnabledForProject?: boolean;
        replay?: boolean;
        failStatus?: boolean;
        failDispatchAfterCommit?: boolean;
        /** The first start was refused, for a reason that has passed since. */
        refusedOnce?: boolean;
        /** The chat's turns, newest first, and the subagents they started before a restart. */
        beforeRestart?: {
          readonly runs: ReadonlyArray<Partial<OrchestrationV2Run>>;
          readonly started: ReadonlyArray<{ readonly command: string; readonly runId: RunId }>;
          readonly refused?: string;
        };
        failedChild?: {
          task: { readonly childThreadId: ThreadId; readonly [key: string]: unknown };
          runs: OrchestrationV2ThreadProjection["runs"];
          turnItems: OrchestrationV2ThreadProjection["turnItems"];
        };
        extraSibling?: boolean;
        balanceAccounts?: boolean;
        parentSelection?: ModelSelection;
        settings?: Parameters<typeof ServerSettings.layerTest>[0];
        settingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>;
      } = {},
    ) => {
      const from = { ...account(codexInstanceId, 94), ...input.from };
      const sibling = { ...account(peerId, 4), ...input.sibling };
      const thirdId = ProviderInstanceId.make("codex_home");
      const providers = [from, sibling, ...(input.extraSibling ? [account(thirdId, 5)] : [])];
      const commands: OrchestrationV2ServerCommand[] = [];
      const selection = input.parentSelection ?? {
        instanceId: codexInstanceId,
        model,
        options: [{ id: "fastMode", value: true }],
      };
      let task: unknown;
      let refused: CommandId | undefined;
      const acceptedReceipts = new Set<CommandId>();
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        input.currentProviders
          ? mockProviderRegistry({ getProviders: input.currentProviders })
          : providerRegistryLayer(providers),
        adapterRegistryLayer(
          providers
            .filter((p) => p.instanceId !== peerId || input.siblingAdapter !== false)
            .map((p) => p.instanceId),
        ),
        input.settingsLayer ??
          ServerSettings.layerTest({
            providerInstances: Object.fromEntries(
              providers.map((provider) => [
                provider.instanceId,
                { driver: provider.driver, enabled: true, config: {} },
              ]),
            ),
            balanceAccounts: input.balanceAccounts ?? true,
            ...input.settings,
          }),
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: (id, options) =>
            Effect.sync(() => {
              if (acceptedReceipts.has(id)) return true;
              if (input.beforeRestart?.refused === id) return options?.acceptedOnly !== true;
              if (input.beforeRestart?.started.some(({ command }) => command === id)) return true;
              refused ??= id;
              return input.refusedOnce === true
                ? id === refused && options?.acceptedOnly !== true
                : (input.replay ?? false);
            }),
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== peerId || input.siblingEnabledForProject !== false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadEventSequence: () => Effect.succeed(0),
          // Nothing steers this caller while it waits.
          getThreadShell: () => Effect.succeed(null),
          waitForThreadStartup: () => Effect.succeed({ startup: "started" as const }),
          ...(input.beforeRestart === undefined
            ? {}
            : {
                getOwnSubagentIds: () =>
                  Effect.succeed([
                    ...input.beforeRestart!.started.map(({ command, runId }) => ({
                      id: NodeId.make(`node:delegated-task:${encodeURIComponent(command)}`),
                      childThreadId,
                      runId,
                    })),
                    ...(task === undefined
                      ? []
                      : [{ id: taskId, childThreadId, runId: parentRunId }]),
                  ]),
              }),
          ...(input.failStatus
            ? {
                getOwnSubagentIds: () =>
                  Effect.fail(new OrchestratorProjectionError({ threadId: parentThreadId })),
              }
            : {}),
          getThreadRecords: (id, _fields, filter) =>
            Effect.succeed(
              id === parentThreadId
                ? {
                    ...parentProjection(
                      [
                        ...(task ? [task] : []),
                        ...(input.failedChild ? [input.failedChild.task] : []),
                      ],
                      selection,
                    ),
                    ...(input.beforeRestart === undefined
                      ? {}
                      : {
                          runs: input.beforeRestart.runs.flatMap((run, index) =>
                            filter?.runIds?.includes(run.id!) ||
                            (filter?.activeRunsOnly && index === 0)
                              ? [
                                  {
                                    ...parentProjection([], selection).runs[0]!,
                                    ordinal: 10 - index,
                                    ...run,
                                  },
                                ]
                              : [],
                          ),
                        }),
                  }
                : {
                    ...childProjection,
                    ...(input.failedChild && id === input.failedChild.task.childThreadId
                      ? { runs: input.failedChild.runs, turnItems: input.failedChild.turnItems }
                      : {}),
                    thread: { ...parentProjection([], selection).thread, id },
                  },
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              commands.push(command);
              if (command.type !== "delegated_task.request")
                return { sequence: 1, storedEvents: [] } as never;
              if (input.failDispatchAfterCommit) {
                acceptedReceipts.add(command.commandId);
                return yield* new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("lost reply after commit"),
                });
              }
              task = {
                id: taskId,
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                childThreadId,
                providerInstanceId: command.modelSelection.instanceId,
                model: command.modelSelection.model,
                modelSelection: command.modelSelection,
                prompt: command.task,
                status: "running",
              };
              return {
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) => Effect.succeed(Option.some({ id, workspaceRoot: "/repo" } as never)),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      return {
        commands,
        selection,
        layer: layerOrchestratorService.pipe(Layer.provide(dependencies)),
      };
    };

    // Return every candidate so a forbidden fallback is as visible as a forbidden first pick.
    const withRouting = (input: Parameters<typeof harness>[0]) =>
      OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(harness(input).layer),
        Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
          enabled: true,
          suggest: ({ providers }) => {
            const routes = providers.flatMap((p) =>
              p.models.map((m) => `${p.instanceId}/${m.slug}`),
            );
            return Effect.succeed(
              routes.length ? { routerPick: routes.join(", "), domain: "ui", latencyMs: 0 } : null,
            );
          },
          shadowAutoDecision: () => Effect.void,
        }),
      );

    it.effect("starts an auto subagent on the router's pick and names it in the result", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          from: { ...account(codexInstanceId, 10), continuation: { groupKey: "one" } },
          sibling: {
            ...providerSnapshot({
              instanceId: peerId,
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-5-6",
            }),
          },
        });
        const delegated: unknown[] = [];
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            enabled: true,
            suggest: ({ sessionKind, taskKind, prompt }) =>
              Effect.succeed({
                routerPick: "",
                routes: [
                  { instanceId: peerId, model: "claude-opus-5-6" },
                  { instanceId: codexInstanceId, model },
                ],
                domain: `${sessionKind} ${taskKind} ${prompt}`,
                latencyMs: 0,
              }),
            shadowAutoDecision: () => Effect.void,
            observeSubagentDelegated: (input) =>
              Effect.sync(() => {
                delegated.push(`${input.model}:${input.taskKind ?? ""}`);
              }),
          }),
        );
        const result = yield* service.delegateTask(scope, {
          task: "Review the sync engine.",
          mode: "async",
          role: "review",
          target: { model: "auto" },
          clientRequestId: "auto",
        });
        const request = commands.find((command) => command.type === "delegated_task.request");
        // No level is set, so the subagent runs at the one the user uses on that model.
        assert.deepEqual(request?.modelSelection, {
          instanceId: peerId,
          model: "claude-opus-5-6",
        });
        assert.deepInclude(result, { providerInstanceId: peerId, model: "claude-opus-5-6" });
        assert.deepEqual(delegated, ["claude-opus-5-6:review"]);
      }),
    );

    const why = { work: "design work", because: "preference", light: false } as const;
    const claude = {
      ...providerSnapshot({
        instanceId: peerId,
        driver: ProviderDriverKind.make("claudeAgent"),
        model: "claude-opus-5-6",
      }),
    };
    /** Picks the first model it is offered in the order Claude, Codex. */
    const autoRouter = (asked: ModelRoutingHook.ModelRoutingSuggestInput[]) => ({
      enabled: true,
      suggest: (input: ModelRoutingHook.ModelRoutingSuggestInput) =>
        Effect.sync(() => {
          asked.push(input);
          const routes = input.providers
            .flatMap((p) => p.models.map((m) => ({ instanceId: p.instanceId, model: m.slug })))
            .toSorted((a) => (a.instanceId === peerId ? -1 : 1));
          return routes.length === 0
            ? null
            : {
                routerPick: "",
                routes,
                why: { ...why, runnerUps: routes.slice(1) },
                domain: "ui_design",
                latencyMs: 0,
              };
        }),
      shadowAutoDecision: () => Effect.void,
    });

    it.effect("spreads a burst of Auto subagents over the accounts of the picked model", () =>
      Effect.gen(function* () {
        const accounts = [account(codexInstanceId, 42), account(peerId, 40)];
        const { commands, layer } = harness({ from: accounts[0]!, sibling: accounts[1]! });
        const load = yield* AccountLoadService.AccountLoadService.pipe(
          Effect.provide(
            AccountLoadService.layer.pipe(
              Layer.provide(providerRegistryLayer(accounts)),
              Layer.provide(
                Layer.mock(ProjectionStore.ProjectionStoreV2)({
                  getLiveThreadRuns: () => Effect.succeed([]),
                }),
              ),
              Layer.provide(
                ServerConfig.layerTest("/unused", { prefix: "account-load-burst-" }).pipe(
                  Layer.provideMerge(NodeServices.layer),
                ),
              ),
            ),
          ),
        );
        // The router names the second account for each of them: it saw the same figures.
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, autoRouter([])),
          Effect.provideService(AccountLoadService.AccountLoadService, load),
        );
        yield* Effect.forEach(
          Array.from({ length: 12 }, (_, index) => index),
          (index) =>
            service.delegateTask(scope, {
              task: "Review the scorer.",
              mode: "async",
              clientRequestId: `burst-${index}`,
              target: { model: "auto" },
            }),
          { concurrency: "unbounded" },
        );
        const startedOn = (instanceId: ProviderInstanceId) =>
          commands.filter(
            (command) =>
              command.type === "delegated_task.request" &&
              command.modelSelection.instanceId === instanceId,
          ).length;
        assert.equal(startedOn(codexInstanceId) + startedOn(peerId), 12);
        assert.isAtLeast(startedOn(codexInstanceId), 4);
        assert.isAtLeast(startedOn(peerId), 4);
      }).pipe(Effect.scoped),
    );

    it.effect("balancing a routed task cannot lose its sound generator", () =>
      Effect.gen(function* () {
        const { layer } = harness({
          from: {
            ...account(codexInstanceId, 94),
            skills: [{ name: "audiogen:generate-audio", path: "/skills/sound", enabled: true }],
          },
          sibling: account(peerId, 4),
          balanceAccounts: true,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, autoRouter([])),
        );
        const result = yield* service.delegateTask(scope, {
          task: "Generate the sound of rain.",
          mode: "async",
          target: { model: "auto" },
          clientRequestId: "sound",
        });
        assert.equal(result.providerInstanceId, codexInstanceId);
      }),
    );

    it.effect("a fresh plan limit during an Auto pick sends the subagent to its backup", () =>
      Effect.gen(function* () {
        const from = account(codexInstanceId, 20);
        let providers: ReadonlyArray<ServerProvider> = [from, claude];
        const { layer, commands } = harness({
          from,
          sibling: claude,
          currentProviders: Effect.sync(() => providers),
        });
        const hook = autoRouter([]);
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            ...hook,
            suggest: (request) =>
              hook.suggest(request).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    providers = [
                      from,
                      {
                        ...claude,
                        usageLimits: {
                          checkedAt: "1970-01-01T00:00:00.000Z",
                          windows: [
                            { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 },
                          ],
                        },
                      },
                    ];
                  }),
                ),
              ),
          }),
        );
        yield* service.delegateTask(scope, {
          task: "Fix the score.",
          mode: "async",
          target: { models: [model, "claude-opus-5-6"] },
          clientRequestId: "auto-limits",
        });
        const requests = commands.filter((c) => c.type === "delegated_task.request");
        assert.deepEqual(
          requests.map((c) => c.modelSelection.model),
          [model],
        );
        assert.isUndefined(requests[0]?.autoModel?.because);
      }),
    );

    it.effect("uses the same checkout to judge a named reviewer and to start Auto", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "review-" });
        const repositoryPath = (yield* Path.Path).join(root, "score-review-" + "ab".repeat(12));
        yield* fs.makeDirectory(repositoryPath);
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: claude,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            enabled: true,
            suggest: (input) => {
              const writtenByPeer =
                input.repositoryPath === repositoryPath && input.parentThreadId === parentThreadId;
              const route = writtenByPeer
                ? { instanceId: codexInstanceId, model }
                : { instanceId: peerId, model: "claude-opus-5-6" };
              return Effect.succeed({
                routerPick: route.model,
                routes: [route],
                domain: "code_review",
                latencyMs: 1,
              });
            },
            shadowAutoDecision: () => Effect.void,
          }),
        );
        const review = {
          task: "Review the diff.",
          role: "review",
          isolation: "shared",
          repositoryPath,
        } as const;
        const objection = yield* service.autoObjection(scope, { ...review, target: { model } });
        yield* service.delegateTask(scope, {
          ...review,
          mode: "async",
          target: { model: "auto" },
          clientRequestId: "review",
        });
        const request = commands.find((c) => c.type === "delegated_task.request");
        assert.deepEqual([objection, request?.modelSelection.model], [undefined, model]);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("asks a lead why only when it named another model than Auto would pick", () =>
      Effect.gen(function* () {
        const asked: ModelRoutingHook.ModelRoutingSuggestInput[] = [];
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(harness({ from: account(codexInstanceId, 10), sibling: claude }).layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, autoRouter(asked)),
        );
        const objection = (
          target?: { readonly model: string; readonly userNamedModel?: boolean },
          more: Partial<OrchestratorMcpDelegateTaskInput> = {},
        ) =>
          service.autoObjection(scope, {
            task: "Review the scorer.",
            role: "review",
            ...(target === undefined ? {} : { target }),
            ...more,
          });
        const said = yield* objection({ model });
        assert.match(said ?? "", /^Auto would pick claude-opus-5-6\b/);
        assert.include(said, "modelReason");
        assert.deepInclude(asked[0], { taskKind: "review", preview: true });
        assert.isUndefined(yield* objection({ model: "claude-opus-5-6" }));
        const looked = asked.length;
        for (const left of [undefined, { model: "auto" }, { model, userNamedModel: true }])
          assert.isUndefined(yield* objection(left));
        assert.isUndefined(yield* objection({ model }, { modelReason: "The user asked for it." }));
        assert.lengthOf(asked, looked);
      }),
    );

    it.effect(
      "the router hears why a lead chose another model, and which one it had in mind",
      () => {
        type Override = Parameters<
          NonNullable<ModelRoutingHook.ModelRoutingHookShape["recordLeadOverride"]>
        >[0];
        const heard = Queue.unbounded<Override>().pipe(Effect.runSync);
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const note = (
            target: { readonly model: string; readonly userNamedModel?: boolean } | undefined,
            modelReason: string | undefined,
            taskId: string,
          ) =>
            service.noteOverruledAuto(
              scope,
              {
                task: "Review the scorer.",
                role: "review",
                ...(target === undefined ? {} : { target }),
                ...(modelReason === undefined ? {} : { modelReason }),
              },
              taskId,
            );
          // Nothing to learn from: no reason, Auto's own pick, the user's word, no model named.
          yield* note({ model }, undefined, "task-1");
          yield* note({ model: "claude-opus-5-6" }, "Same.", "task-2");
          yield* note({ model, userNamedModel: true }, "The user asked for it.", "task-3");
          yield* note(undefined, "None named.", "task-4");
          yield* note({ model }, "It wrote this file an hour ago.", "task-5");
          assert.deepInclude(yield* Queue.take(heard), {
            parentThreadId: scope.thread!.threadId,
            taskId: "task-5",
            taskKind: "review",
            recommendedModel: "claude-opus-5-6",
            chosenModel: model,
            reason: "It wrote this file an hour ago.",
          });
          assert.equal(yield* Queue.size(heard), 0);
        }).pipe(
          Effect.provide(harness({ from: account(codexInstanceId, 10), sibling: claude }).layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            ...autoRouter([]),
            recordLeadOverride: (input) => Queue.offer(heard, input).pipe(Effect.asVoid),
          }),
        );
      },
    );

    it.effect("a lead cannot pick a model the user rules out, unless the user asked for it", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: claude,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            ...autoRouter([]),
            rulesOut: (id: string) => id === model,
          }),
        );
        const start = (clientRequestId: string, target?: OrchestratorMcpTarget) =>
          service.delegateTask(scope, {
            task: "Read the changelogs.",
            mode: "async",
            clientRequestId,
            ...(target === undefined ? {} : { target }),
          });
        const refused = yield* start("own-pick", {
          providerInstanceId: codexInstanceId,
          model,
        }).pipe(Effect.flip);
        assert.include(refused.message, `rule out ${model}`);
        assert.lengthOf(commands, 0);
        yield* start("asked-for", {
          providerInstanceId: codexInstanceId,
          model,
          userNamedModel: true,
        });
        // The lead's own model and Auto's pick are not a choice of the lead's.
        yield* start("inherited");
        assert.lengthOf(
          commands.filter((command) => command.type === "delegated_task.request"),
          2,
        );

        const listed = (modelSearch?: string) =>
          service
            .capabilities(scope, {
              providerInstanceId: codexInstanceId,
              ...(modelSearch === undefined ? {} : { modelSearch }),
            })
            .pipe(
              Effect.map((result) =>
                result.providers.flatMap((provider) => provider.models.map(({ id }) => id)),
              ),
            );
        assert.notInclude(yield* listed(), model);
        assert.include(yield* listed(model), model);
      }),
    );

    it.effect(
      "names the accepted task and upgrades wake if wait fails on first status read or lost dispatch reply",
      () =>
        Effect.gen(function* () {
          const statusCase = harness({ failStatus: true });
          const statusService = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(statusCase.layer),
          );
          const statusError = yield* statusService
            .delegateTask(scope, { task: "Review.", mode: "wait" })
            .pipe(Effect.flip);
          assert.include(statusError.message, `Accepted ${taskReference(taskId)}`);
          assert.include(statusError.message, "task_status");
          assert.lengthOf(
            statusCase.commands.filter((command) => command.type === "delegated_task.wake-policy"),
            1,
          );

          const lostReply = harness({ failDispatchAfterCommit: true });
          const lostService = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(lostReply.layer),
          );
          const lostError = yield* lostService
            .delegateTask(scope, {
              task: "Review.",
              mode: "wait",
              clientRequestId: "lost-dispatch",
            })
            .pipe(Effect.flip);
          assert.include(lostError.message, "Accepted ");
          assert.include(lostError.message, "task_status");
          assert.lengthOf(
            lostReply.commands.filter((command) => command.type === "delegated_task.wake-policy"),
            1,
          );
        }),
    );

    it.effect("names the accepted task if its first status read fails", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({ failStatus: true });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const error = yield* service
          .delegateTask(scope, { task: "Review.", mode: "async" })
          .pipe(Effect.flip);
        assert.lengthOf(
          commands.filter((command) => command.type === "delegated_task.request"),
          1,
        );
        assert.include(error.message, `Accepted ${taskReference(taskId)}`);
        assert.include(error.message, "task_status");
      }),
    );

    it.effect.each([true, false])(
      "a start tried again with its clientRequestId is a new try if it was refused: %s",
      (refusedOnce) =>
        Effect.gen(function* () {
          const { layer, commands } = harness({
            from: account(codexInstanceId, 10),
            refusedOnce,
            replay: true,
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layer),
          );
          yield* service.delegateTask(scope, {
            task: "Design the page.",
            mode: "async",
            clientRequestId: "again",
          });
          const request = commands.find((command) => command.type === "delegated_task.request");
          assert.equal(/again(?:%23)2$/u.test(request?.commandId ?? ""), refusedOnce);
        }),
    );

    it.effect.each([
      { name: "the turn a restart continues", continues: true, sameTask: true },
      { name: "an earlier turn", continues: false, sameTask: false },
      {
        name: "a second try after a refused start",
        continues: true,
        sameTask: true,
        attempt: 2,
        refused: true,
      },
      { name: "an unrelated key ending in #2", continues: true, sameTask: false, attempt: 2 },
    ])(
      "a start repeated by an agent's restarted program finds the subagent of $name",
      ({ continues, sameTask, attempt, refused }) =>
        Effect.gen(function* () {
          const cutOff = RunId.make("run:cut-off");
          const middle = RunId.make("run:middle");
          const original = "command:mcp:session-before:delegate-task:review%20it";
          const command = attempt === undefined ? original : `${original}%23${attempt}`;
          const { layer, commands } = harness({
            from: account(codexInstanceId, 10),
            beforeRestart: {
              runs: [
                { id: parentRunId, restartContinuationOfRunId: middle },
                {
                  id: middle,
                  status: "cancelled",
                  ...(continues ? { restartContinuationOfRunId: cutOff } : {}),
                },
                { id: cutOff, status: "cancelled" },
              ],
              ...(refused ? { refused: original } : {}),
              started: [
                { command: "command:mcp:session-before:delegate-task:it", runId: middle },
                { command, runId: cutOff },
              ],
            },
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layer),
          );
          yield* service.delegateTask(scope, {
            task: "Review it.",
            mode: "async",
            clientRequestId: "review it",
          });
          const request = commands.find((sent) => sent.type === "delegated_task.request");
          // The same command replays its receipt: nothing starts twice.
          assert.equal(request?.commandId === command, sameTask);
        }),
    );

    it.effect("an auto subagent keeps why its model was picked", () =>
      Effect.gen(function* () {
        const byAuto: Array<boolean | undefined> = [];
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: claude,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            ...autoRouter([]),
            observeSubagentDelegated: (input) => Effect.sync(() => void byAuto.push(input.byAuto)),
          }),
        );
        yield* service.delegateTask(scope, {
          task: "Design the page.",
          mode: "async",
          target: { model: "auto" },
          clientRequestId: "auto-why",
        });
        yield* service.delegateTask(scope, {
          task: "Design the page.",
          mode: "async",
          target: { providerInstanceId: codexInstanceId, model },
          clientRequestId: "named",
        });
        const [auto, named] = commands.filter(
          (command) => command.type === "delegated_task.request",
        );
        assert.deepEqual(auto?.autoModel, {
          picked: true,
          modelSelection: { instanceId: peerId, model: "claude-opus-5-6" },
          ...why,
          domain: "ui_design",
          runnerUps: [{ instanceId: codexInstanceId, model }],
        });
        assert.notProperty(named, "autoModel");
        // The router learns nothing from its own pick.
        assert.deepEqual(byAuto, [true, false]);
      }),
    );

    it.effect("create_threads on auto picks each chat's model from its own first message", () =>
      Effect.gen(function* () {
        const asked: ModelRoutingHook.ModelRoutingSuggestInput[] = [];
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: claude,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, autoRouter(asked)),
        );
        const { threads } = yield* service.createThreads(scope, {
          threads: [
            { prompt: "Design the page.", target: { model: "auto" } },
            { prompt: "Fix the build.", target: { providerInstanceId: codexInstanceId, model } },
          ],
        });
        assert.deepEqual(
          threads.map((thread) => thread.model),
          ["claude-opus-5-6", model],
        );
        // A chat of its own is picked for as the user's new chats are, not as a subagent.
        assert.deepEqual(
          asked.map(({ prompt, sessionKind }) => [prompt, sessionKind]),
          [["Design the page.", "main_chat"]],
        );
        const created = commands.filter((command) => command.type === "thread.create");
        assert.deepInclude(created[0]?.autoModel, { picked: true, ...why });
        assert.notProperty(created[1], "autoModel");
        const refused = yield* service
          .createThreads(scope, { threads: [{ target: { model: "auto" } }] })
          .pipe(Effect.flip);
        assert.include(refused.message, "Add a prompt, or name a model.");
      }),
    );

    it.effect("a council's auto members are never the same model as another member", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: claude,
        });
        const delegated = yield* Queue.unbounded<string>();
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            ...autoRouter([]),
            observeSubagentDelegated: (input) => Queue.offer(delegated, input.model),
          }),
        );
        const models = (
          members: Parameters<typeof service.council>[1]["members"],
          clientRequestId: string,
        ) =>
          Effect.gen(function* () {
            const asking = yield* service
              .council(scope, { question: "Queue or not?", members, clientRequestId })
              .pipe(Effect.forkChild);
            const started = yield* Queue.takeN(delegated, members.length);
            yield* Fiber.interrupt(asking);
            return [...started].toSorted();
          });
        const both = ["claude-opus-5-6", model].toSorted();
        assert.deepEqual(yield* models([{ model: "auto" }, { model: "auto" }], "two"), both);
        assert.deepEqual(
          yield* models(
            [{ providerInstanceId: peerId, model: "claude-opus-5-6" }, { model: "auto" }],
            "mixed",
          ),
          both,
        );
        const refused = yield* service
          .council(scope, { question: "Queue or not?", members: [{ model }, { model: "auto" }] })
          .pipe(Effect.flip);
        assert.include(refused.message, "Give providerInstanceId");
        assert.lengthOf(
          commands.filter((command) => command.type === "delegated_task.request"),
          4,
        );
      }),
    );

    it.effect("an auto subagent moves to the backup only when the pick can't start", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          from: account(codexInstanceId, 10),
          sibling: { continuation: { groupKey: "other" } },
          siblingEnabledForProject: false,
          siblingAdapter: false,
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
          Effect.provideService(ModelRoutingHook.ModelRoutingHook, {
            enabled: true,
            suggest: () =>
              Effect.succeed({
                routerPick: "",
                routes: [
                  { instanceId: peerId, model },
                  { instanceId: codexInstanceId, model },
                ],
                domain: "coding",
                latencyMs: 0,
              }),
            shadowAutoDecision: () => Effect.void,
          }),
        );
        yield* service.delegateTask(scope, {
          task: "Fix it.",
          mode: "async",
          target: { model: "auto" },
          clientRequestId: "auto-backup",
        });
        const requests = commands.filter((command) => command.type === "delegated_task.request");
        assert.deepEqual(
          requests.map((request) => request.modelSelection.instanceId),
          [codexInstanceId],
        );
      }),
    );

    it.effect("auto without a router tells the lead to name a model", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness();
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const refused = yield* service
          .delegateTask(scope, {
            task: "Fix it.",
            mode: "async",
            target: { model: "auto" },
            clientRequestId: "auto-none",
          })
          .pipe(Effect.flip);
        assert.equal(refused.message, 'No model "auto" here. Name a model.');
        assert.deepEqual(commands, []);
      }),
    );

    const pro = google("antigravity_pro", "Google Pro", [weekly(10)], {
      backupFor: antigravityInstanceId,
    });
    const opus = "claude-opus-5-5";
    const neon = "gemini-4-neon";

    it.effect("explains a fully held backup and keeps it out of suggestions", () =>
      Effect.gen(function* () {
        const ultra = google("antigravity", "Google Ultra", [weekly(30)]);
        const service = yield* withRouting({ from: ultra, sibling: pro });
        const result = yield* service.capabilities(scope, { task: "Review the UI" });
        const backup = result.providers.find((p) => p.providerInstanceId === pro.instanceId);
        assert.isFalse(backup?.canRunChildTask);
        assert.include(backup?.constraints?.[0], "Backup for Google Ultra");
        assert.deepEqual(backup?.models, []);
        assert.notInclude(result.routerPick, pro.instanceId);
      }),
    );

    it.effect("lists and suggests only the backup models delegation can use", () =>
      Effect.gen(function* () {
        const ultra = google("antigravity", "Google Ultra", [weekly(100)]);
        const service = yield* withRouting({ from: ultra, sibling: pro, balanceAccounts: false });
        const task = "Review the UI";
        const delegate = (slug: string, userNamedAccount = false) =>
          service.delegateTask(scope, {
            task,
            mode: "async",
            clientRequestId: `backup-${slug}-${userNamedAccount}`,
            target: { providerInstanceId: pro.instanceId, model: slug, userNamedAccount },
          });
        const refused = yield* delegate(opus).pipe(Effect.flip);
        assert.include(refused.message, "Backup for Google Ultra");
        assert.equal((yield* delegate(neon)).providerInstanceId, pro.instanceId);
        assert.equal((yield* delegate(opus, true)).providerInstanceId, pro.instanceId);
        const result = yield* service
          .capabilities(scope, { task })
          .pipe(Effect.flatMap(encodeCapabilities));
        const backup = result.providers.find((p) => p.providerInstanceId === pro.instanceId);
        assert.deepEqual(
          backup?.models.map((m) => m.id),
          [neon, "gemini-helium"],
        );
        assert.isUndefined(backup?.canRunChildTask);
        assert.include(result.routerPick, `${pro.instanceId}/${neon}`);
        assert.notInclude(result.routerPick, `${pro.instanceId}/${opus}`);
        const search = yield* service.capabilities(scope, { modelSearch: opus });
        assert.deepEqual(
          search.providers.map((p) => p.providerInstanceId),
          [ultra.instanceId],
        );
      }),
    );

    it.effect("keeps a backup-only model available while the primary has room", () =>
      Effect.gen(function* () {
        const ultra = google("antigravity", "Google Ultra", [weekly(30)], {
          models: pro.models.filter((m) => m.slug !== opus),
        });
        const service = yield* withRouting({ from: ultra, sibling: pro });
        const result = yield* service.capabilities(scope, {
          task: "Review the UI",
          providerInstanceId: pro.instanceId,
          limit: 1,
        });
        assert.include(result.routerPick, `${pro.instanceId}/${opus}`);
        assert.notInclude(result.routerPick, `${pro.instanceId}/${neon}`);
        const [backup] = result.providers;
        assert.deepEqual(
          backup?.models.map((m) => m.id),
          [opus],
        );
        assert.isUndefined(backup?.nextCursor);
        assert.isUndefined(backup?.canRunChildTask);
      }),
    );

    it.effect("suggests only accounts enabled for the parent's project", () =>
      Effect.gen(function* () {
        const suggest = (disabledIn: ProjectId, withPeer: boolean) =>
          withRouting({
            sibling: withPeer ? {} : { models: [] },
            settings: {
              projectSettingsOverrides: {
                [disabledIn]: { providerInstances: { [codexInstanceId]: { enabled: false } } },
              },
            },
          }).pipe(Effect.flatMap((service) => service.capabilities(scope, { task: "Review" })));
        assert.isUndefined((yield* suggest(projectId, false)).routerPick);
        assert.equal((yield* suggest(projectId, true)).routerPick, `${peerId}/${model}`);
        assert.equal(
          (yield* suggest(ProjectId.make("other"), false)).routerPick,
          `${codexInstanceId}/${model}`,
        );
      }),
    );

    it.effect(
      "lists the personal Neon level and applies it only when the lead omitted effort",
      () =>
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("antigravity");
          const slug = "gemini-4-neon";
          const speed = { id: "fastMode", value: true };
          const extra = { id: "thought_level", value: "xhigh" };
          const high = { id: "thought_level", value: "high" };
          const defaults = {
            harnesses: {},
            modelEfforts: { [slug]: { value: "high", pickedAt: 100 } },
          };
          const raw: ServerProvider = {
            ...providerSnapshot({
              instanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: slug,
            }),
            models: [
              {
                slug,
                name: "Gemini 4 Neon",
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "thought_level",
                      type: "select",
                      label: "Thinking",
                      role: "reasoning",
                      currentValue: "medium",
                      options: ["medium", "high", "xhigh"].map((id) => ({ id, label: id })),
                    },
                    { id: "fastMode", type: "boolean", label: "Fast", currentValue: false },
                  ],
                },
              },
            ],
          };
          const [from] = applyHarnessDefaults([raw], defaults);
          const { layer, commands } = harness({
            from: from!,
            balanceAccounts: false,
            parentSelection: { instanceId, model: slug, options: [speed, extra] },
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layer),
          );
          const caller = { ...scope, thread: { ...scope.thread!, providerInstanceId: instanceId } };
          const read = () =>
            service.capabilities(caller, { providerInstanceId: instanceId, includeOptions: true });
          const current = (result: Effect.Success<ReturnType<typeof read>>) =>
            result.providers[0]?.models
              .find((m) => m.id === slug)
              ?.options?.find((o) => o.id === "thought_level")?.currentValue;
          assert.equal(current(yield* read()), "high");
          const cases = [
            { target: undefined, stored: [speed], actual: [speed, high] },
            {
              target: { model: slug, providerInstanceId: instanceId, options: { fastMode: true } },
              stored: [speed],
              actual: [speed, high],
            },
            {
              target: JSON.stringify({
                providerInstanceId: instanceId,
                model: slug,
                options: { thought_level: "xhigh", fastMode: true },
              }),
              stored: [extra, speed],
              actual: [extra, speed],
            },
            {
              target: { providerInstanceId: instanceId, model: slug, options: [extra] },
              stored: [extra],
              actual: [extra],
            },
          ];
          for (const [i, c] of cases.entries()) {
            const input = yield* decodeDelegation({
              mode: "async",
              task: "Review " + i,
              clientRequestId: "neon-" + i,
              ...(c.target && { target: c.target }),
            });
            yield* service.delegateTask(caller, input);
            const call = commands.findLast((command) => command.type === "delegated_task.request");
            assert.deepEqual(call?.modelSelection.options, c.stored);
            assert.deepEqual(
              resolveTurnModelSelection(call!.modelSelection, [raw], defaults)?.options,
              c.actual,
            );
            assert.equal(current(yield* read()), "high");
          }
        }),
    );

    it.effect("starts Astra on Persistent when the lead only wrote it beside the model", () =>
      Effect.gen(function* () {
        const slug = "gpt-6.3-astra";
        const from: ServerProvider = {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: slug,
          }),
          models: [
            {
              slug,
              name: "GPT-6.3-Astra",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "reasoningEffort",
                    type: "select",
                    label: "Reasoning",
                    currentValue: "xhigh",
                    options: ["high", "xhigh", "persistent"].map((id) => ({ id, label: id })),
                  },
                ],
              },
            },
          ],
        };
        const { layer, commands } = harness({ from, balanceAccounts: false });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const persistent = { id: "reasoningEffort", value: "persistent" };
        for (const [i, [words, options, stored]] of (
          [
            [{ title: "Build 250 tasks (Astra Persistent)" }, undefined, [persistent]],
            [{ modelReason: "User requested Astra persistent." }, undefined, [persistent]],
            [{ title: "Fix persistent cookies" }, undefined, undefined],
            [
              { title: "Astra Persistent" },
              { reasoningEffort: "high" },
              [{ id: "reasoningEffort", value: "high" }],
            ],
          ] as const
        ).entries()) {
          const input = yield* decodeDelegation({
            mode: "async",
            task: "Build " + i,
            clientRequestId: "mode-" + i,
            target: {
              providerInstanceId: codexInstanceId,
              model: slug,
              ...(options && { options }),
            },
            ...words,
          });
          const result = yield* service.delegateTask(scope, input);
          const call = commands.findLast((command) => command.type === "delegated_task.request");
          assert.deepEqual(call?.modelSelection.options, stored);
          assert.equal(
            result.notice?.includes("Set reasoningEffort: persistent") === true,
            stored === undefined ? false : stored[0]?.value === "persistent",
          );
        }
      }),
    );

    it.effect("a driver-only pick takes the account that has the requested model", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          sibling: {
            models: [{ slug: "only-here", name: "Only here", isCustom: false, capabilities: null }],
          },
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        yield* service.delegateTask(scope, {
          task: "Review.",
          mode: "async",
          target: { driverKind: driver, model: "only-here" },
        });
        assert.deepInclude(
          commands.find((entry) => entry.type === "delegated_task.request")?.modelSelection ?? {},
          { instanceId: peerId, model: "only-here" },
        );
      }),
    );

    it.effect("refuses a repeat spawn after a child hits its account quota at startup", () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const runId = RunId.make("run:quota-rejection");
        const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
        const { layer, commands } = harness({
          failedChild: {
            task: {
              id: NodeId.make("node:quota-rejection"),
              childThreadId: ThreadId.make("thread:quota-rejection"),
              origin: "app_owned",
              providerInstanceId: codexInstanceId,
              status: "failed",
              completedAt: now,
            },
            runs: [
              {
                id: runId,
                ordinal: 1,
                status: "failed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                providerInstanceId: codexInstanceId,
                modelSelection: { instanceId: codexInstanceId, model },
              },
            ] as unknown as OrchestrationV2ThreadProjection["runs"],
            turnItems: [
              {
                type: "error",
                status: "failed",
                runId,
                failure: { class: "usage_limit", resetAt },
              },
            ] as unknown as OrchestrationV2ThreadProjection["turnItems"],
          },
        });
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const spawn = (providerInstanceId: ProviderInstanceId) =>
          service.delegateTask(scope, { task: "Review.", target: { providerInstanceId, model } });
        const rejected = yield* spawn(codexInstanceId).pipe(Effect.result);
        assert.equal(rejected._tag, "Failure");
        if (rejected._tag === "Failure") {
          assert.equal(rejected.failure.code, "account_unavailable");
          assert.include(rejected.failure.message, resetAt);
          assert.include(rejected.failure.message, "another provider instance");
        }
        assert.lengthOf(commands, 0);
        assert.equal((yield* spawn(peerId)).providerInstanceId, peerId);
        yield* TestClock.adjust("2 minutes");
        assert.equal((yield* spawn(codexInstanceId)).providerInstanceId, codexInstanceId);
        assert.lengthOf(commands, 2);
      }),
    );

    it.effect("preserves and resolves retry keys containing an unpaired surrogate", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness();
        const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const keys = ["review-\ud83d", "review-\ufffd", "review-\\ud83d"];
        for (const clientRequestId of [...keys, keys[0]!]) {
          yield* service.delegateTask(scope, { task: "Review", mode: "async", clientRequestId });
        }
        const ids = commands
          .filter((command) => command.type === "delegated_task.request")
          .map((command) => ({
            id: `node:delegated-task:${encodeURIComponent(command.commandId)}`,
          }));
        assert.equal(ids[0]?.id, ids[3]?.id);
        const tasks = ids.slice(0, 3);
        assert.equal(new Set(tasks.map(({ id }) => id)).size, 3);
        keys.forEach((key, i) => assert.equal(resolveTaskReference(tasks, key), tasks[i]));
      }),
    );

    it.effect("returns a typed failure when target resolution cannot read settings", () =>
      Effect.gen(function* () {
        const { layer, commands } = harness({
          settingsLayer: Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.fail(
              new ServerSettingsError({ settingsPath: "<test>", operation: "read-file" }),
            ),
          }),
        });
        const error = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.delegateTask(scope, { task: "Review", mode: "async", clientRequestId: "settings" }),
          ),
          Effect.flip,
          Effect.provide(layer),
        );
        assert.equal(error.code, "orchestration_error");
        assert.isEmpty(commands);
      }),
    );

    it.effect(
      "a subagent can use a hidden model on a named account only by exact user request",
      () =>
        Effect.gen(function* () {
          const { layer, commands } = harness({
            balanceAccounts: false,
            settings: {
              providerModelPreferences: {
                [codexInstanceId]: { hiddenModels: [model], modelOrder: [] },
              },
            },
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layer),
          );
          const start = (clientRequestId: string, target: OrchestratorMcpTarget) =>
            service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId,
              target,
            });
          for (const target of [
            { providerInstanceId: codexInstanceId, model },
            { providerInstanceId: codexInstanceId, userNamedModel: true },
            { providerInstanceId: codexInstanceId, model: "default", userNamedModel: true },
            { model },
          ]) {
            const refused = yield* start(JSON.stringify(target), target).pipe(Effect.flip);
            assert.equal(refused.code, "model_unavailable");
            assert.include(refused.message, `${model} is hidden`);
          }
          assert.isEmpty(commands);
          for (const target of [{ providerInstanceId: codexInstanceId }, { driverKind: driver }]) {
            const result = yield* start(JSON.stringify(target), {
              ...target,
              model,
              userNamedModel: true,
            });
            assert.equal(result.providerInstanceId, codexInstanceId);
            assert.equal(result.model, model);
          }
        }),
    );

    it.effect("with balancing on, an unnamed account must allow the subagent's model", () => {
      const { layer } = harness({
        from: account(codexInstanceId, 10),
        sibling: account(peerId, 90),
        settings: {
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: [model], modelOrder: [] },
          },
        },
      });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Review this diff.",
          mode: "async",
          clientRequestId: "hidden-on-parent",
          target: { model },
        });
        assert.equal(result.providerInstanceId, peerId);
        assert.equal(result.model, model);
      }).pipe(Effect.provide(layer));
    });

    it.effect("a hidden model never falls back to an account disabled for the project", () => {
      const { layer, commands } = harness({
        siblingEnabledForProject: false,
        settings: {
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: [model], modelOrder: [] },
          },
        },
      });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refused = yield* service
          .delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "hidden-no-sibling",
            target: { model },
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "model_unavailable");
        assert.isEmpty(commands);
      }).pipe(Effect.provide(layer));
    });

    it.effect.each(["omitted", "default"] as const)(
      "checks the resolved model when a driver-only %s target starts from a hidden model",
      (kind) => {
        const { layer } = harness({
          from: { usageLimits: account(codexInstanceId, 4).usageLimits },
          sibling: { usageLimits: account(peerId, 40).usageLimits },
          settings: {
            providerModelPreferences: {
              [codexInstanceId]: { hiddenModels: [model], modelOrder: [] },
            },
          },
        });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: `hidden-resolved-${kind}`,
            target: { driverKind: driver, ...(kind === "default" ? { model: "default" } : {}) },
          });
          assert.equal(result.providerInstanceId, peerId);
          assert.equal(result.model, model);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect.each(["explicit", "driver-only", "limited", "limited-driver"] as const)(
      "excludes a hidden sibling model for %s delegation",
      (kind) => {
        const { layer, commands } = harness({
          settings: {
            providerModelPreferences: { [peerId]: { hiddenModels: [model], modelOrder: [] } },
          },
          ...(kind.startsWith("limited") ? { from: { recentFailure: usageFailure } } : {}),
        });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const listed = yield* service.capabilities(scope);
          assert.equal(
            listed.providers.find((provider) => provider.providerInstanceId === peerId)?.models
              .length,
            0,
          );
          const result = yield* Effect.result(
            service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `hidden-${kind}`,
              target:
                kind === "driver-only" || kind === "limited-driver"
                  ? { driverKind: driver }
                  : { providerInstanceId: codexInstanceId, model },
            }),
          );
          if (kind.startsWith("limited")) {
            assert.equal(result._tag, "Failure");
            assert.equal(commands.length, 0);
          } else {
            assert.equal(result._tag, "Success");
            if (result._tag === "Success")
              assert.equal(result.success.providerInstanceId, codexInstanceId);
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect.each([
      "supported",
      "missing",
      "wrong-group",
      "invalid-options",
      "other-model-limited",
      "inherited-model-limited",
      "default-wrong-group",
    ] as const)("preserves driver-only inherited model/options when fallback is %s", (scenario) => {
      const inherited = {
        instanceId: peerId,
        model: "gpt-6.1-terra",
        options: [{ id: "fastMode", value: true }],
      };
      const row = { ...account(peerId, 4).models[0]!, slug: inherited.model };
      const { layer, commands } = harness({
        parentSelection: inherited,
        from: {
          models: [
            { ...account(codexInstanceId, 94).models[0]!, slug: "gpt-6.1-sol" },
            ...(scenario === "missing"
              ? []
              : [
                  {
                    ...row,
                    ...(scenario === "invalid-options"
                      ? { capabilities: { optionDescriptors: [] } }
                      : {}),
                  },
                ]),
          ],
          ...(scenario === "wrong-group" || scenario === "default-wrong-group"
            ? { continuation: { groupKey: "codex:other" } }
            : {}),
          ...(scenario.endsWith("-limited")
            ? {
                recentFailure: {
                  ...usageFailure,
                  modelIds: [scenario === "other-model-limited" ? "gpt-6.1-sol" : inherited.model],
                },
              }
            : {}),
        },
        sibling: { models: [row], recentFailure: usageFailure },
      });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* Effect.result(
          service.delegateTask(
            { ...scope, thread: { ...scope.thread!, providerInstanceId: peerId } },
            {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `inherit-${scenario}`,
              target: {
                driverKind: driver,
                ...(scenario === "default-wrong-group" ? { model: "default" } : {}),
              },
            },
          ),
        );
        if (scenario === "supported" || scenario === "other-model-limited") {
          assert.equal(
            result._tag,
            "Success",
            result._tag === "Failure" ? JSON.stringify(result.failure) : undefined,
          );
          if (result._tag === "Success") assert.equal(result.success.model, inherited.model);
          const command = commands[0]!;
          if (command.type === "delegated_task.request")
            assert.deepEqual(command.modelSelection, {
              ...inherited,
              instanceId: codexInstanceId,
            });
        } else {
          assert.equal(result._tag, "Failure");
          assert.equal(commands.length, 0);
        }
      }).pipe(Effect.provide(layer));
    });

    it.effect.each([false, true])(
      "keeps the user's named account or returns its refusal (limited: %s)",
      (limited) => {
        const { commands, layer } = harness(
          limited ? { from: { recentFailure: usageFailure } } : {},
        );
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const launch = service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            target: { providerInstanceId: codexInstanceId, model, userNamedAccount: true },
          });
          if (limited) {
            const refusal = yield* launch.pipe(Effect.flip);
            assert.equal(refusal.code, "account_unavailable");
            assert.include(refusal.message, usageFailure.message);
            assert.lengthOf(commands, 0);
          } else {
            assert.equal((yield* launch).providerInstanceId, codexInstanceId);
            assert.lengthOf(commands, 1);
          }
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("keeps the account the agent named while it can take the work", () =>
      Effect.gen(function* () {
        // The sibling has far more room; the agent still asked for this one.
        const { commands, selection, layer } = harness();
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "named-account",
            target: { providerInstanceId: codexInstanceId, model, options: selection.options },
          });
          assert.equal(result.providerInstanceId, codexInstanceId);
          assert.isUndefined(result.notice);
          const command = commands[0]!;
          assert.equal(command.type, "delegated_task.request");
          if (command.type === "delegated_task.request")
            assert.deepEqual(command.modelSelection, selection);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect.each(["inherited", "driver-only"] as const)(
      "starts a child on a roomier sibling for an %s target and preserves its selection",
      (kind) =>
        Effect.gen(function* () {
          const { commands, selection, layer } = harness();
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = yield* service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `roomier-${kind}`,
              ...(kind === "inherited" ? {} : { target: { driverKind: driver } }),
            });
            assert.equal(result.providerInstanceId, peerId);
            assert.equal(
              result.notice,
              "Started on Plus-2: it has the most left to use before its reset.",
            );
            const command = commands[0]!;
            assert.equal(command.type, "delegated_task.request");
            if (command.type === "delegated_task.request")
              assert.deepEqual(command.modelSelection, { ...selection, instanceId: peerId });
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each([
      {
        name: "selected account has about as much room",
        from: { usageLimits: account(codexInstanceId, 2).usageLimits },
      },
      {
        name: "selected account has the most room",
        from: { usageLimits: account(codexInstanceId, 4).usageLimits },
        sibling: { usageLimits: account(peerId, 40).usageLimits },
      },
      {
        name: "another continuation group",
        sibling: { continuation: { groupKey: "codex:other-home" } },
      },
      { name: "signed out", sibling: { auth: { status: "unauthenticated" } } },
      { name: "model missing", sibling: { models: [] } },
      { name: "unavailable account", sibling: { recentFailure: usageFailure } },
      { name: "disabled", sibling: { enabled: false } },
      { name: "not installed", sibling: { installed: false } },
      { name: "provider error", sibling: { status: "error" } },
      {
        name: "legacy sibling model",
        sibling: { models: [{ ...account(peerId, 4).models[0]!, isLegacy: true }] },
      },
      {
        name: "gone sibling model",
        sibling: {
          models: [{ ...account(peerId, 4).models[0]!, unavailableReason: "Model removed." }],
        },
      },
      { name: "no adapter", siblingAdapter: false },
      { name: "project disabled", siblingEnabledForProject: false },
      { name: "recorded replay", replay: true },
    ] satisfies ReadonlyArray<Parameters<typeof harness>[0] & { name: string }>)(
      "keeps the resolved account when %s",
      (testCase) =>
        Effect.gen(function* () {
          const { layer } = harness(testCase);
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = yield* service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `unchanged-${testCase.name}`,
            });
            assert.equal(result.providerInstanceId, codexInstanceId);
            assert.isUndefined(result.notice);
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each([true, false])(
      "handles a usage-limited account with a qualifying sibling: %s",
      (available) =>
        Effect.gen(function* () {
          const { layer } = harness({
            from: { recentFailure: usageFailure },
            siblingEnabledForProject: available,
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: "limited-account",
              target: { providerInstanceId: codexInstanceId, model },
            });
            if (available) {
              const started = yield* result;
              assert.equal(started.providerInstanceId, peerId);
              assert.equal(started.notice, "Started on Plus-2: Codex reached its usage limit.");
            } else {
              const error = yield* result.pipe(Effect.flip);
              assert.equal(error.code, "account_unavailable");
              assert.equal(error.message, "Usage limit reached. Recheck 2999-01-01T00:00:00.000Z.");
            }
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each(["explicit", "driver-only"] as const)(
      "names another plan with the same model when the accounts asked for are out (%s)",
      (kind) =>
        Effect.gen(function* () {
          const cursor = ProviderDriverKind.make("cursor");
          const { commands, layer } = harness({
            from: { recentFailure: usageFailure },
            sibling: { driver: cursor, continuation: { groupKey: "cursor:instance:cursor" } },
          });
          const service = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layer),
          );
          const error = yield* service
            .delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `other-plan-${kind}`,
              target:
                kind === "explicit"
                  ? { providerInstanceId: codexInstanceId, model }
                  : { driverKind: driver, model },
            })
            .pipe(Effect.flip);
          assert.include(error.message, "Usage limit reached. Recheck 2999-01-01T00:00:00.000Z.");
          assert.isTrue(error.message.endsWith(`. ${model} also runs on ${peerId}.`));
          assert.lengthOf(commands, 0);
        }),
    );

    // Signed out, with a limits read that failed too: it stands until a sign-in works.
    const signedOutFailure = {
      kind: "authentication_error",
      message:
        "Signed out. Sign in again with `CLAUDE_CONFIG_DIR=/Users/me/.codex-1 claude auth login`.",
      occurredAt: "2000-01-01T00:00:00.000Z",
    } as const;

    it.effect.each([true, false])(
      "refuses a signed-out account the agent named, without starting a child (confirmed: %s)",
      (confirmed) =>
        Effect.gen(function* () {
          const recentFailure = confirmed
            ? signedOutFailure
            : { ...signedOutFailure, resetAt: "2999-01-01T00:00:00.000Z" };
          const { commands, layer } = harness({ from: { recentFailure } });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const error = yield* service
              .delegateTask(scope, {
                task: "Review this diff.",
                mode: "async",
                clientRequestId: `named-signed-out-${confirmed}`,
                target: { providerInstanceId: codexInstanceId, model },
              })
              .pipe(Effect.flip);
            assert.equal(error.code, "account_unavailable");
            assert.equal(
              error.message,
              confirmed
                ? signedOutFailure.message
                : `${signedOutFailure.message} Recheck 2999-01-01T00:00:00.000Z.`,
            );
            assert.lengthOf(commands, 0);
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each([true, false])(
      "moves an inherited subagent off a signed-out account to a sibling: %s",
      (available) =>
        Effect.gen(function* () {
          const { commands, selection, layer } = harness({
            from: { recentFailure: signedOutFailure },
            siblingEnabledForProject: available,
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `inherited-signed-out-${available}`,
            });
            if (available) {
              const started = yield* result;
              assert.equal(started.providerInstanceId, peerId);
              assert.equal(started.notice, "Started on Plus-2: Codex is signed out.");
              const command = commands[0]!;
              if (command.type === "delegated_task.request")
                assert.deepEqual(command.modelSelection, { ...selection, instanceId: peerId });
            } else {
              const error = yield* result.pipe(Effect.flip);
              assert.equal(error.code, "account_unavailable");
              assert.equal(error.message, signedOutFailure.message);
              assert.lengthOf(commands, 0);
            }
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each([
      { name: "probe-only sign-out with cleared models", withFailure: false, available: true },
      { name: "probe-only sign-out without sibling", withFailure: false, available: false },
      { name: "confirmed sign-out with unauthenticated probe", withFailure: true, available: true },
      { name: "confirmed sign-out without sibling", withFailure: true, available: false },
    ])(
      "moves an inherited subagent off an unauthenticated account to a sibling ($name)",
      ({ withFailure, available }) =>
        Effect.gen(function* () {
          const { commands, selection, layer } = harness({
            from: {
              auth: { status: "unauthenticated" },
              status: "error",
              message: "Not authenticated.",
              models: [],
              ...(withFailure ? { recentFailure: signedOutFailure } : {}),
            },
            siblingEnabledForProject: available,
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const result = service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `inherited-unauth-${withFailure}-${available}`,
            });
            if (available) {
              const started = yield* result;
              assert.equal(started.providerInstanceId, peerId);
              assert.equal(started.notice, "Started on Plus-2: Codex is signed out.");
              const command = commands[0]!;
              if (command.type === "delegated_task.request")
                assert.deepEqual(command.modelSelection, { ...selection, instanceId: peerId });
            } else {
              const error = yield* result.pipe(Effect.flip);
              assert.equal(
                error.code,
                withFailure ? "account_unavailable" : "provider_unavailable",
              );
              assert.lengthOf(commands, 0);
            }
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect.each(["explicit", "driver-only"] as const)(
      "does not refuse an unrelated model for a scoped limit (%s)",
      (kind) =>
        Effect.gen(function* () {
          const { layer } = harness({
            from: {
              recentFailure: { ...usageFailure, modelIds: ["another-model"] },
              usageLimits: account(codexInstanceId, 2).usageLimits,
            },
            sibling: { usageLimits: account(peerId, 40).usageLimits },
          });
          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const started = yield* service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `unrelated-limit-${kind}`,
              target:
                kind === "explicit"
                  ? { providerInstanceId: codexInstanceId, model }
                  : { driverKind: driver, model },
            });
            assert.equal(started.providerInstanceId, codexInstanceId);
            const listed = yield* service.capabilities(scope, {});
            assert.isUndefined(
              listed.providers.find((p) => p.providerInstanceId === codexInstanceId)
                ?.accountUnavailable,
            );
          }).pipe(Effect.provide(layer));
        }),
    );

    it.effect("moves off a usage-limited account that reports no limit figures", () =>
      Effect.gen(function* () {
        const { usageLimits: _fromLimits, ...from } = account(codexInstanceId, 94);
        const { layer } = harness({
          from: { ...from, recentFailure: usageFailure, usageLimits: undefined },
          sibling: { usageLimits: undefined },
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const started = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "limited-account-without-figures",
            target: { providerInstanceId: codexInstanceId, model },
          });
          assert.equal(started.providerInstanceId, peerId);
          assert.equal(started.notice, "Started on Plus-2: Codex reached its usage limit.");
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("chooses a usable sibling even when an ineligible one has more room", () =>
      Effect.gen(function* () {
        const { layer } = harness({ siblingEnabledForProject: false, extraSibling: true });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "third-account",
          });
          assert.equal(result.providerInstanceId, "codex_home");
          assert.equal(
            result.notice,
            "Started on Plus-2: it has the most left to use before its reset.",
          );
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect.each([
      {
        name: "has more left",
        from: { usageLimits: account(codexInstanceId, 40).usageLimits },
        notice: "Started on Plus-2: it has the most left to use before its reset.",
      },
      {
        name: "is the one whose limits for this model are known",
        from: {
          usageLimits: {
            checkedAt: "2026-11-16T12:00:00.000Z",
            windows: [{ ...window, label: "Weekly · Fable" }],
          },
        },
        notice: "Started on Plus-2: it has room.",
      },
    ])("starts a child on the sibling that $name", (testCase) =>
      Effect.gen(function* () {
        const { layer } = harness({ from: testCase.from });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: `balanced-${testCase.name}`,
          });
          assert.equal(result.providerInstanceId, peerId);
          assert.equal(result.notice, testCase.notice);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect.each(["inherited", "driver", "instance"] as const)(
      "honors balancing off for a refused %s target before dispatch",
      (kind) => {
        const { layer, commands } = harness({
          balanceAccounts: false,
          from: { recentFailure: usageFailure },
        });
        return Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* Effect.result(
            service.delegateTask(scope, {
              task: "Review this diff.",
              mode: "async",
              clientRequestId: `off-${kind}`,
              ...(kind === "driver"
                ? { target: { driverKind: driver } }
                : kind === "instance"
                  ? { target: { providerInstanceId: codexInstanceId, model } }
                  : {}),
            }),
          );
          assert.equal(result._tag, "Failure");
          if (result._tag === "Failure") assert.equal(result.failure.code, "account_unavailable");
          assert.equal(commands.length, 0);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("keeps the account asked for when balancing is off and it can take the work", () =>
      Effect.gen(function* () {
        const { layer } = harness({ balanceAccounts: false });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "balancing-off",
            target: { providerInstanceId: codexInstanceId, model },
          });
          assert.equal(result.providerInstanceId, codexInstanceId);
          assert.isUndefined(result.notice);
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("names an exhausted account and falls back to instance ids", () =>
      Effect.gen(function* () {
        const { layer } = harness({
          from: { displayName: undefined, usageLimits: account(codexInstanceId, 100).usageLimits },
          sibling: { displayName: undefined },
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review this diff.",
            mode: "async",
            clientRequestId: "exhausted-account",
            target: { providerInstanceId: codexInstanceId, model },
          });
          assert.equal(result.providerInstanceId, peerId);
          assert.equal(
            result.notice,
            "Started on codex_work: codex reached its Weekly · GPT-5.4 limit.",
          );
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("returns the sibling and its training notice from create_threads", () =>
      Effect.gen(function* () {
        const { layer } = harness({
          from: { recentFailure: usageFailure },
          sibling: { trainsOnContent: true },
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.createThreads(scope, {
            threads: [{ target: { providerInstanceId: codexInstanceId, model } }],
          });
          assert.equal(result.threads[0]?.providerInstanceId, peerId);
          assert.equal(
            result.threads[0]?.notice,
            "Started on Plus-2: Codex reached its usage limit. Plus-2 trains on what this subagent is sent. Empty: it runs once you send it a message.",
          );
        }).pipe(Effect.provide(layer));
      }),
    );
  });

  it.effect("shows current model streaks and starts the selected model with both notices", () =>
    Effect.gen(function* () {
      const model = "gpt-5.4";
      const failure = {
        count: 3,
        at: 0,
        message: "HTTP 429 Resource exhausted. Please try again later.",
      };
      const peer = ProviderInstanceId.make("peer");
      const providers = [
        {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model,
          }),
          trainsOnContent: true,
        },
        providerSnapshot({ instanceId: peer, driver: ProviderDriverKind.make("codex"), model }),
      ];
      const commands: OrchestrationV2ServerCommand[] = [];
      const task = {
        id: taskId,
        prompt: "Review the diff.",
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        childThreadId,
        model,
        modelSelection: { instanceId: codexInstanceId, model },
        status: "running",
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        mockProviderRegistry({
          getProviders: Effect.succeed(providers),
          getModelFailures: Effect.sync(
            () =>
              new Map([
                [modelRankingSelectionKey({ instanceId: codexInstanceId, model }), failure],
              ]),
          ),
        }),
        adapterRegistryLayer([codexInstanceId, peer]),
        ServerSettings.layerTest(),
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (id) =>
            Effect.succeed(
              id === parentThreadId
                ? parentProjection(commands.length ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never;
            }),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* TestClock.adjust(Duration.minutes(12));
        const listed = yield* service.capabilities(scope);
        assert.equal(
          listed.providers[0]!.models[0]!.recentFailure,
          `3 failed in a row, last 12m ago: ${failure.message}`,
        );
        assert.isFalse("recentFailure" in listed.providers[1]!.models[0]!);
        yield* TestClock.adjust(Duration.minutes(1));
        assert.include(
          (yield* service.capabilities(scope)).providers[0]!.models[0]!.recentFailure!,
          "last 13m ago",
        );
        const result = yield* service.delegateTask(scope, {
          task: "Review the diff.",
          target: { providerInstanceId: codexInstanceId, model },
          mode: "async",
          clientRequestId: "model-failure-notice",
        });
        assert.equal(result.status, "running");
        assert.equal(
          result.notice,
          `${model} failed its last 3 runs: ${failure.message} codex trains on what this subagent is sent.`,
        );
        assert.equal(commands.length, 1);
        assert.equal(commands[0]!.type, "delegated_task.request");
        if (commands[0]!.type === "delegated_task.request")
          assert.deepEqual(commands[0]!.modelSelection, { instanceId: codexInstanceId, model });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "create_threads warns about credit exhaustion without refusing the chosen instance",
    () =>
      Effect.gen(function* () {
        const creditFailure = {
          kind: "billing_error",
          outOfCredit: true,
          occurredAt: "2026-11-03T00:00:00.000Z",
          message: "Budget exhausted.",
        } as const;
        const provider = {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          recentFailure: creditFailure,
        };
        const parent = parentProjection([]);
        const dispatched: string[] = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadEventSequence: () => Effect.succeed(0),
            waitForThreadStartup: () => Effect.succeed({ startup: "started" as const }),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? parent
                  : ({
                      ...childProjection,
                      thread: {
                        ...parent.thread,
                        id,
                        title: "Retry credit",
                        createdBy: "agent",
                        creationSource: "mcp",
                      },
                    } as OrchestrationV2ThreadProjection),
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.type);
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([provider]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const usage = yield* service.usageLimits(scope, { providerInstanceId: codexInstanceId });
          assert.equal(
            usage.providers[0]?.accountUnavailable?.reason,
            formatOutOfCredit(creditFailure, 0),
          );
          const capabilities = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
          });
          assert.deepEqual(capabilities.providers[0]?.accountUnavailable, {
            reason: formatOutOfCredit(creditFailure, 0),
          });
          const result = yield* service.createThreads(scope, {
            threads: [
              {
                title: "Retry credit",
                target: {
                  providerInstanceId: codexInstanceId,
                  model: "gpt-5.4",
                  userNamedModel: true,
                },
              },
            ],
          });
          assert.equal(result.threads[0]?.providerInstanceId, codexInstanceId);
          assert.equal(
            result.threads[0]?.notice,
            `${formatOutOfCredit(creditFailure, 0)} Empty: it runs once you send it a message.`,
          );
          assert.include(dispatched, "thread.create");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each([
    "usage_limit",
    "billing_error",
    "subscription_error",
    "authentication_error",
    "permission_error",
  ] as const)(
    "exposes %s in capabilities and refuses an explicit choice without rerouting",
    (kind) =>
      Effect.gen(function* () {
        const account = {
          reason:
            kind === "usage_limit" ? "Usage limit reached." : "Account access needs attention.",
          recheckAt: "2999-01-01T00:00:00.000Z",
        };
        const provider = {
          ...providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          recentFailure: {
            kind,
            message: account.reason,
            occurredAt: "2000-01-01T00:00:00.000Z",
            resetAt: account.recheckAt,
          },
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
            hasReceipt: () => Effect.succeed(false),
            dispatch: () => Effect.die("Unavailable accounts must fail before dispatch"),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({
            getProviders: Effect.succeed([provider]),
            refreshInstance: () => Effect.die("An account failure must fail fast without probing"),
          }),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.capabilities(scope);
          assert.deepEqual(result.providers[0]?.accountUnavailable, account);
          assert.isFalse(result.providers[0]?.canRunChildTask);
          assert.deepEqual(result.providers[0]?.models, []);
          const detail = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
          });
          assert.deepEqual(
            detail.providers[0]?.models.map((model) => model.id),
            ["gpt-5.4"],
          );
          const error = yield* service
            .delegateTask(scope, {
              task: "Check this diff",
              clientRequestId: `account-${kind}`,
              mode: "async",
              target: {
                providerInstanceId: codexInstanceId,
                model: "gpt-5.4",
                userNamedModel: true,
              },
            })
            .pipe(Effect.flip);
          assert.equal(error.code, "account_unavailable");
          assert.equal(error.message, `${account.reason} Recheck ${account.recheckAt}.`);
          // Expiry permits a new pick even when no foreground probe has run.
          yield* TestClock.setTime(Date.parse(account.recheckAt));
          const recovered = yield* service.capabilities(scope);
          assert.isUndefined(recovered.providers[0]?.accountUnavailable);
          // Able to run again: the default is left out.
          assert.isUndefined(recovered.providers[0]?.canRunChildTask);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each(["ordinary", "newer queued model", "ambiguous grader"] as const)(
    "gradeTasks saves grades only for finished tasks owned by the caller and never fails (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const taskId = NodeId.make(
          `node:delegated-task:${encodeURIComponent("command:mcp:session:delegate-task:grade")}`,
        );
        const grades: Array<readonly [NodeId, RecordedGrade & { runTaskId?: NodeId }]> = [];
        let done = false;
        let failed = false;
        let output: "none" | "message" | "item" | "unrelated" = "none";
        let childThread: Partial<OrchestrationV2ThreadProjection["thread"]> = {
          title: "graded child",
        };
        const resultRunId = RunId.make("graded-child-run");
        const instanceId =
          scenario === "ordinary" ? codexInstanceId : ProviderInstanceId.make("opencode");
        const caller = { ...scope, thread: { ...scope.thread!, providerInstanceId: instanceId } };
        const grader = { instanceId, family: "codex" };
        const graderParent = (tasks: ReadonlyArray<unknown>) => {
          const parent = parentProjection(tasks, { instanceId, model: "gpt-5.4" });
          if (scenario === "ordinary") return parent;
          const active = parent.runs[0]!;
          return {
            ...parent,
            runs: [
              active,
              {
                ...active,
                id: RunId.make("next-model"),
                ordinal: 2,
                status:
                  scenario === "ambiguous grader" ? ("waiting" as const) : ("queued" as const),
                modelSelection: { ...active.modelSelection, model: "claude-sonnet-4" },
              },
            ],
          };
        };
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(SubagentRankings)({
            gradeMany: (entries) =>
              entries.some((grade) => grade.score === 1)
                ? Effect.fail(new SubagentRankingsError({ operation: "grade", message: "no run" }))
                : Effect.sync(() => {
                    for (const { taskId, ...grade } of entries) grades.push([taskId, grade]);
                    return {
                      unmatched: entries.flatMap((grade) =>
                        grade.runTaskId === "unranked-original" ? [grade.taskId] : [],
                      ),
                    };
                  }),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: (threadId) =>
              Effect.sync(() =>
                threadId === parentThreadId
                  ? graderParent([
                      {
                        id: taskId,
                        threadId: parentThreadId,
                        childThreadId,
                        origin: "app_owned",
                        status: failed ? "failed" : done ? "completed" : "running",
                        result: failed
                          ? "Claude gave up after repeated API errors."
                          : done
                            ? "done"
                            : null,
                        providerInstanceId: codexInstanceId,
                        model: "gpt-5.4",
                        completionDelivery: { state: "acknowledged" },
                      },
                    ])
                  : ({
                      ...childProjection,
                      thread: { ...childProjection.thread, ...childThread },
                      messages:
                        output === "message" || output === "unrelated"
                          ? [
                              {
                                id: MessageId.make("grade-output"),
                                runId:
                                  output === "unrelated"
                                    ? RunId.make("unrelated-graded-run")
                                    : resultRunId,
                                role: "assistant",
                                text: "Work completed before the outage",
                                updatedAt: DateTime.makeUnsafe("2026-11-06T00:00:00Z"),
                              },
                            ]
                          : [],
                      turnItems:
                        output === "item"
                          ? [
                              {
                                runId: resultRunId,
                                type: "assistant_message",
                                text: "Work completed",
                                ordinal: 1,
                              },
                            ]
                          : [],
                      runs: [
                        {
                          id: resultRunId,
                          ordinal: 1,
                          delegatedTaskId: taskId,
                          status: failed ? "failed" : "completed",
                        },
                        {
                          id: RunId.make("unrelated-graded-run"),
                          ordinal: 2,
                          delegatedTaskId: NodeId.make("unrelated-task"),
                          status: "completed",
                          startedAt: DateTime.makeUnsafe("2026-11-06T00:00:00Z"),
                        },
                      ],
                    } as unknown as OrchestrationV2ThreadProjection),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const grade = { score: 4, note: "Good fix" };
          // Early, unknown or unsaveable grades are skipped without an error.
          yield* service.gradeTasks(caller, [{ taskId, ...grade }]);
          done = true;
          yield* service.gradeTasks(caller, [
            { taskId: NodeId.make("another-task"), ...grade },
            { taskId, score: 1 },
          ]);
          assert.deepEqual(grades, []);
          const feedback = yield* service.gradeTasks(caller, [
            { taskId, ...grade, note: "x".repeat(81) },
            { taskId: "bad", score: 0 },
            null,
          ]);
          assert.deepEqual(feedback, {
            saved: 1,
            skipped: [{ taskId: "bad", reason: "invalid grade" }, { reason: "invalid grade" }],
          });
          if (scenario === "ambiguous grader") {
            assert.deepEqual(grades, [[taskId, { ...grade, note: "x".repeat(80) }]]);
            return;
          }
          assert.deepEqual(grades, [[taskId, { ...grade, note: "x".repeat(80), grader }]]);
          yield* service.gradeTasks(caller, undefined);
          assert.equal(grades.length, 1);
          const gradedByHandle = yield* service.gradeTasks(caller, [
            { taskId: taskReference(taskId), score: 10 },
          ]);
          assert.equal(gradedByHandle.saved, 1);
          assert.deepEqual(grades[1], [taskId, { score: 10, grader }]);
          assert.equal(
            (yield* service.gradeTasks(caller, [{ taskId: "grade", score: 9 }])).saved,
            1,
          );
          assert.deepEqual(grades[2], [taskId, { score: 9, grader }]);
          // A run the provider cut short is not rated, whatever it wrote before it ended.
          failed = true;
          for (const written of ["none", "unrelated", "message", "item"] as const) {
            output = written;
            assert.deepEqual(yield* service.gradeTasks(caller, [{ taskId, score: 2 }]), {
              saved: 0,
              skipped: [{ taskId, reason: "ended on a provider failure" }],
            });
          }
          failed = false;
          assert.deepEqual(
            yield* service.gradeTasks(caller, [{ taskId: taskReference(taskId), score: 1 }]),
            {
              saved: 0,
              skipped: [{ taskId: taskReference(taskId), reason: "save failed" }],
            },
          );
          // A follow-up continues the child its original task forked, so its grade names that run.
          const original = NodeId.make("original-task");
          childThread = { title: "graded child", forkedFrom: { type: "node", nodeId: original } };
          assert.equal(
            (yield* service.gradeTasks(caller, [{ taskId: taskReference(taskId), score: 5 }]))
              .saved,
            1,
          );
          assert.deepEqual(grades.at(-1), [taskId, { score: 5, runTaskId: original, grader }]);
          // One whose original run is not ranked is reported, not silently kept.
          childThread = {
            title: "graded child",
            forkedFrom: { type: "node", nodeId: NodeId.make("unranked-original") },
          };
          assert.deepEqual(yield* service.gradeTasks(caller, [{ taskId, score: 5 }]), {
            saved: 0,
            skipped: [{ taskId, reason: "not ranked" }],
          });
          childThread = { title: "Council: gpt-6.2-sol" };
          const before = grades.length;
          assert.deepEqual(yield* service.gradeTasks(caller, [{ taskId, score: 5 }]), {
            saved: 0,
            skipped: [{ taskId, reason: "not ranked" }],
          });
          assert.equal(grades.length, before);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect("adds exact-model run evidence without filtering or reordering the catalog", () =>
    Effect.gen(function* () {
      const providers = [
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
        providerSnapshot({
          instanceId: ProviderInstanceId.make("other"),
          driver: ProviderDriverKind.make("codex"),
          model: "gpt-5.4",
        }),
      ];
      const yourRuns = "4 runs · 0% done · 1.0/5 · 👍0 👎4 · 21m median";
      let hasData = false;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(SubagentRankings)({
          getSnapshot: () =>
            Effect.sync(() => ({
              models: hasData
                ? [
                    {
                      instanceId: codexInstanceId,
                      model: "gpt-5.4",
                      family: "codex",
                      yourRuns,
                      byKind: [{ kind: "ui", yourRuns: "3 runs · 3 rated · 10/10" }],
                    },
                  ]
                : [],
              thumbs: [],
            })),
        }),
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer(providers),
        adapterRegistryLayer(providers.map((provider) => provider.instanceId)),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const empty = yield* service.capabilities(scope);
        assert.isFalse("yourRuns" in empty.providers[0]!.models[0]!);
        hasData = true;
        const result = yield* service.capabilities(scope);
        assert.deepEqual(
          result.providers.map((provider) => provider.models.map((model) => model.id)),
          [["gpt-5.4"], ["gpt-5.4"]],
        );
        assert.equal(result.providers[0]!.models[0]!.yourRuns, yourRuns);
        const ui = yield* service.capabilities(scope, { taskKind: "ui" });
        assert.equal(ui.providers[0]!.models[0]!.yourRuns, "ui · 3 runs · 3 rated · 10/10");
        assert.deepEqual(ui.providers[1], result.providers[1]);
        const review = yield* service.capabilities(scope, { taskKind: "review" });
        assert.equal(
          review.providers[0]!.models[0]!.yourRuns,
          "No review runs · overall " + yourRuns,
        );
        assert.deepEqual(result.providers[1]!.models, empty.providers[1]!.models);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect.each(["steer", "promoted_queued_to_steer", "cancel", "ack failure"])(
    "council acknowledges only returned results on %s",
    (intent) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<OrchestrationV2StoredEvent>({ replay: 16 });
        const prefix = "c".repeat(240);
        const started = yield* Deferred.make<void>();
        const tasks: OrchestrationV2ThreadProjection["subagents"][number][] = [];
        const commands: OrchestrationV2ServerCommand[] = [];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: (id) =>
              Effect.succeed(
                intent === "promoted_queued_to_steer" && id.includes(`${prefix}%3Acouncil-`),
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadShell: () =>
              Effect.succeed(liveThreadShell(parentThreadId, { activeRunId: parentRunId })),
            getThreadRecords: (id) =>
              Effect.sync(() => {
                if (id === parentThreadId) return parentProjection(tasks);
                const task = tasks.find((task) => task.childThreadId === id)!;
                return {
                  ...childProjection,
                  thread: { id },
                  runs: [
                    {
                      id: RunId.make(`run:${id}`),
                      ordinal: 1,
                      status: task.status,
                      startedAt: DateTime.makeUnsafe(0),
                      completedAt: task.status === "completed" ? DateTime.makeUnsafe(1) : null,
                    },
                  ],
                } as unknown as OrchestrationV2ThreadProjection;
              }),
            recoverDelegatedTask: () => Effect.void,
            delegatedTaskResultPending: () => Effect.succeed(false),
            streamStoredEventsFrom: (input) =>
              Stream.fromPubSub(events).pipe(
                Stream.filter(
                  (stored) =>
                    stored.sequence > (input?.afterSequence ?? 0) &&
                    stored.event.threadId === input!.threadId &&
                    stored.event.type === input!.eventType,
                ),
              ),
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (
                  intent === "ack failure" &&
                  command.type === "delegated_task.completion-delivery.acknowledge" &&
                  command.taskId === tasks[0]!.id
                ) {
                  return yield* Effect.fail(
                    new OrchestratorProjectionError({ threadId: parentThreadId }),
                  );
                }
                if (command.type !== "delegated_task.request")
                  return { sequence: 1, storedEvents: [] } as never;
                const index = tasks.length;
                const task = {
                  id: NodeId.make(`node:council-${index}`),
                  threadId: parentThreadId,
                  runId: parentRunId,
                  parentNodeId,
                  origin: "app_owned",
                  driver: "codex",
                  childThreadId: ThreadId.make(`thread:council-${index}`),
                  providerInstanceId: codexInstanceId,
                  prompt: command.task,
                  model: command.modelSelection.model,
                  status: index === 0 || intent === "ack failure" ? "completed" : "running",
                  result:
                    index === 0
                      ? "Use a queue."
                      : intent === "ack failure"
                        ? "Call directly."
                        : null,
                } as unknown as OrchestrationV2ThreadProjection["subagents"][number];
                tasks.push(task);
                if (tasks.length === 2) yield* Deferred.succeed(started, undefined);
                return {
                  sequence: 1,
                  storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const question = {
            question: "Queue or direct calls?",
            members: [
              { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
              { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            ],
            clientRequestId: `${prefix}a`,
          };
          const waiting = yield* service.council(scope, question).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          assert.deepEqual(
            commands.flatMap((command) =>
              command.type === "delegated_task.request" ? [command.teamBoard] : [],
            ),
            [false, false],
          );
          const acknowledgements = () =>
            commands.flatMap((command) =>
              command.type === "delegated_task.completion-delivery.acknowledge"
                ? [[command.taskId, command.observedByRunId]]
                : [],
            );
          if (intent === "ack failure") {
            const result = yield* Fiber.join(waiting);
            assert.deepEqual(
              result.answers.map((answer) => answer.answer),
              ["Use a queue.", "Call directly."],
            );
            assert.sameDeepMembers(
              acknowledgements(),
              tasks.map((task) => [task.id, parentRunId]),
            );
            return;
          }
          if (intent === "cancel") {
            // One member finished and another is still running when the client disconnects.
            yield* TestClock.adjust("1 second");
            yield* Fiber.interrupt(waiting);
            assert.isTrue(
              commands.some(
                (command) =>
                  command.type === "delegated_task.wake-policy" && command.taskId === tasks[1]!.id,
              ),
            );
            assert.deepEqual(
              acknowledgements(),
              [],
              "a council result never returned to the caller was acknowledged",
            );
            return;
          }
          yield* PubSub.publish(events, {
            sequence: 2,
            event: {
              type: "turn-item.updated",
              threadId: parentThreadId,
              payload: {
                type: "user_message",
                runId: parentRunId,
                createdBy: "user",
                creationSource: "web",
                status: "completed",
                inputIntent: intent,
              },
            },
          } as OrchestrationV2StoredEvent);
          const result = yield* Fiber.join(waiting);
          assert.deepEqual(
            result.answers.map((answer) => [answer.status, answer.answer, answer.waitTimedOut]),
            [
              ["completed", "Use a queue.", false],
              ["running", null, false],
            ],
          );
          assert.deepEqual(acknowledgements(), [[tasks[0]!.id, parentRunId]]);
          assert.include(result.note, "Read the user's new message now.");
          assert.include(result.note, "1 member is still answering and will wake you when done.");
          assert.isTrue(
            commands.some(
              (command) =>
                command.type === "delegated_task.wake-policy" &&
                command.taskId === tasks[1]!.id &&
                command.completionWake === "always",
            ),
          );
          if (intent === "promoted_queued_to_steer") {
            const starts = commands.filter((command) => command.type === "delegated_task.request");
            assert.equal(starts.length, 2);
            assert.isTrue(
              starts.every((command) => command.commandId.includes(`${prefix}%3Acouncil-`)),
            );
          } else {
            const starts = () =>
              commands
                .filter((command) => command.type === "delegated_task.request")
                .map((command) => command.commandId);
            const original = starts();
            yield* service.council(scope, { ...question, clientRequestId: `${prefix}b` });
            yield* service.council(scope, question);
            const ids = starts();
            assert.equal(original.length, 2);
            assert.equal(new Set(ids.slice(0, 4)).size, 4);
            assert.deepEqual(ids.slice(4), original);
          }
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  /** What one council member is doing when the lead reads it. */
  type CouncilMember =
    | { readonly is: "answered"; readonly text: string }
    | { readonly is: "failed"; readonly message: string }
    | { readonly is: "paused"; readonly resetAt: string }
    | { readonly is: "unreadable" }
    | { readonly is: "asking" };

  const askCouncil = (members: ReadonlyArray<CouncilMember>) =>
    Effect.gen(function* () {
      const tasks: Array<
        OrchestrationV2ThreadProjection["subagents"][number] & { readonly member: CouncilMember }
      > = [];
      const child = (task: (typeof tasks)[number]) => {
        const runId = RunId.make(`run:${task.childThreadId}`);
        const { member } = task;
        const failure =
          member.is === "failed"
            ? { class: "provider_error", message: member.message }
            : member.is === "paused"
              ? { class: "usage_limit", message: "Limit reached.", resetAt: member.resetAt }
              : undefined;
        return {
          ...childProjection,
          thread: {
            id: task.childThreadId,
            worktreePath: null,
            ...(member.is === "paused"
              ? {
                  limitRecovery: {
                    runId,
                    resetAt: member.resetAt,
                    autoResume: true,
                    delegated: { resetAt: member.resetAt, planName: "Codex Pro" },
                  },
                }
              : {}),
          },
          runs: [
            {
              id: runId,
              ordinal: 1,
              status:
                member.is === "asking"
                  ? "running"
                  : member.is === "answered"
                    ? "completed"
                    : "failed",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: member.is === "asking" ? null : DateTime.makeUnsafe(1),
            },
          ],
          turnItems:
            failure === undefined
              ? []
              : [{ id: "error", type: "error", status: "failed", runId, ordinal: 1, failure }],
          runtimeRequests:
            member.is === "asking"
              ? [
                  {
                    id: RuntimeRequestId.make("request:council"),
                    kind: "user_input",
                    status: "pending",
                    nodeId: NodeId.make("node:council-question"),
                    responseCapability: { type: "live" },
                  },
                ]
              : [],
        } as unknown as OrchestrationV2ThreadProjection;
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadShell: () =>
            Effect.succeed(liveThreadShell(parentThreadId, { activeRunId: parentRunId })),
          getThreadRecords: (id) =>
            Effect.gen(function* () {
              if (id === parentThreadId) return parentProjection(tasks);
              const task = tasks.find((task) => task.childThreadId === id)!;
              if (task.member.is === "unreadable")
                return yield* new OrchestratorProjectionError({ threadId: id });
              return child(task);
            }),
          recoverDelegatedTask: () => Effect.void,
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () => Stream.never,
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type !== "delegated_task.request")
                return { sequence: 1, storedEvents: [] } as never;
              const index = tasks.length;
              const member = members[index]!;
              const task = {
                id: NodeId.make(`node:council-${index}`),
                threadId: parentThreadId,
                runId: parentRunId,
                parentNodeId,
                origin: "app_owned",
                driver: "codex",
                childThreadId: ThreadId.make(`thread:council-${index}`),
                providerInstanceId: codexInstanceId,
                model: command.modelSelection.model,
                status:
                  member.is === "answered"
                    ? "completed"
                    : member.is === "failed"
                      ? "failed"
                      : "running",
                result:
                  member.is === "answered"
                    ? member.text
                    : member.is === "failed"
                      ? member.message
                      : null,
                member,
              } as unknown as (typeof tasks)[number];
              tasks.push(task);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      return yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const asked = yield* service
          .council(scope, {
            question: "Queue or direct calls?",
            members: members.map(() => ({
              providerInstanceId: codexInstanceId,
              model: "gpt-5.4",
            })),
          })
          .pipe(Effect.forkChild);
        yield* Effect.repeat(Effect.yieldNow, { times: 200 });
        // Longer than a council waits: a member it still waits for reads as timed out.
        yield* TestClock.adjust("16 minutes");
        return yield* Fiber.join(asked);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    });

  it.effect("a council does not wait for a member whose plan is used up, and says until when", () =>
    Effect.gen(function* () {
      const resetAt = "2999-01-01T05:00:00.000Z";
      const { answers, note } = yield* askCouncil([
        { is: "answered", text: "Use a queue." },
        { is: "paused", resetAt },
      ]);
      assert.isFalse(answers[1]!.waitTimedOut);
      assert.equal(answers[1]!.status, "paused");
      assert.equal(
        answers[1]!.error,
        `Codex Pro is out of usage until ${resetAt}; it answers after that.`,
      );
      assert.include(note, "1 member is out of usage (see error)");
      assert.notInclude(note, "still answering");
    }),
  );

  it.effect("a council passes on a member's question instead of calling it still answering", () =>
    Effect.gen(function* () {
      const { answers, note } = yield* askCouncil([
        { is: "answered", text: "Use a queue." },
        { is: "asking" },
      ]);
      assert.isFalse(answers[1]!.waitTimedOut);
      assert.deepEqual(answers[1]!.pendingRequests, [
        { id: RuntimeRequestId.make("request:council"), kind: "user_input", label: "user_input" },
      ]);
      assert.include(note, "1 member asks something and waits for the reply");
      assert.notInclude(note, "still answering");
    }),
  );

  it.effect("a council keeps an accepted member's id if its status cannot be read", () =>
    Effect.gen(function* () {
      const { answers, note } = yield* askCouncil([
        { is: "answered", text: "Use a queue." },
        { is: "unreadable" },
      ]);
      assert.equal(answers[0]?.answer, "Use a queue.");
      assert.equal(answers[1]?.taskId, "node:council-1");
      assert.equal(answers[1]?.status, "unknown");
      assert.include(answers[1]!.error, "task_status");
      assert.include(note, "task_status");
      assert.notInclude(note, "gave no answer");
      assert.notInclude(note, "still answering");
    }),
  );

  it.effect("a council never hands over a failure as a member's answer", () =>
    Effect.gen(function* () {
      const some = yield* askCouncil([
        { is: "answered", text: "Use a queue." },
        { is: "failed", message: "Model overloaded." },
      ]);
      assert.deepEqual(
        some.answers.map(({ status, answer, error }) => [status, answer, error]),
        [
          ["completed", "Use a queue.", undefined],
          ["failed", null, "Model overloaded."],
        ],
      );
      assert.include(some.note, "1 member gave no answer; tell the user which.");
      const none = yield* askCouncil([
        { is: "failed", message: "Model overloaded." },
        { is: "failed", message: "Signed out." },
      ]);
      assert.equal(none.note, "2 members gave no answer; tell the user which.");
    }),
  );

  it.effect("a council pages an answer too long for the lead", () =>
    Effect.gen(function* () {
      const { answers } = yield* askCouncil([
        { is: "answered", text: "é".repeat(100_000) },
        { is: "answered", text: "Use a queue." },
      ]);
      assert.equal(answers[0]!.answer, "é".repeat(8_192));
      assert.equal(answers[0]!.nextSummaryOffset, 8_192);
      assert.isUndefined(answers[1]!.nextSummaryOffset);
    }),
  );

  it.effect.each([
    "steer",
    "promoted_queued_to_steer",
    "unrelated thread",
    "server restart",
    "server restart after a crash damaged the list of watches",
  ])("thread waits return current state on a caller %s", (intent) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const started = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const notified = yield* Deferred.make<ThreadManagementService.ThreadManagementSendInput>();
      const restart = intent.startsWith("server restart");
      if (intent.endsWith("damaged the list of watches")) {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(`${stateDir}/thread-completion-watches.json`, '[{"callerThr');
      }
      const unrelated = intent === "unrelated thread" || restart;
      const firstSend = yield* Deferred.make<ThreadManagementService.ThreadManagementSendInput>();
      let waits = 0;
      let sends = 0;
      const commands: OrchestrationV2ServerCommand[] = [];
      const task = {
        id: taskId,
        childThreadId,
        threadId: parentThreadId,
        runId: parentRunId,
        status: "running",
        origin: "app_owned",
      };
      const childRun = {
        id: RunId.make("run:thread-wait-child"),
        ordinal: 1,
        status: "running",
        ...(unrelated ? {} : { delegatedTaskId: taskId }),
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          hasReceipt: () => Effect.succeed(false),
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id, { activeRunId: parentRunId })),
          getThreadRecords: () => Effect.succeed(parentProjection(unrelated ? [] : [task])),
          getProjectThreadRecords: () =>
            Effect.succeed({
              ...childProjection,
              thread: { ...parentProjection([]).thread, id: childThreadId },
              runs: [childRun],
            } as unknown as OrchestrationV2ThreadProjection),
          streamStoredEventsFrom: () => Stream.fromQueue(events),
          waitForThread: ({ timeoutMs }) =>
            Effect.suspend(() => {
              // Asks where the chat stands, as the real wait does when its time is up.
              if (timeoutMs === 1)
                return Effect.succeed({
                  threadId: childThreadId,
                  run: childRun,
                  timedOut: true,
                } as unknown as ThreadManagementService.ThreadManagementWaitResult);
              if (++waits === 1)
                return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
              return Deferred.await(completed).pipe(
                Effect.as({
                  threadId: childThreadId,
                  run: { ...childRun, status: "completed" },
                  timedOut: false,
                } as unknown as ThreadManagementService.ThreadManagementWaitResult),
              );
            }),
          sendToThread: (input) =>
            Effect.suspend(() => {
              if (restart && ++sends === 1) {
                return Deferred.succeed(firstSend, input).pipe(
                  Effect.andThen(
                    new ThreadManagementService.ThreadManagementProjectionLoadError({
                      projectId: input.projectId,
                      threadId: input.threadId,
                      cause: "fixture transient failure",
                    }),
                  ),
                );
              }
              return Deferred.succeed(notified, input).pipe(Effect.as({} as never));
            }),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {} as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const runWait = Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .waitForThread(scope, { threadId: childThreadId })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Queue.offer(events, {
          sequence: 1,
          event: {
            type: "turn-item.updated",
            threadId: parentThreadId,
            payload: {
              type: "user_message",
              runId: parentRunId,
              createdBy: "user",
              creationSource: "web",
              status: "completed",
              inputIntent: unrelated ? "steer" : intent,
            },
          },
        } as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.equal(result.runId, childRun.id);
        assert.equal(result.status, "running");
        assert.isFalse(result.timedOut);
        assert.include(result.notice ?? "", "Read the user's new message now.");
        if (unrelated && !restart) {
          yield* Deferred.succeed(completed, undefined);
          const notification = yield* Deferred.await(notified);
          assert.equal(notification.threadId, parentThreadId);
          assert.equal(notification.mode, "auto");
          assert.include(notification.text, "completed");
          assert.equal(commands.length, 0);
          return;
        }
        if (restart) return;
        assert.isTrue(
          commands.some(
            (command) =>
              command.type === "delegated_task.wake-policy" &&
              command.taskId === taskId &&
              command.completionWake === "always",
          ),
        );
      });
      const baseLayer = restart
        ? layerOrchestratorService.pipe(
            Layer.provide(OrchestratorMcpService.layerThreadCompletionWatchStore),
          )
        : layerOrchestratorService;
      const layer = baseLayer.pipe(
        Layer.updateService(Crypto.Crypto, (crypto) =>
          unrelated
            ? {
                ...crypto,
                randomUUIDv4: () =>
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "Crypto",
                      method: "randomUUIDv4",
                    }),
                  ),
              }
            : crypto,
        ),
        Layer.provide(dependencies),
      );
      yield* runWait.pipe(Effect.provide(layer), Effect.scoped);
      if (restart) {
        yield* Effect.gen(function* () {
          yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* Deferred.succeed(completed, undefined);
          const first = yield* Deferred.await(firstSend).pipe(
            Effect.timeout("30 seconds"),
            TestClock.withLive,
          );
          yield* TestClock.adjust("5 seconds");
          const notification = yield* Deferred.await(notified);
          assert.equal(notification.threadId, parentThreadId);
          assert.equal(notification.commandId, first.commandId);
          assert.equal(notification.messageId, first.messageId);
          assert.include(notification.text, "completed");
        }).pipe(Effect.provide(layer), Effect.scoped);
      }
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "thread-wait-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  // A lead that stopped waiting for a chat, mostly because its user wrote, relies on this message.
  it.effect.each([
    "the chat is deleted",
    "the message is refused once",
    "the message is refused for good",
  ])("the wake after a thread wait ends when %s", (end) =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const file = `${stateDir}/thread-completion-watches.json`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const runId = RunId.make("run:watched");
      const watch = {
        callerThreadId: parentThreadId,
        projectId: ProjectId.make("project:watched"),
        threadId: childThreadId,
        runId,
      };
      yield* fs.writeFileString(file, JSON.stringify([watch]));
      const refused = new Set<string>();
      const delivered: Array<ThreadManagementService.ThreadManagementSendInput> = [];
      const attempts: string[] = [];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadShell: (id) =>
            Effect.succeed(
              id === childThreadId && end === "the chat is deleted"
                ? null
                : {
                    ...liveThreadShell(id),
                  },
            ),
          waitForThread: () =>
            end === "the chat is deleted"
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId: watch.projectId,
                    threadId: childThreadId,
                  }),
                )
              : Effect.succeed({
                  threadId: childThreadId,
                  run: { id: runId, ordinal: 1, status: "completed" },
                  timedOut: false,
                } as never),
          sendToThread: (input) =>
            Effect.suspend(() => {
              attempts.push(input.commandId);
              const always = end !== "the message is refused once" && end.includes("refused");
              // The first refusal is recorded, so the same command is refused from then on.
              if (end !== "the chat is deleted" && (always || attempts.length === 1))
                refused.add(input.commandId);
              if (refused.has(input.commandId))
                return Effect.fail(
                  new OrchestratorCommandPreviouslyRejectedError({
                    commandId: input.commandId,
                    commandType: "message.dispatch",
                    detail: "refused",
                  }),
                );
              delivered.push(input);
              return Effect.succeed({} as never);
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        yield* OrchestratorMcpService.OrchestratorMcpService;
        // The watch leaves the list once it is over, so a restart does not start it again.
        for (let tries = 0; tries < 200; tries++) {
          if ((yield* fs.readFileString(file)) === "[]") break;
          yield* TestClock.adjust("5 seconds");
          yield* TestClock.withLive(Effect.sleep("5 millis"));
        }
      }).pipe(
        Effect.provide(
          layerOrchestratorService.pipe(
            Layer.provide(OrchestratorMcpService.layerThreadCompletionWatchStore),
            Layer.provide(dependencies),
          ),
        ),
        Effect.scoped,
      );
      assert.equal(yield* fs.readFileString(file), "[]");
      assert.isAtMost(attempts.length, 3);
      assert.deepEqual(
        delivered.map(({ threadId, text, mode }) => ({ threadId, text, mode })),
        end === "the chat is deleted"
          ? [
              {
                threadId: parentThreadId,
                text: `Thread ${childThreadId} is gone, so it won't finish.`,
                mode: "auto",
              },
            ]
          : end === "the message is refused once"
            ? [
                {
                  threadId: parentThreadId,
                  text: `Thread ${childThreadId} completed. Read it with t3_thread_read.`,
                  mode: "queue",
                },
              ]
            : [],
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "thread-wake-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect.each([
    "parent completion",
    "nested child completion",
    "child run completion",
    "child question",
    "Node fetch's 300 s idle timeout",
    "a cancelled tools/call",
    "a steer",
    "a promoted queued steer",
  ] as const)("a task wait still returns on %s", (wake) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const steers = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const dispatched: Array<string> = [];
      const subscribed = yield* Deferred.make<void>();
      const nestedId = NodeId.make("node:mcp-wait-nested");
      const childRunId = RunId.make("run:mcp-wait-child");
      const childRootId = NodeId.make("node:mcp-wait-child-root");
      const eventThreadId = wake === "parent completion" ? parentThreadId : childThreadId;
      const eventType =
        wake === "child run completion"
          ? "run.updated"
          : wake === "child question"
            ? "runtime-request.updated"
            : "subagent.updated";
      const terminal = wake.endsWith("completion");
      let ready = false;
      const task = () => ({
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        providerInstanceId: codexInstanceId,
        driver: "codex",
        childThreadId,
        model: "gpt-5.4",
        status: ready && terminal ? "completed" : "running",
        result: ready && wake === "parent completion" ? "done" : null,
      });
      const child = () =>
        ({
          ...childProjection,
          runs: [
            {
              id: childRunId,
              ordinal: 1,
              status:
                wake === "nested child completion" || (ready && terminal) ? "completed" : "running",
              startedAt: DateTime.makeUnsafe(0),
              completedAt: ready && terminal ? DateTime.makeUnsafe(1) : null,
            },
          ],
          subagents:
            wake === "nested child completion"
              ? [{ id: nestedId, status: ready ? "completed" : "running" }]
              : [],
          nodes: [{ id: childRootId, runId: childRunId }],
          turnItems:
            ready && !terminal
              ? [
                  {
                    type: "user_input_request",
                    requestId: "request:mcp-wait-answer",
                    questions: [{ header: "Choose target" }],
                  },
                ]
              : [],
          runtimeRequests:
            ready && !terminal
              ? [
                  {
                    id: "request:mcp-wait-answer",
                    nodeId: childRootId,
                    kind: wake === "child question" ? "user_input" : "command",
                    status: "pending",
                    responseCapability: { type: "live" },
                    createdAt: DateTime.makeUnsafe(0),
                  },
                ]
              : [],
        }) as unknown as OrchestrationV2ThreadProjection;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId, _fields, filter) =>
            Effect.sync(() => {
              if (threadId === parentThreadId) return parentProjection([task()]);
              const projection = child();
              return {
                ...projection,
                turnItems: projection.turnItems.filter(
                  (item) =>
                    filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(item.type),
                ),
              };
            }),
          getThreadEventSequence: () => Effect.succeed(0),
          getThreadShell: () =>
            Effect.succeed(liveThreadShell(parentThreadId, { activeRunId: parentRunId })),
          recoverDelegatedTask: () => Effect.void,
          delegatedTaskResultPending: () => Effect.succeed(false),
          streamStoredEventsFrom: (input) =>
            input?.threadId === parentThreadId && input.eventType === "turn-item.updated"
              ? Stream.fromQueue(steers)
              : input?.threadId === eventThreadId && input.eventType === eventType
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.fromQueue(events)),
                  )
                : Stream.never,
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return {
                sequence: 1,
                storedEvents: [{ event: { type: "subagent.updated", payload: task() } }],
              } as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const waiting = yield* service
          .delegateTask(scope, { task: "Review the change.", mode: "wait" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(subscribed);
        if (wake === "Node fetch's 300 s idle timeout") {
          // Nothing is written during the wait, so undici drops the call at 300 s, before any handle.
          const beforeClientTimeout = yield* Fiber.join(waiting).pipe(
            Effect.timeoutOption(Duration.seconds(299)),
            Effect.forkChild,
          );
          yield* TestClock.adjust(Duration.seconds(299));
          const result = yield* Fiber.join(beforeClientTimeout);
          assert.isTrue(
            Option.isSome(result),
            "a wait without timeoutMs was still silent at 299 s, so a Node MCP client loses the taskId",
          );
          if (Option.isSome(result)) assert.isTrue(result.value.waitTimedOut);
          return;
        }
        if (wake === "a cancelled tools/call") {
          // A steered Claude parent cancels the tools/call, which interrupts this fiber.
          yield* Fiber.interrupt(waiting);
          assert.include(
            dispatched,
            "delegated_task.wake-policy",
            "a cancelled blocking delegation left the task settled_only, so its result never reaches the still-live parent run",
          );
          return;
        }
        if (wake === "a steer" || wake === "a promoted queued steer") {
          yield* Queue.offer(steers, {
            sequence: 2,
            event: {
              type: "turn-item.updated",
              threadId: parentThreadId,
              payload: {
                type: "user_message",
                runId: parentRunId,
                createdBy: "user",
                creationSource: "web",
                status: "completed",
                inputIntent: wake === "a steer" ? "steer" : "promoted_queued_to_steer",
              },
            },
          } as OrchestrationV2StoredEvent);
          const result = yield* Fiber.join(waiting);
          assert.equal(result.status, "running");
          assert.isUndefined(result.waitTimedOut);
          assert.include(result.notice ?? "", "Read the user's new message now.");
          assert.include(dispatched, "delegated_task.wake-policy");
          return;
        }
        ready = true;
        if (wake === "parent completion") {
          yield* Queue.offer(events, {
            sequence: 2,
            event: {
              type: "subagent.updated",
              threadId: parentThreadId,
              payload: { ...task(), id: nestedId },
            },
          } as unknown as OrchestrationV2StoredEvent);
        }
        yield* Queue.offer(events, {
          sequence: 3,
          event: {
            type: eventType,
            threadId: eventThreadId,
            payload: { id: wake === "parent completion" ? taskId : nestedId },
          },
        } as unknown as OrchestrationV2StoredEvent);
        const result = yield* Fiber.join(waiting);
        assert.isUndefined(result.waitTimedOut);
        if (terminal) {
          assert.equal(result.status, "completed");
          if (wake === "parent completion") assert.equal(result.summary, "done");
        } else {
          assert.equal(result.status, "running");
          assert.isTrue(result.hasPendingQuestion);
          assert.deepEqual(result.pendingRequests, [
            {
              id: RuntimeRequestId.make("request:mcp-wait-answer"),
              kind: "user_input",
              label: "Choose target",
            },
          ]);
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect(
    "advertises orchestration capability from registered adapters rather than a driver allowlist",
    () =>
      Effect.gen(function* () {
        const disabledAntigravityInstanceId = ProviderInstanceId.make("antigravity-alt");
        const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
        const forkShadow = yield* buildUnavailableProviderSnapshot({
          driverKind: "forkOnly",
          instanceId: forkOnlyInstanceId,
          reason: "Driver 'forkOnly' is not registered in this build.",
          checkedAt: "2026-09-13T00:00:00.000Z",
        });
        let providers: ReadonlyArray<ServerProvider> = [
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("pi"),
            driver: ProviderDriverKind.make("pi"),
            model: "pi-model",
          }),
          providerSnapshot({
            instanceId: ProviderInstanceId.make("acpRegistry"),
            driver: ProviderDriverKind.make("acpRegistry"),
            model: "acp-model",
          }),
          // Antigravity has a live orchestration adapter through the provider
          // instance registry even though no adapter driver entry exists in
          // the static built-in list.
          providerSnapshot({
            instanceId: antigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
          }),
          // A second Antigravity instance whose adapter resolves but whose
          // provider state still blocks delegation.
          providerSnapshot({
            instanceId: disabledAntigravityInstanceId,
            driver: ProviderDriverKind.make("antigravity"),
            model: "ant-model",
            enabled: false,
          }),
          forkShadow,
        ];
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed(parentProjection([])),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({
            getProviders: Effect.sync(() => providers),
          }),
          adapterRegistryLayer([
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
            disabledAntigravityInstanceId,
          ]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const capabilities = yield* service.capabilities(scope);
          const byId = new Map(
            capabilities.providers.map((provider) => [provider.providerInstanceId, provider]),
          );
          for (const provider of providers) {
            assert.deepEqual(
              byId.get(provider.instanceId)?.models.map((model) => model.id),
              provider.enabled && provider.instanceId !== forkOnlyInstanceId
                ? provider.models.map((model) => model.slug)
                : [],
            );
          }

          providers = providers.map((provider) => ({
            ...provider,
            models: [
              ...provider.models,
              {
                slug: `${provider.driver}/custom-model-after-refresh`,
                name: "Custom model",
                isCustom: true,
                capabilities: null,
              },
            ],
          }));
          const refreshed = yield* service.capabilities(scope);
          for (const provider of providers) {
            assert.deepEqual(
              refreshed.providers
                .find((entry) => entry.providerInstanceId === provider.instanceId)
                ?.models.map((model) => model.id),
              provider.enabled && provider.instanceId !== forkOnlyInstanceId
                ? provider.models.map((model) => model.slug)
                : [],
            );
          }

          for (const instanceId of [
            codexInstanceId,
            ProviderInstanceId.make("claudeAgent"),
            ProviderInstanceId.make("pi"),
            ProviderInstanceId.make("acpRegistry"),
            antigravityInstanceId,
          ]) {
            const entry = byId.get(instanceId);
            assert.isDefined(entry);
            // Runnable providers leave out the defaults.
            assert.isUndefined(entry!.canRunChildTask, `expected ${instanceId} to run child tasks`);
            assert.isUndefined(entry!.constraints);
          }

          const guessed = yield* service
            .capabilities(scope, { providerInstanceId: ProviderInstanceId.make("claude") })
            .pipe(Effect.flip);
          assert.include(guessed.message, 'No provider "claude". Use one of: ');
          assert.include(guessed.message, "claudeAgent");
          assert.notInclude(guessed.message, disabledAntigravityInstanceId);

          const disabled = byId.get(disabledAntigravityInstanceId);
          assert.isDefined(disabled);
          assert.isFalse(disabled!.canRunChildTask);
          assert.deepEqual(disabled!.constraints, ["Provider instance is disabled."]);

          const fork = byId.get(forkOnlyInstanceId);
          assert.isDefined(fork);
          assert.isFalse(fork!.canRunChildTask);
          assert.lengthOf(fork!.constraints ?? [], 1);
          const detailedFork = yield* service.capabilities(scope, {
            providerInstanceId: forkOnlyInstanceId,
          });
          const forkConstraints = detailedFork.providers[0]?.constraints ?? [];
          assert.isTrue(
            forkConstraints.includes("No V2 provider adapter is registered."),
            `expected missing-adapter constraint, got ${forkConstraints.join(" | ")}`,
          );
          assert.isTrue(
            forkConstraints.includes("Driver 'forkOnly' is not registered in this build."),
          );
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  describe("usage limits", () => {
    const now = "2026-10-16T12:00:00.000Z";
    const limits = {
      checkedAt: "2026-10-16T11:59:00.000Z",
      credentialFingerprint: "private-credential-identity",
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5-hour",
          usedPercent: 35,
          resetsAt: "2026-10-16T14:10:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 70,
          resetsAt: "2026-10-18T12:00:00.000Z",
        },
        { id: "other", kind: "other", label: "Extra usage", usedPercent: 5 },
      ],
      resetCredits: {
        availableCount: 2,
        nextExpiresAt: "2026-11-01T00:00:00.000Z",
        nextCreditId: "redemption-id",
      },
    } as const;
    const codex: ServerProvider = {
      ...providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
      }),
      displayName: "Personal Codex",
      usageLimits: limits,
    };
    const unavailable: ServerProvider = {
      ...providerSnapshot({
        instanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
      }),
      usageLimits: {
        checkedAt: "2026-10-16T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed", message: "Cached probe failed." },
      },
    };
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Quota hub",
      checkedAt: now,
      accounts: [
        { id: "pooled-codex", driver: ProviderDriverKind.make("codex"), usageLimits: limits },
      ],
    };
    const usageLayer = (
      providers: readonly ServerProvider[],
      sources: readonly UsageLimitSourceSnapshot[] = [],
      refreshStale: Effect.Effect<void> = Effect.void,
    ) =>
      layerOrchestratorMcpWithoutScratch.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            layerThreadManagementMock({
              mayHaveThreadLink: () => Effect.succeed(false),
              getThreadRecords: () => Effect.succeed(parentProjection([])),
            }),
            mockProviderRegistry({
              getProviders: Effect.succeed(providers),
              // The registry decides which stale readings to re-probe; the tool only asks it.
              getProvidersForUsageLimits: () => Effect.succeed(providers),
              refresh: () => Effect.die("usage_limits must not refresh providers itself"),
              refreshInstance: () => Effect.die("usage_limits must not refresh providers itself"),
            }),
            Layer.mock(UsageLimitSources.UsageLimitSources)({
              current: Effect.succeed(sources),
              refresh: Effect.die("usage_limits must not refresh sources"),
              refreshStale,
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({}),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
            ServerSettings.layerTest(),
          ),
        ),
      );

    it.effect("asks the sources for a new reading when theirs is old", () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make(0);
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          yield* service.usageLimits(scope, {});
        }).pipe(
          Effect.provide(
            usageLayer(
              [codex],
              [source],
              Ref.update(asked, (count) => count + 1),
            ),
          ),
        );
        assert.equal(yield* Ref.get(asked), 1);
      }),
    );

    it.effect("reads cached windows, reset times and credits without credential identities", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now));
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.usageLimits(scope, {});
        assert.equal(result.createdAt, now);
        assert.lengthOf(result.providers, 1);
        const provider = result.providers[0]!;
        assert.equal(provider.providerInstanceId, codexInstanceId);
        assert.equal(provider.driver, "codex");
        assert.equal(provider.displayName, "Personal Codex");
        assert.equal(provider.checkedAt, limits.checkedAt);
        assert.isFalse(provider.stale);
        assert.isUndefined(provider.unavailable);
        assert.deepEqual(
          provider.windows.map((window) => [window.label, window.usedPercent, window.resetsAt]),
          [
            ["5-hour", 35, "2026-10-16T14:10:00.000Z"],
            ["Weekly", 70, "2026-10-18T12:00:00.000Z"],
            ["Extra usage", 5, undefined],
          ],
        );
        assert.deepEqual(provider.resetCredits, {
          availableCount: 2,
          nextExpiresAt: "2026-11-01T00:00:00.000Z",
        });
        assert.notInclude(JSON.stringify(result), "private-credential-identity");
        assert.notInclude(JSON.stringify(result), "redemption-id");
      }).pipe(Effect.provide(usageLayer([codex]))),
    );

    it.effect("keeps unavailable readings and excludes disabled or unreported instances", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now));
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.usageLimits(scope, {});
        assert.lengthOf(result.providers, 1);
        assert.deepEqual(result.providers[0]?.unavailable, {
          reason: "probeFailed",
          message: "Cached probe failed.",
        });
        assert.equal(result.providers[0]?.checkedAt, "2026-10-16T11:00:00.000Z");
        assert.isTrue(result.providers[0]?.stale);
      }).pipe(
        Effect.provide(
          usageLayer([
            unavailable,
            { ...codex, enabled: false },
            providerSnapshot({
              instanceId: ProviderInstanceId.make("pi"),
              driver: ProviderDriverKind.make("pi"),
            }),
          ]),
        ),
      ),
    );

    it.effect(
      "filters by instance identity without including sibling instances or pooled accounts",
      () =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.usageLimits(scope, { providerInstanceId: codexInstanceId });
          assert.deepEqual(
            result.providers.map((provider) => provider.providerInstanceId),
            [codexInstanceId],
          );
          assert.deepEqual(result.sources, []);
          // An empty answer would read like a provider without limits.
          const missing = yield* service
            .usageLimits(scope, { providerInstanceId: ProviderInstanceId.make("missing") })
            .pipe(Effect.flip);
          assert.equal(
            missing.message,
            `No provider "missing". Use one of: ${codexInstanceId}, ${unavailable.instanceId}, codex-work.`,
          );
        }).pipe(
          Effect.provide(
            usageLayer(
              [codex, unavailable, { ...codex, instanceId: ProviderInstanceId.make("codex-work") }],
              [source],
              Effect.die("A single provider must not wait for unrelated quota sources"),
            ),
          ),
        ),
    );

    it.effect(
      "includes cached CLIProxy accounts and source failures separately from runnable instances",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(now));
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.usageLimits(scope, {});
          assert.lengthOf(result.sources, 2);
          assert.equal(result.sources[0]?.sourceId, "hub");
          assert.isFalse(result.sources[0]?.stale);
          assert.equal(result.sources[0]?.accounts[0]?.accountId, "pooled-codex");
          assert.equal(
            result.sources[0]?.accounts[0]?.windows[0]?.resetsAt,
            "2026-10-16T14:10:00.000Z",
          );
          assert.equal(result.sources[0]?.accounts[0]?.resetCredits?.availableCount, 2);
          assert.equal(result.sources[1]?.unavailable, "Hub unreachable.");
          assert.isTrue(result.sources[1]?.stale);
        }).pipe(
          Effect.provide(
            usageLayer(
              [codex],
              [
                source,
                {
                  ...source,
                  id: UsageLimitSourceId.make("offline-hub"),
                  accounts: [],
                  checkedAt: "2026-10-16T11:00:00.000Z",
                  error: "Hub unreachable.",
                },
              ],
            ),
          ),
        ),
    );

    it.effect("marks old readings and expired windows stale without projecting a reset", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(now));
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.usageLimits(scope, {});
        assert.isTrue(result.providers[0]?.stale);
        assert.equal(result.providers[0]?.windows[0]?.usedPercent, 35);
        assert.equal(result.providers[0]?.windows[0]?.resetsAt, "2026-10-16T11:59:00.000Z");
        assert.isTrue(result.providers[1]?.stale);
      }).pipe(
        Effect.provide(
          usageLayer([
            {
              ...codex,
              usageLimits: {
                ...limits,
                windows: [{ ...limits.windows[0], resetsAt: "2026-10-16T11:59:00.000Z" }],
              },
            },
            {
              ...codex,
              instanceId: ProviderInstanceId.make("old-codex"),
              usageLimits: { ...limits, checkedAt: "2026-10-16T11:00:00.000Z" },
            },
          ]),
        ),
      ),
    );

    it.effect("requires the same orchestration capability as the provider catalog", () =>
      Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .usageLimits({ ...scope, capabilities: new Set() }, {})
          .pipe(Effect.flip);
        assert.equal(error.code, "capability_denied");
      }).pipe(Effect.provide(usageLayer([codex]))),
    );
  });

  it.effect("leaves models the user hid out of the capability catalog", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: ["gpt-5.4-mini", "my-model"], modelOrder: [] },
          },
        }),
        providerRegistryLayer([
          {
            ...codex,
            models: [
              ...codex.models,
              { slug: "gpt-5.4-mini", name: "Mini", isCustom: false, capabilities: null },
              // Custom models cannot be hidden, matching the client pickers.
              { slug: "my-model", name: "Mine", isCustom: true, capabilities: null },
            ],
          },
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        assert.deepEqual(
          capabilities.providers[0]?.models.map((model) => model.id),
          ["gpt-5.4", "my-model"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("marks only the models their provider says cannot read images", () =>
    Effect.gen(function* () {
      const model = (slug: string, imageInput?: boolean) => ({
        slug,
        name: slug,
        family: `fixture-${slug}`,
        isCustom: false,
        capabilities: imageInput === undefined ? null : { optionDescriptors: [], imageInput },
      });
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models: [model("text-only", false), model("sees", true), model("unsaid")],
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([provider]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const capabilities = yield* service.capabilities(scope);
        assert.deepEqual(
          capabilities.providers[0]?.models.map((entry) => [entry.id, entry.images]),
          [
            ["text-only", false],
            ["sees", undefined],
            ["unsaid", undefined],
          ],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("pages a large live model catalog and returns options only on request", () =>
    Effect.gen(function* () {
      // One family each, so none is an older version of another.
      const models = Array.from({ length: 125 }, (_, index) => ({
        slug: `model-${index}`,
        name: `Model ${index}`,
        family: `fixture-${index}`,
        isCustom: index === 124,
        capabilities: {
          ...(index === 0 ? { audioInput: true } : {}),
          contextWindow: 900000,
          optionDescriptors: [{ id: "effort", label: "Effort", type: "boolean" as const }],
        },
      }));
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([provider]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const first = yield* service.capabilities(scope);
        assert.lengthOf(first.providers[0]!.models, 6);
        assert.isUndefined(first.providers[0]!.models[0]!.options);
        assert.isUndefined(first.providers[0]!.models[0]!.contextWindow);
        assert.equal(first.providers[0]!.totalModels, 125);
        const listening = first.providers[0]!.models.filter((m) => m.audio);
        assert.deepEqual(
          listening.map((m) => m.id),
          ["model-0"],
        );
        assert.isUndefined(listening[0]?.audioVideo);
        assert.isBelow(JSON.stringify(first).length, 10_000);
        const ids: string[] = [];
        let cursor: number | undefined = 0;
        while (cursor !== undefined) {
          const page: OrchestratorMcpCapabilitiesResult = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
            cursor,
            limit: 50,
          });
          ids.push(...page.providers[0]!.models.map((model) => model.id));
          cursor = page.providers[0]!.nextCursor;
        }
        assert.deepEqual(
          ids,
          models.map((model) => model.slug),
        );
        const search = yield* service.capabilities(scope, {
          providerInstanceId: codexInstanceId,
          modelSearch: "model-124",
          includeOptions: true,
        });
        assert.deepEqual(
          search.providers[0]!.models.map((model) => model.id),
          ["model-124"],
        );
        assert.isUndefined(search.providers[0]!.nextCursor);
        assert.deepEqual(
          search.providers[0]!.models[0]!.options,
          models[124]!.capabilities.optionDescriptors,
        );
        assert.equal(search.providers[0]!.models[0]!.contextWindow, 900000);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("lists favorites first, then the picker's custom order", () =>
    Effect.gen(function* () {
      const models = Array.from({ length: 30 }, (_, index) => ({
        slug: `model-${index}`,
        name: `Model ${index}`,
        family: `fixture-${index}`,
        isCustom: false,
        capabilities: { optionDescriptors: [] },
      }));
      const provider = {
        ...providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
        models,
      };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest({
          favorites: [
            { provider: codexInstanceId, model: "model-29" },
            { provider: ProviderInstanceId.make("other"), model: "model-1" },
            { provider: codexInstanceId, model: "model-25" },
          ],
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: [], modelOrder: ["model-27", "model-25"] },
          },
        }),
        providerRegistryLayer([provider]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.capabilities(scope, { limit: 4 });
        assert.deepEqual(
          result.providers[0]!.models.map((model) => model.id),
          ["model-29", "model-25", "model-27", "model-0"],
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }),
  );

  it.effect("marks a model the same provider offers a newer version of", () =>
    Effect.gen(function* () {
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-6.1-sol",
      });
      const catalog = (hiddenModels: ReadonlyArray<string>, modelSearch?: string) =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return (yield* service.capabilities(
            scope,
            modelSearch === undefined ? {} : { modelSearch },
          )).providers[0]?.models.map((model) => [model.id, model.supersededBy ?? null]);
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  layerThreadManagementMock({
                    mayHaveThreadLink: () => Effect.succeed(false),
                    getThreadRecords: () => Effect.succeed(parentProjection([])),
                  }),
                  ServerSettings.layerTest({
                    providerModelPreferences: {
                      [codexInstanceId]: { hiddenModels: [...hiddenModels], modelOrder: [] },
                    },
                  }),
                  providerRegistryLayer([
                    {
                      ...codex,
                      models: [
                        ...codex.models,
                        {
                          slug: "gpt-6-astra",
                          name: "GPT-6-Astra",
                          isCustom: false,
                          capabilities: null,
                        },
                        {
                          slug: "gpt-6-sol",
                          name: "GPT-6-Sol",
                          isCustom: false,
                          capabilities: null,
                        },
                      ],
                    },
                  ]),
                  adapterRegistryLayer([codexInstanceId]),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                ),
              ),
            ),
          ),
        );
      // The default listing leaves the old version out; a search that names it finds it.
      assert.deepEqual(yield* catalog([]), [
        ["gpt-6.1-sol", null],
        ["gpt-6-astra", null],
      ]);
      assert.deepEqual(yield* catalog([], "sol"), [
        ["gpt-6.1-sol", null],
        ["gpt-6-sol", "gpt-6.1-sol"],
      ]);
      // Hiding a successor must not silently make an old version current.
      assert.deepEqual(yield* catalog(["gpt-6.1-sol"]), [["gpt-6-astra", null]]);
      assert.deepEqual(yield* catalog(["gpt-6.1-sol"], "sol"), [["gpt-6-sol", "gpt-6.1-sol"]]);
    }),
  );

  it.effect("accepts an Antigravity model id with a thinking suffix", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Survey the kernels.",
        title: null,
        model: "gpt-6-sol",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const antigravityId = ProviderInstanceId.make("antigravity");
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-6.1-sol",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? {
                    ...parentProjection(delegated ? [task] : []),
                    thread: {
                      ...parentProjection([]).thread,
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-6-sol" },
                    },
                  }
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          assertProviderInstanceEnabled: () => Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        mockProviderRegistry({
          getProviders: Effect.sync(() => [
            codex,
            {
              ...providerSnapshot({
                instanceId: antigravityId,
                driver: ProviderDriverKind.make("antigravity"),
              }),
              models: [
                {
                  slug: "gemini-4-neon",
                  name: "Gemini 4 Neon",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "thought_level",
                        role: "reasoning",
                        label: "Thinking",
                        type: "select",
                        options: [
                          { id: "medium", label: "Medium" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest({
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: ["gpt-6.1-sol"], modelOrder: [] },
          },
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Antigravity 1.3 names a model with its thinking level appended; the agent accepts it.
        const cases = [
          {
            options: undefined,
            expected: [{ id: "thought_level", value: "high" }],
          },
          {
            // An explicit level overrides the suffix.
            options: [{ id: "thought_level", value: "medium" }],
            expected: [{ id: "thought_level", value: "medium" }],
          },
          // Empty options clear the selection, the suffix's included.
          { options: [], expected: [] },
        ];
        for (const [index, { options, expected }] of cases.entries()) {
          yield* service.delegateTask(scope, {
            task: "Survey the kernels.",
            target: {
              providerInstanceId: antigravityId,
              model: "gemini-4-neon-high",
              ...(options === undefined ? {} : { options }),
            },
            mode: "async",
            clientRequestId: `delegate-antigravity-suffix-${index}`,
          });
          const commands = yield* Ref.get(dispatched);
          assert.deepEqual((commands.at(-1) as { modelSelection: unknown }).modelSelection, {
            instanceId: antigravityId,
            model: "gemini-4-neon",
            options: expected,
          });
        }
        const unknownLevel = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: antigravityId, model: "gemini-4-neon-max" },
            mode: "async",
            clientRequestId: "delegate-antigravity-unknown-level",
          })
          .pipe(Effect.flip);
        assert.equal(unknownLevel.code, "model_unavailable");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("refuses an older model version unless the user named it", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Survey the kernels.",
        title: null,
        model: "gpt-6-sol",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      let pruneOldModel = false;
      let emptyCatalog = false;
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-6.1-sol",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? {
                    ...parentProjection(delegated ? [task] : []),
                    thread: {
                      ...parentProjection([]).thread,
                      modelSelection: { instanceId: codexInstanceId, model: "gpt-6-sol" },
                    },
                  }
                : childProjection,
            ),
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          assertProviderInstanceEnabled: () => Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        mockProviderRegistry({
          getProviders: Effect.sync(() => [
            {
              ...codex,
              models: emptyCatalog
                ? []
                : [
                    ...codex.models,
                    ...(!pruneOldModel
                      ? [
                          {
                            slug: "gpt-6-sol",
                            name: "GPT-6-Sol",
                            isCustom: false,
                            capabilities: null,
                          },
                        ]
                      : []),
                    {
                      slug: "gpt-legacy",
                      name: "Legacy",
                      isCustom: false,
                      isLegacy: true,
                      capabilities: null,
                    },
                    {
                      slug: "gpt-gone",
                      name: "Gone",
                      isCustom: false,
                      isLegacy: true,
                      unavailableReason: "Model gpt-gone has been deprecated.",
                      capabilities: null,
                    },
                  ],
              version: "0.130.0",
              updateRequiredModels: [
                { slug: "gpt-7-sol", name: "GPT-7-Sol", minVersion: "0.140.0" },
              ],
            },
            providerSnapshot({
              instanceId: ProviderInstanceId.make("acpRegistry_devin"),
              driver: ProviderDriverKind.make("acpRegistry"),
              model: "swe-2-1-medium",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, ProviderInstanceId.make("acpRegistry_devin")]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest({
          providerModelPreferences: {
            [codexInstanceId]: { hiddenModels: ["gpt-6.1-sol"], modelOrder: [] },
          },
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const refused = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-6-sol" },
            mode: "async",
            clientRequestId: "delegate-older-model-1",
          })
          .pipe(Effect.flip);
        assert.equal(refused.code, "model_unavailable");
        assert.include(refused.message, "use gpt-6.1-sol");
        assert.equal((yield* Ref.get(dispatched)).length, 0);

        const inherited = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            mode: "async",
            clientRequestId: "delegate-inherited-older",
          })
          .pipe(Effect.flip);
        assert.equal(inherited.code, "model_unavailable");
        assert.include(inherited.message, "use gpt-6.1-sol");
        const legacy = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-legacy" },
            mode: "async",
            clientRequestId: "delegate-legacy-model",
          })
          .pipe(Effect.flip);
        assert.equal(legacy.code, "model_unavailable");
        assert.include(legacy.message, "concrete valid reason");
        // A model whose provider said it is gone is refused with the provider's words.
        const gone = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-gone" },
            mode: "async",
            clientRequestId: "delegate-gone-model",
          })
          .pipe(Effect.flip);
        assert.equal(gone.code, "model_unavailable");
        assert.include(gone.message, "failed as gone: Model gpt-gone has been deprecated.");
        assert.equal((yield* Ref.get(dispatched)).length, 0);
        const listed = (yield* service.capabilities(scope)).providers[0]!.models;
        assert.notInclude(
          listed.map((model) => model.id),
          "gpt-gone",
        );
        assert.deepInclude(
          (yield* service.capabilities(scope, { modelSearch: "gone" })).providers[0]!.models,
          {
            id: "gpt-gone",
            family: "codex:gone",
            isLegacy: true,
            label: "Gone",
            unavailable: "Model gpt-gone has been deprecated.",
          },
        );
        // A search lists only providers with a match, unless the provider was named.
        assert.deepEqual(
          (yield* service.capabilities(scope, { modelSearch: "no-such-model" })).providers,
          [],
        );
        assert.deepEqual(
          (yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
            modelSearch: "no-such-model",
          })).providers.map((provider) => [provider.providerInstanceId, provider.models]),
          [[codexInstanceId, []]],
        );

        const named = yield* service.delegateTask(scope, {
          task: "Survey the kernels.",
          target: { providerInstanceId: codexInstanceId, model: "gpt-6-sol", userNamedModel: true },
          mode: "async",
          clientRequestId: "delegate-older-model-2",
        });
        assert.equal(named.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        assert.equal(
          (commands[0] as { modelSelection: { model: string } }).modelSelection.model,
          "gpt-6-sol",
        );
        pruneOldModel = true;
        const removed = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            mode: "async",
            clientRequestId: "delegate-pruned-inherited",
          })
          .pipe(Effect.flip);
        assert.equal(removed.code, "model_unavailable");
        assert.include(removed.message, "orchestrator_capabilities");
        assert.include(removed.message, "Advertised: ");
        assert.notInclude(removed.message, "gpt-legacy");
        const prefixed = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: codexInstanceId, model: "openai/gpt-6.1-sol" },
            mode: "async",
            clientRequestId: "delegate-prefixed-model",
          })
          .pipe(Effect.flip);
        assert.equal(prefixed.code, "model_unavailable");
        assert.include(prefixed.message, "Did you mean gpt-6.1-sol?");
        const combinedInstanceModel = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { model: "acpRegistry_devin/swe-2-1-medium" },
            mode: "async",
            clientRequestId: "delegate-combined-instance-model",
          })
          .pipe(Effect.flip);
        assert.equal(combinedInstanceModel.code, "model_unavailable");
        assert.include(
          combinedInstanceModel.message,
          'Pass target.providerInstanceId: "acpRegistry_devin" and target.model: "swe-2-1-medium" separately.',
        );
        const otherProviderModel = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { model: "swe-2-1-medium" },
            mode: "async",
            clientRequestId: "delegate-other-provider-model",
          })
          .pipe(Effect.flip);
        assert.equal(otherProviderModel.code, "model_unavailable");
        assert.include(
          otherProviderModel.message,
          `Omitted providerInstanceId inherited ${codexInstanceId}; swe-2-1-medium is on acpRegistry_devin.`,
        );
        const updateRequired = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-7-sol" },
            mode: "async",
            clientRequestId: "delegate-update-required",
          })
          .pipe(Effect.flip);
        assert.equal(updateRequired.code, "model_unavailable");
        assert.include(updateRequired.message, "v0.130.0");
        assert.include(updateRequired.message, "v0.140.0 or newer");
        assert.equal((yield* Ref.get(dispatched)).length, 1);
        emptyCatalog = true;
        const unknown = yield* service
          .delegateTask(scope, {
            task: "Survey the kernels.",
            mode: "async",
            clientRequestId: "delegate-empty-inherited",
          })
          .pipe(Effect.flip);
        assert.equal(unknown.code, "model_unavailable");
        const custom = yield* service.delegateTask(scope, {
          task: "Survey the kernels.",
          target: { model: "my-custom-id", userNamedModel: true },
          mode: "async",
          clientRequestId: "delegate-user-custom",
        });
        assert.equal(custom.status, "running");
        assert.equal((yield* Ref.get(dispatched)).length, 2);
        assert.equal(
          ((yield* Ref.get(dispatched))[1] as { modelSelection: { model: string } }).modelSelection
            .model,
          "my-custom-id",
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect.each(["route", "instance"] as const)(
    "capabilities and delegation agree on family supersession across %s boundaries",
    (boundary) =>
      Effect.gen(function* () {
        const oldModel = "openai/gpt-6-sol";
        const newModel = "openrouter/openai/gpt-6.1-sol";
        const newerInstanceId =
          boundary === "instance" ? ProviderInstanceId.make("z-new") : codexInstanceId;
        const oldProvider = providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("opencode"),
          model: oldModel,
        });
        const newProvider = providerSnapshot({
          instanceId: newerInstanceId,
          driver: ProviderDriverKind.make("opencode"),
          model: newModel,
        });
        const providers =
          boundary === "instance"
            ? [oldProvider, newProvider]
            : [{ ...oldProvider, models: [...oldProvider.models, ...newProvider.models] }];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: () =>
              Effect.succeed(
                parentProjection([], { instanceId: codexInstanceId, model: oldModel }),
              ),
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            dispatch: () => Effect.die("superseded models must not dispatch"),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer(providers),
          adapterRegistryLayer(providers.map((provider) => provider.instanceId)),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const listed = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
          });
          assert.notInclude(
            listed.providers[0]!.models.map((model) => model.id),
            oldModel,
          );
          const catalog = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
            modelSearch: "gpt-6-sol",
          });
          assert.deepInclude(catalog.providers[0]!.models[0], {
            id: oldModel,
            supersededBy: newModel,
            supersededByProviderInstanceId: newerInstanceId,
          });
          const refused = yield* service
            .delegateTask(scope, {
              task: "Review",
              mode: "async",
              clientRequestId: `routed-old-${boundary}`,
            })
            .pipe(Effect.flip);
          assert.equal(refused.code, "model_unavailable");
          assert.include(refused.message, `use ${newModel}`);
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
      }),
  );

  it.effect.each(["only on a paid route", "still on trial, so that Auto uses both"] as const)(
    "a lead may name the user's model while its successor is %s",
    (where) =>
      Effect.gen(function* () {
        const current = "gpt-6-sol";
        const newer = "gpt-6.1-sol";
        const onTrial = where !== "only on a paid route";
        const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
        const codex = providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: current,
        });
        const providers = [
          onTrial
            ? { ...codex, models: [...codex.models, { ...codex.models[0]!, slug: newer }] }
            : codex,
          providerSnapshot({
            instanceId: ProviderInstanceId.make("opencode"),
            driver: ProviderDriverKind.make("opencode"),
            model: `openrouter/openai/${newer}`,
          }),
        ];
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadRecords: () =>
              Effect.succeed(parentProjection([], { instanceId: codexInstanceId, model: current })),
            hasReceipt: () => Effect.succeed(false),
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            dispatch: (command) =>
              Ref.update(dispatched, (all) => [...all, command]).pipe(
                Effect.as({ sequence: 1, storedEvents: [] }),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer(providers),
          adapterRegistryLayer(providers.map((provider) => provider.instanceId)),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const listed = yield* service.capabilities(scope, {
            providerInstanceId: codexInstanceId,
          });
          assert.deepEqual(
            listed.providers[0]!.models.map((model) => [model.id, model.supersededBy ?? null]),
            onTrial
              ? [
                  [current, null],
                  [newer, null],
                ]
              : [[current, null]],
          );
          // This mock keeps no task to report back, so what starts is what counts.
          yield* service
            .delegateTask(scope, {
              task: "Review",
              target: { providerInstanceId: codexInstanceId, model: current },
              mode: "async",
              clientRequestId: "current-on-plan",
            })
            .pipe(Effect.ignore);
          assert.deepEqual(
            (yield* Ref.get(dispatched)).map((command) =>
              "modelSelection" in command ? command.modelSelection?.model : command.type,
            ),
            [current],
          );
        }).pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(dependencies),
              Layer.provide(
                onTrial
                  ? Layer.succeed(ModelRoutingHook.ModelRoutingHook, {
                      enabled: true,
                      suggest: () => Effect.succeed(null),
                      shadowAutoDecision: () => Effect.void,
                      retiredVersions: () => new Map(),
                    })
                  : Layer.empty,
              ),
            ),
          ),
        );
      }),
  );

  it.effect("gives a recovery route for unadvertised models and mistaken task identifiers", () => {
    const requestId = "review-round";
    const recordedTaskId = NodeId.make(
      `node:delegated-task:${encodeURIComponent(`command:mcp:session:delegate-task:${requestId}`)}`,
    );
    const owned = {
      id: recordedTaskId,
      threadId: parentThreadId,
      origin: "app_owned",
      childThreadId,
      title: "Review the parser",
    };
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      layerThreadManagementMock({
        mayHaveThreadLink: () => Effect.succeed(false),
        hasReceipt: () => Effect.succeed(false),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === childThreadId
              ? childProjection
              : parentProjection([
                  owned,
                  { ...owned, id: NodeId.make("native-task-id"), origin: "native" },
                  {
                    ...owned,
                    id: NodeId.make("another-parents-task"),
                    threadId: ThreadId.make("other-parent"),
                  },
                ]),
          ),
        dispatch: () => Effect.die("invalid identifiers must not dispatch"),
      }),
      ServerSettings.layerTest(),
      providerRegistryLayer([
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "current-model",
        }),
      ]),
      adapterRegistryLayer([codexInstanceId]),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const modelError = yield* service
        .delegateTask(scope, {
          task: "Review the change.",
          target: { providerInstanceId: codexInstanceId, model: "retired-model" },
        })
        .pipe(Effect.flip);
      assert.equal(modelError.code, "model_unavailable");
      assert.include(modelError.message, "orchestrator_capabilities");
      assert.include(modelError.message, "including for inheritance");
      // The clientRequestId the agent chose finds its one task.
      const byRequestId = yield* service.taskStatus(scope, NodeId.make(requestId));
      assert.equal(byRequestId.taskId, taskReference(recordedTaskId));
      const byHandle = yield* service.taskStatus(scope, byRequestId.taskId);
      assert.equal(byHandle.taskId, byRequestId.taskId);
      assert.equal((yield* service.taskStatus(scope, recordedTaskId)).taskId, byHandle.taskId);
      const unknown = yield* service
        .taskStatus(scope, NodeId.make("unknown-task"))
        .pipe(Effect.flip);
      assert.include(
        unknown.message,
        `Available taskIds: ${taskReference(recordedTaskId)} (Review the parser).`,
      );
      assert.include(unknown.message, "unique clientRequestId");
      assert.include(unknown.message, "t3_thread_read");
      assert.notInclude(unknown.message, "native-task-id");
      assert.notInclude(unknown.message, "another-parents-task");
    }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
  });

  it.effect("refuses a worktree outside Git instead of sharing the parent's folder", () =>
    Effect.gen(function* () {
      const cwd = "/tmp/parent-without-git";
      const attempted: string[] = [];
      const dispatched: unknown[] = [];
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          execute: () => Effect.fail(new Error("not a git repository") as never),
          resolveCommit: (input) => {
            attempted.push(input.cwd);
            return Effect.fail(new Error("not a git repository") as never);
          },
        }),
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) => {
            dispatched.push(command);
            return Effect.fail(new Error("stop after dispatch") as never);
          },
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeed(Option.some({ workspaceRoot: cwd } as never)),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .delegateTask(scope, {
            task: "Review the code.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            isolation: "worktree",
            mode: "async",
            clientRequestId: "delegate-no-git",
          })
          .pipe(Effect.flip);
        // Nothing to isolate in a folder without Git, and no child starts there unasked.
        assert.equal(error.code, "invalid_request");
        assert.equal(error.message, noWorktreeRefusalMessage(cwd));
        assert.include(error.message, "repositoryPath");
        assert.deepEqual(attempted, [cwd]);
        assert.isEmpty(dispatched);
        // Asking for the folder itself still works: the same call with shared isolation dispatches.
        yield* service
          .delegateTask(scope, {
            task: "Review the code.",
            target: { providerInstanceId: codexInstanceId, model: "gpt-5.4" },
            isolation: "shared",
            mode: "async",
            clientRequestId: "delegate-no-git-shared",
          })
          .pipe(Effect.flip);
        assert.equal(dispatched.length, 1);
        assert.notProperty(dispatched[0], "workspaceStrategy");
      }).pipe(
        Effect.provide(
          layerOrchestratorMcpWithoutScratch.pipe(
            Layer.provide(Layer.mock(UsageLimitSources.UsageLimitSources)({})),
            Layer.provide(layerDependencies),
          ),
        ),
      );
    }),
  );

  it.effect("exposes a failed task's retryable provider failure to its parent", () => {
    const childRunId = RunId.make("run:capacity-task");
    const failure = {
      class: "provider_error" as const,
      code: "serverOverloaded",
      message: "The task is incomplete; retry it or choose another current model.",
      retryable: true,
    };
    const task = {
      id: taskId,
      threadId: parentThreadId,
      origin: "app_owned",
      childThreadId,
      providerInstanceId: codexInstanceId,
      status: "failed",
      result: failure.message,
      completionDelivery: { state: "acknowledged" },
    };
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      layerThreadManagementMock({
        mayHaveThreadLink: () => Effect.succeed(false),
        getThreadRecords: (threadId) =>
          Effect.succeed(
            threadId === parentThreadId
              ? parentProjection([task])
              : ({
                  ...childProjection,
                  runs: [{ id: childRunId, ordinal: 1, status: "failed", delegatedTaskId: taskId }],
                  turnItems: [{ type: "error", status: "failed", runId: childRunId, failure }],
                } as unknown as OrchestrationV2ThreadProjection),
          ),
      }),
      ServerSettings.layerTest(),
      providerRegistryLayer([]),
      adapterRegistryLayer([]),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.taskStatus(scope, taskId);
      assert.equal(result.status, "failed");
      assert.deepEqual(result.failure, failure);
    }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
  });

  it.effect.each([{ withEdits: true, isolation: "shared" as const }, { withEdits: true }])(
    "rejects a parent edits snapshot with shared isolation (%s)",
    (options) => {
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .delegateTask(scope, { task: "Work", ...options })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "already sees parent edits");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    },
  );

  const mockBaseBranchExecute =
    (expectedCwd: string, branch: string | undefined) => (input: GitVcsDriver.ExecuteGitInput) =>
      Effect.suspend(() => {
        if (input.operation !== "OrchestratorMcpService.delegateTask.baseBranch") {
          return Effect.die(new Error(`Unexpected git execute operation: ${input.operation}`));
        }
        assert.equal(input.cwd, expectedCwd);
        assert.deepEqual(input.args, ["symbolic-ref", "--quiet", "HEAD"]);
        assert.equal(input.allowNonZeroExit, true);
        return Effect.succeed({
          exitCode: branch === undefined ? 1 : 0,
          stdout: branch === undefined ? "" : `refs/heads/${branch}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        } as never);
      });

  it.effect.each(["dispatch", "admission"] as const)(
    "removes a parent edits snapshot when delegation is rejected at %s",
    (stage) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectory({ prefix: "t3-parent-edits-" });
        yield* Effect.addFinalizer(() =>
          fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
        );
        yield* fs.writeFileString(`${directory}/snapshot.patch`, "edits");
        let dispatches = 0;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(WorkflowsService.WorkflowsService)({
            delegate: (_threadId, _key, input, _inherited, execute) =>
              execute(
                { ...input },
                undefined,
                stage === "admission"
                  ? () =>
                      Effect.fail(
                        new WorkflowsError({ reason: "start", message: "Admission rejected" }),
                      )
                  : undefined,
              ),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: mockBaseBranchExecute("/repo", stage === "dispatch" ? "main" : undefined),
            discardParentEdits: (path) => fs.remove(path, { recursive: true }).pipe(Effect.orDie),
            captureParentEdits: () =>
              Effect.succeed({
                directory,
                baseCommit: "commit",
                fingerprint: "hash",
                skippedPaths: [],
              }),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed({ ...parentProjection([]), messages: [] }),
            dispatch: () =>
              Effect.sync(() => {
                dispatches++;
              }).pipe(
                Effect.andThen(
                  Effect.fail(new OrchestratorProjectionError({ threadId: parentThreadId })),
                ),
              ),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "test-model",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.some({ workspaceRoot: "/repo" } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const error = yield* service
            .delegateTask(scope, {
              task: "Work",
              isolation: "worktree",
              withEdits: true,
              target: { model: "test-model" },
              clientRequestId: "rejected-snapshot",
            })
            .pipe(Effect.flip);
          if (stage === "admission") assert.include(error.message, "Admission rejected");
          assert.equal(dispatches, stage === "admission" ? 0 : 1);
          assert.isFalse(yield* fs.exists(directory));
        }).pipe(
          Effect.provide(layerOrchestratorMcpWithoutScratch.pipe(Layer.provide(dependencies))),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["/accepted-snapshot", "/other-snapshot"])(
    "on interruption retains only the snapshot named by the durable receipt (%s)",
    (committedDirectory) =>
      Effect.gen(function* () {
        const committing = yield* Deferred.make<void>();
        const finishCommit = yield* Deferred.make<void>();
        let discarded = false;
        const dependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: mockBaseBranchExecute(
              "/repo",
              committedDirectory === "/accepted-snapshot" ? "main" : undefined,
            ),
            captureParentEdits: () =>
              Effect.succeed({
                directory: "/accepted-snapshot",
                baseCommit: "commit",
                fingerprint: "hash",
                skippedPaths: [],
              }),
            discardParentEdits: () =>
              Effect.sync(() => {
                discarded = true;
              }),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.succeed(false),
            getThreadRecords: () => Effect.succeed({ ...parentProjection([]), messages: [] }),
            dispatch: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(committing, undefined);
                yield* Deferred.await(finishCommit);
                return {
                  storedEvents: [
                    {
                      event: {
                        type: "run.created",
                        threadId: childThreadId,
                        payload: {
                          workspacePreparation: {
                            type: "worktree",
                            parentSnapshot: committedDirectory,
                          },
                        },
                      },
                    },
                  ],
                } as never;
              }).pipe(Effect.uninterruptible),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "test-model",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.some({ workspaceRoot: "/repo" } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const delegation = yield* service
            .delegateTask(scope, {
              task: "Work",
              isolation: "worktree",
              withEdits: true,
              target: { model: "test-model" },
              clientRequestId: "interrupted-snapshot",
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(committing);
          delegation.interruptUnsafe();
          yield* Deferred.succeed(finishCommit, undefined);
          yield* Fiber.await(delegation);
          assert.equal(discarded, committedDirectory !== "/accepted-snapshot");
        }).pipe(
          Effect.provide(layerOrchestratorMcpWithoutScratch.pipe(Layer.provide(dependencies))),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("ask_user preserves retries across upgrades without decoding unrelated history", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2ServerCommand[] = [];
      const legacyId = RuntimeRequestId.make(
        `runtime-request:ask-user:${encodeURIComponent(parentThreadId)}:legacy`,
      );
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const thread = idleThreadProjection(liveThreadShell(parentThreadId)).thread;
      yield* store.apply({
        id: EventId.make("ask:thread"),
        type: "thread.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("ask:run"),
        type: "run.created",
        threadId: parentThreadId,
        runId: parentRunId,
        occurredAt: now,
        payload: {
          id: parentRunId,
          threadId: parentThreadId,
          ordinal: 2,
          userMessageId: MessageId.make("ask:message"),
          rootNodeId: parentNodeId,
          activeAttemptId: null,
          providerThreadId: null,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          queuePosition: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("ask:legacy"),
        type: "runtime-request.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          id: legacyId,
          kind: "user_input",
          status: "resolved",
          nodeId: NodeId.make("old-question"),
          providerTurnId: null,
          nativeRequestRef: null,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: now,
        },
      });
      // A history read would try to decode these old rows and fail.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('old', ${parentThreadId}, 1, 'codex', 'completed', '2026-01-01', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_transfers
        (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
        VALUES ('old', 'source', ${parentThreadId}, 'subagent_result', 'completed', '2026-01-01', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('unrelated', ${parentThreadId}, 'old', 'user_input', 'resolved', '2026-01-01', '{}')`;
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (id, fields, filter) =>
            store
              .getThreadRecords(id, fields, filter)
              .pipe(
                Effect.mapError(
                  (cause) => new OrchestratorProjectionError({ threadId: id, cause }),
                ),
              ),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {} as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.askUser(scope, {
          questions: [{ question: "Which target?" }],
          clientRequestId: "ask-id",
        });
        assert.isAtMost(result.requestId.length, 25);
        const ask = (clientRequestId: string) =>
          service.askUser(scope, {
            questions: [{ question: "Which target?" }],
            clientRequestId,
          });
        assert.equal((yield* ask("ask-id")).requestId, result.requestId);
        assert.notEqual((yield* ask("another")).requestId, result.requestId);
        assert.equal((yield* ask("legacy")).requestId, legacyId);
        const command = commands[0];
        assert.equal(command?.type, "user_question.ask");
        if (command?.type === "user_question.ask") {
          assert.equal(result.requestId, command.requestId);
          assert.equal(result.status, "asked");
          assert.isUndefined(command.conditionalQuestions);
          assert.isFalse("conditionalQuestions" in command);
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
  );

  it.effect(
    "rejects invalid ask_user when conditions and steps valid ones without sending when on the card",
    () => {
      const commands: OrchestrationV2ServerCommand[] = [];
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              return {} as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const invalidCalls = [
          // 1. when on the first question
          [{ question: "First?", options: [{ label: "Yes" }], when: "Yes" }],
          // 2. blank when (including against literal "(Recommended)")
          [
            { question: "First?", options: [{ label: "(Recommended)" }] },
            { question: "Second?", when: "   " },
          ],
          [
            { question: "First?", options: [{ label: "Yes" }] },
            { question: "Second?", when: "" },
          ],
          // 3. when names no option label of any earlier question (missing or later)
          [
            { question: "First?", options: [{ label: "Yes" }] },
            { question: "Second?", when: "Maybe" },
          ],
          [
            { question: "First?", options: [{ label: "Yes" }] },
            { question: "Second?", when: "Later" },
            { question: "Third?", options: [{ label: "Later" }] },
          ],
        ];
        for (const questions of invalidCalls) {
          const error = yield* Effect.flip(service.askUser(scope, { questions }));
          assert.equal(error.code, "invalid_request");
          assert.equal(error.message, "when must be an option label of an earlier question.");
        }
        assert.equal(commands.length, 0);

        const valid = yield* service.askUser(scope, {
          clientRequestId: "ask-when-step-1",
          questions: [
            {
              question: "Deploy?",
              options: [{ label: "Yes (Recommended)" }, { label: "No" }],
            },
            { question: "Which target?", when: "Yes", important: true },
            { question: "Notes?" },
          ],
        });
        assert.equal(valid.status, "asked");
        assert.equal(commands.length, 1);
        const command = commands[0];
        assert.equal(command?.type, "user_question.ask");
        if (command?.type === "user_question.ask") {
          assert.deepEqual(
            command.questions.map((question) => question.id),
            ["q1", "q3"],
          );
          for (const cardQuestion of command.questions) {
            assert.isFalse("when" in cardQuestion);
          }
          assert.deepEqual(
            command.conditionalQuestions?.map((question) => ({
              id: question.id,
              when: question.when,
              waitsForUser: question.waitsForUser,
            })),
            [
              { id: "q1", when: undefined, waitsForUser: undefined },
              { id: "q2", when: "Yes", waitsForUser: true },
              { id: "q3", when: undefined, waitsForUser: undefined },
            ],
          );
        }
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    },
  );

  it.effect(
    "ask_user lets a subagent show images from its parent chat tree while refusing unrelated chats",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const rootId = ThreadId.make("ask-tree-root");
        const childId = ThreadId.make("ask-tree-child");
        const unrelatedId = ThreadId.make("ask-tree-other");
        const uuid = "55555555-5555-4555-8555-555555555555";
        const parentImg = path.join(attachmentsDir, `ask-tree-root-${uuid}.png`);
        const otherImg = path.join(attachmentsDir, `ask-tree-other-${uuid}.png`);
        const pngBytes = new Uint8Array(33);
        pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
        pngBytes.set(Buffer.from("IHDR"), 12);
        const view = new DataView(pngBytes.buffer);
        view.setUint32(16, 4);
        view.setUint32(20, 3);
        yield* fs.writeFile(parentImg, pngBytes);
        yield* fs.writeFile(otherImg, pngBytes);
        yield* Effect.addFinalizer(() =>
          Effect.forEach([parentImg, otherImg], (file) => fs.remove(file, { force: true })).pipe(
            Effect.ignore,
          ),
        );

        const baseProjection = parentProjection([]);
        const childLineage = {
          rootThreadId: rootId,
          parentThreadId: rootId,
          relationshipToParent: "subagent" as const,
        };
        const childProjection: OrchestrationV2ThreadProjection = {
          ...baseProjection,
          thread: {
            ...baseProjection.thread,
            id: childId,
            lineage: childLineage,
          },
          runs: baseProjection.runs.map((run) => ({ ...run, threadId: childId })),
        };
        const rootShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(rootId),
          lineage: { rootThreadId: rootId, parentThreadId: null, relationshipToParent: null },
        };
        const childShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(childId),
          lineage: childLineage,
        };
        const unrelatedShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(unrelatedId),
          lineage: { rootThreadId: unrelatedId, parentThreadId: null, relationshipToParent: null },
        };
        const allShells = [rootShell, childShell, unrelatedShell];
        const commands: OrchestrationV2ServerCommand[] = [];
        const dependencies = Layer.mergeAll(
          LocalFiles.layer,
          layerNoScratchFolders,
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadShell: (id) =>
              Effect.succeed(allShells.find((shell) => shell.id === id) ?? null),
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: allShells,
                archivedThreads: [],
              }),
            getThreadRecords: () => Effect.succeed(childProjection),
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return {} as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([]),
          adapterRegistryLayer([]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.none()),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ).pipe(Layer.provideMerge(NodeServices.layer));

        const subagentScope = {
          ...scope,
          thread: {
            ...scope.thread!,
            threadId: childId,
          },
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const ok = yield* service.askUser(subagentScope, {
            clientRequestId: "ask-parent-image",
            questions: [{ question: "Approve this screenshot?", image: parentImg }],
          });
          assert.equal(ok.status, "asked");
          assert.equal(commands.length, 1);
          const command = commands[0];
          assert.equal(command?.type, "user_question.ask");
          if (command?.type === "user_question.ask") {
            assert.equal(command.questions[0]?.image?.name, `ask-tree-root-${uuid}.png`);
          }

          const refused = yield* Effect.flip(
            service.askUser(subagentScope, {
              clientRequestId: "ask-other-image",
              questions: [{ question: "Other chat?", image: otherImg }],
            }),
          );
          assert.equal(refused.code, "invalid_request");
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(dependencies))));
      }).pipe(
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-ask-tree-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect.each([
    "pending",
    "saved",
    "file",
    "api_key",
    "declined",
    "cancelled",
    "new",
    "generated",
  ] as const)(
    "request_secret returns immediately and retries idempotently in state %s",
    (state) => {
      const commands: OrchestrationV2ServerCommand[] = [];
      const ref = SecretRef.make(`secret-ref:${"a".repeat(32)}`);
      const projection = parentProjection([]);
      const cardBase = {
        id: TurnItemId.make(
          `turn-item:secret-request:${encodeURIComponent(projection.thread.id)}:secret-id`,
        ),
        threadId: projection.thread.id,
        runId: RunId.make("an-earlier-run"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting" as const,
        title: "Test secret",
        startedAt: null,
        completedAt: null,
        updatedAt: projection.updatedAt,
        label: "Test secret",
        reason: "Needed later",
      };
      let card: OrchestrationV2TurnItem | undefined =
        state === "new" || state === "generated"
          ? undefined
          : {
              ...cardBase,
              type: "secret_request",
              secretStatus: state === "file" || state === "api_key" ? "saved" : state,
              ...(state === "file" ? { delivery: "file" as const } : {}),
              ...(state === "api_key" ? { apiKey: { name: ApiKeyName.make("FAKE_API_KEY") } } : {}),
            };
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: () =>
            Effect.sync(() => ({ ...projection, turnItems: card ? [card] : [] })),
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              if (command.type === "secret_request.record")
                card = { ...cardBase, ...command, id: command.turnItemId, type: "secret_request" };
              return {} as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({
          collect: ({ delivery }) =>
            Effect.succeed(
              delivery === "file"
                ? {
                    files: ["/private/tmp/secret-file"],
                    deletedAt: "2026-11-12T07:00:00.000Z",
                  }
                : { refs: [ref] },
            ),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const input = {
          label: "Test secret",
          reason: "Needed later",
          ...(state === "saved" ? { delivery: "secretRef" as const } : {}),
          ...(state === "generated" ? {} : { clientRequestId: "secret-id" }),
        };
        const first = yield* service.requestSecret(scope, input);
        const second = yield* service.requestSecret(scope, {
          ...input,
          ...(first.status === "asked" ? { clientRequestId: first.clientRequestId } : {}),
        });
        assert.deepEqual(first, second);
        assert.lengthOf(commands, state === "new" || state === "generated" ? 1 : 0);
        if (state === "generated") {
          assert.equal(first.status, "asked");
          if (first.status === "asked") assert.isNotEmpty(first.clientRequestId);
        } else if (state === "new" || state === "pending")
          assert.include(first, { status: "asked", clientRequestId: "secret-id" });
        else if (state === "file")
          assert.deepEqual(first, {
            status: "saved",
            file: "/private/tmp/secret-file",
            deletedAt: "2026-11-12T07:00:00.000Z",
          });
        else if (state === "api_key") assert.equal(first.status, "api_key_saved");
        else if (state === "saved") assert.deepEqual(first, { status: "saved", secretRef: ref });
        else assert.deepEqual(first, { status: state });
        // A shell needs a file far more often than a tool takes a ref.
        if (state === "new")
          assert.include(commands[0], { type: "secret_request.record", delivery: "file" });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    },
  );

  it.effect(
    "asks for one secret once per chat, whatever clientRequestId or delivery is used",
    () => {
      const cards: OrchestrationV2TurnItem[] = [];
      const commandIds: string[] = [];
      const collected: string[] = [];
      let gone = false;
      const projection = parentProjection([]);
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          // Yields like a real read, so concurrent requests can interleave.
          getThreadRecords: () =>
            Effect.yieldNow.pipe(Effect.map(() => ({ ...projection, turnItems: [...cards] }))),
          dispatch: (command) =>
            Effect.sync(() => {
              commandIds.push(command.commandId);
              if (command.type === "secret_request.record")
                cards.push({
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: cards.length,
                  status: "waiting",
                  title: command.label,
                  startedAt: null,
                  completedAt: null,
                  updatedAt: projection.updatedAt,
                  ...command,
                  id: command.turnItemId,
                  type: "secret_request",
                });
              return {} as never;
            }),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([]),
        adapterRegistryLayer([]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({
          collect: ({ turnItemId, delivery }) =>
            gone
              ? Effect.fail(new SecretRequestError({ reason: "value_gone" }))
              : Effect.sync(() => {
                  collected.push(`${turnItemId.split(":").at(-1)} ${delivery}`);
                  return { files: ["/private/tmp/secret-file"], deletedAt: "later" };
                }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );
      const answer = (secretStatus: "saved" | "declined") => {
        const card = cards.at(-1)!;
        cards[cards.length - 1] = { ...card, secretStatus } as OrchestrationV2TurnItem;
      };
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const ask = (
          label: string,
          clientRequestId: string,
          more: Partial<OrchestratorMcpRequestSecretInput> = {},
        ) =>
          service.requestSecret(scope, { label, reason: "Needed on Pi", clientRequestId, ...more });
        const name = "AUTOPILOT_ANTHROPIC_API_KEY";

        // Two calls at once find each other's card.
        const both = yield* Effect.all([ask(name, "a"), ask(`${name} (file for Pi)`, "b")], {
          concurrency: "unbounded",
        });
        assert.lengthOf(cards, 1);
        assert.deepEqual(
          both.map((result) => result.status === "asked" && result.clientRequestId),
          ["a", "a"],
        );
        assert.include(JSON.stringify(both[1]), "already has this card");

        answer("saved");
        const saved = yield* ask(`${name} (file delivery)`, "c");
        assert.include(saved, {
          status: "saved",
          clientRequestId: "a",
          file: "/private/tmp/secret-file",
        });
        assert.include(JSON.stringify(saved), "askAgain:true");
        assert.deepEqual(collected, ["a file"]);
        assert.lengthOf(cards, 1);
        // The card's own id collects it the other way, with no note to read.
        yield* ask(name, "a", { delivery: "secretRef" });
        assert.deepEqual(collected, ["a file", "a secretRef"]);
        assert.notProperty(yield* ask(name, "a"), "note");

        // Another secret, or the same name in other parts, is its own card.
        yield* ask("OPENAI_API_KEY", "d");
        yield* ask(name, "e", { fields: [{ label: "ID" }, { label: "Secret" }] });
        assert.lengthOf(cards, 3);

        // A wrong value: one more card, which then speaks for the secret instead of the old answer.
        const reused = yield* ask(name, "a", { askAgain: true });
        assert.include(JSON.stringify(reused), "use a new one");
        yield* ask(name, "f", { askAgain: true });
        assert.lengthOf(cards, 4);
        assert.include(yield* ask(name, "g"), { status: "asked", clientRequestId: "f" });
        answer("declined");
        assert.include(yield* ask(name, "h"), { status: "asked", clientRequestId: "h" });
        assert.lengthOf(cards, 5);

        // Used or deleted: the card's own id says so plainly, and a new id asks again.
        answer("saved");
        gone = true;
        const failed = yield* ask(name, "h").pipe(Effect.flip);
        assert.include(failed.message, "already used, or deleted after 24 hours");
        assert.lengthOf(cards, 5);
        assert.include(yield* ask(name, "i"), { status: "asked", clientRequestId: "i" });
        assert.lengthOf(cards, 6);

        // A pending key card is not asked twice either.
        const apiKey = { name: ApiKeyName.make("PI_KEY"), provider: "OPENROUTER_API_KEY" };
        yield* ask("Pi key", "k", { apiKey });
        assert.include(yield* ask("Key for Pi", "l", { apiKey }), { clientRequestId: "k" });
        assert.lengthOf(cards, 7);
        yield* ask("Pi key", "m", { apiKey: { ...apiKey, provider: "OPENAI_API_KEY" } });
        assert.lengthOf(cards, 8);

        // The same clientRequestId for the other tool is another card and another command, or the
        // orchestrator would answer it with the first one's receipt.
        assert.include(yield* ask("Deploy password", "m"), { status: "asked" });
        assert.lengthOf(cards, 9);
        assert.equal(new Set(cards.map((card) => card.id)).size, 9);
        assert.equal(new Set(commandIds).size, 9);

        // What the owner reads is one plain line of bounded length, and never fails the call.
        yield* ask(`\u202e${"long ".repeat(100)}`, "n", {
          reason: `why\n\u0007${"r".repeat(600)}`,
          placeholder: "a\u2066b",
          fields: [{ label: "\u202eID" }, { label: "\u200b", placeholder: "c\u0000d" }],
        });
        const long = cards.at(-1)!;
        if (long.type !== "secret_request") return assert.fail("no card");
        assert.equal(long.label, `${"long ".repeat(31)}long…`);
        assert.equal(long.reason, `why ${"r".repeat(495)}…`);
        assert.equal(long.placeholder, "ab");
        assert.deepEqual(long.fields, [{ label: "ID" }, { label: "Secret", placeholder: "cd" }]);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
    },
  );

  it.effect.each([
    { withEdits: false, fromParentWorktree: false },
    { withEdits: true, fromParentWorktree: false },
    { withEdits: false, fromParentWorktree: true },
    { withEdits: false, fromParentWorktree: false, outOfCredit: true },
    { withEdits: false, fromParentWorktree: false, workflow: true },
    { withEdits: true, fromParentWorktree: false, workflow: true },
  ])(
    "delegates from an explicit repository or the parent's worktree %o",
    ({ withEdits, fromParentWorktree, outOfCredit, workflow }) =>
      Effect.gen(function* () {
        const repositoryPath = fromParentWorktree
          ? "/worktrees/t3code-fork/t3-parent"
          : import.meta.dirname;
        const attempted: string[] = [];
        const dispatched: unknown[] = [];
        const prepared: unknown[] = [];
        const brief = "Review the repository.";
        const plan = "Workflow plan.";
        const task = {
          id: taskId,
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          prompt: workflow ? `${brief}\n\n${plan}` : brief,
          status: "running",
          result: null,
        };
        const expectedBaseBranch =
          fromParentWorktree || outOfCredit ? undefined : withEdits ? "feature/parent" : "main";
        const strategy = {
          type: "worktree",
          baseRef: "local-commit",
          ...(expectedBaseBranch === undefined ? {} : { baseBranch: expectedBaseBranch }),
          startFromOrigin: false,
          sourcePath: repositoryPath,
          ...(withEdits ? { parentSnapshot: "/snapshot" } : {}),
        };
        let accepted = false;
        let captures = 0;
        let statusChecks = 0;
        let baseBranchChecks = 0;
        const statusCwds: string[] = [];
        const baseBranchCwds: string[] = [];
        const childRunId = RunId.make("run:mcp-repository-child");
        let parentMoved = false;
        const withParentWorktree = (projection: OrchestrationV2ThreadProjection) =>
          fromParentWorktree && !parentMoved
            ? ({
                ...projection,
                thread: { ...projection.thread, worktreePath: repositoryPath },
              } as OrchestrationV2ThreadProjection)
            : projection;
        const creditFailure = {
          kind: "billing_error",
          outOfCredit: true,
          occurredAt: "2026-11-03T00:00:00.000Z",
          message: "Budget exhausted.",
        } as const;
        const creditWarning = formatOutOfCredit(creditFailure, 0);
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(WorkflowsService.WorkflowsService)({
            // The box supplies the checkout at launch. Only the receipt and raw request
            // remain when the lead asks again after a restart.
            delegate: (_parent, _key, raw, _inherited, create) =>
              workflow
                ? create(
                    accepted
                      ? raw
                      : { ...raw, isolation: "worktree", repositoryPath, task: task.prompt },
                    { kind: "workflow", plan } as never,
                  )
                : create(raw),
          }),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            prepareRun: (input) =>
              Effect.sync(() => {
                prepared.push(input);
              }),
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            captureParentEdits: (cwd) =>
              Effect.sync(() => {
                captures++;
                attempted.push(cwd);
                return {
                  directory: captures === 1 ? "/snapshot" : "/racing-copy",
                  baseCommit: "local-commit",
                  fingerprint: captures === 1 ? "fingerprint" : "losing-copy",
                  skippedPaths: [".env"],
                };
              }),
            discardParentEdits: (directory) =>
              Effect.sync(() => assert.equal(directory, "/racing-copy")),
            execute: (input) => {
              if (input.operation === "OrchestratorMcpService.delegateTask.checkout") {
                return Effect.sync(() => {
                  statusChecks++;
                  statusCwds.push(input.cwd);
                  attempted.push(input.cwd);
                  assert.deepEqual(input.args, [
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "--no-ahead-behind",
                    "--untracked-files=no",
                  ]);
                  return {
                    exitCode: 0,
                    stdout: [
                      "# branch.oid local-commit",
                      `# branch.head ${expectedBaseBranch ?? "(detached)"}`,
                      "1 .M N... 100644 100644 100644 aa aa src/one.ts",
                      "1 M. N... 100644 100644 100644 aa bb src/two.ts",
                      "",
                    ].join("\n"),
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  } as never;
                });
              }
              if (input.operation === "OrchestratorMcpService.delegateTask.baseBranch") {
                return Effect.suspend(() => {
                  baseBranchChecks++;
                  baseBranchCwds.push(input.cwd);
                  assert.deepEqual(input.args, ["symbolic-ref", "--quiet", "HEAD"]);
                  assert.equal(input.allowNonZeroExit, true);
                  if (outOfCredit) {
                    return Effect.fail(new Error("symbolic-ref unavailable") as never);
                  }
                  return Effect.succeed({
                    exitCode: expectedBaseBranch === undefined ? 1 : 0,
                    stdout:
                      expectedBaseBranch === undefined ? "" : `refs/heads/${expectedBaseBranch}\n`,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  } as never);
                });
              }
              return Effect.die(new Error(`Unexpected git execute operation: ${input.operation}`));
            },
            resolveCommit: (input) =>
              Effect.suspend(() => {
                attempted.push(input.cwd);
                // The scratch project root is not a repository.
                if (input.cwd === "/scratch/chat")
                  return Effect.fail(new Error("not a repository") as never);
                assert.equal(input.revision, "HEAD");
                return Effect.succeed({ commitSha: "local-commit" } as never);
              }),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.sync(() => accepted),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? {
                      ...withParentWorktree(parentProjection(accepted ? [task] : [])),
                      messages: [],
                    }
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                accepted = true;
                return {
                  sequence: 1,
                  storedEvents: [
                    { event: { type: "subagent.updated", payload: task } },
                    ...(workflow
                      ? [
                          {
                            event: {
                              type: "message.updated",
                              payload: { context: { records: [{ kind: "workflow", plan }] } },
                            },
                          },
                        ]
                      : []),
                    {
                      event: {
                        type: "run.created",
                        threadId: childThreadId,
                        payload: {
                          id: childRunId,
                          workspacePreparation: strategy,
                        },
                      },
                    },
                  ],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            {
              ...providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "test-model",
              }),
              ...(outOfCredit ? { recentFailure: creditFailure } : {}),
            },
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.some({ workspaceRoot: "/scratch/chat" } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const input = {
            task: brief,
            ...(workflow || fromParentWorktree ? {} : { repositoryPath }),
            ...(workflow ? {} : { isolation: "worktree" as const }),
            target: { providerInstanceId: codexInstanceId, model: "test-model" },
            clientRequestId: "explicit-repository",
            teamBoard: true,
            withEdits,
          };
          if (outOfCredit) {
            const capability = (yield* service.capabilities(scope)).providers[0]!;
            assert.deepEqual(capability.accountUnavailable, { reason: creditWarning });
            assert.isFalse(capability.canRunChildTask);
          }
          const result = yield* service.delegateTask(scope, input);
          assert.equal(result.taskId, taskReference(taskId));
          if (withEdits) {
            assert.include(result.notice, "parent's edits");
            assert.include(result.notice, ".env");
          } else {
            assert.equal(
              result.notice,
              `${outOfCredit ? `${creditWarning} ` : ""}Edits to 2 tracked files omitted. Use withEdits:true.`,
            );
          }
          assert.equal(captures, withEdits ? 1 : 0);
          assert.equal(statusChecks, withEdits ? 0 : 1);
          assert.deepEqual(statusCwds, withEdits ? [] : [repositoryPath]);
          // One read of the checkout answers everything; a snapshot leaves only the branch.
          assert.equal(baseBranchChecks, withEdits ? 1 : 0);
          assert.deepEqual(baseBranchCwds, withEdits ? [repositoryPath] : []);
          const checked = fromParentWorktree ? [repositoryPath, "/scratch/chat"] : [repositoryPath];
          assert.deepEqual(attempted, checked);
          assert.deepInclude(dispatched[0], { workspaceStrategy: strategy, teamBoard: true });
          assert.deepEqual(prepared, [
            {
              commandId: (dispatched[0] as { commandId: string }).commandId,
              threadId: childThreadId,
              runId: childRunId,
            },
          ]);
          // Receipt replay must not inspect a repository that may since have moved.
          assert.equal((yield* service.delegateTask(scope, input)).taskId, result.taskId);
          if (fromParentWorktree) {
            parentMoved = true;
            const retry = yield* service.delegateTask(scope, input);
            assert.equal(retry.taskId, result.taskId);
          }
          assert.deepEqual(attempted, checked);
          assert.equal(captures, withEdits ? 1 : 0);
          assert.equal(statusChecks, withEdits ? 0 : 1);
          assert.equal(baseBranchChecks, withEdits ? 1 : 0);

          if (workflow) return;
          for (const change of [
            { withEdits: !withEdits },
            { repositoryPath: "/work/another-folder" },
            { isolation: "shared" as const, withEdits: false },
          ]) {
            const refused = yield* service
              .delegateTask(scope, { ...input, ...change })
              .pipe(Effect.flip);
            assert.equal(refused.code, "invalid_request");
            assert.include(refused.message, result.taskId);
            assert.include(refused.message, "new clientRequestId");
          }
          assert.deepEqual(attempted, checked);
          // The original checkout can also win the key after the caller looked for a receipt.
          accepted = false;
          const raced = yield* service
            .delegateTask(scope, {
              ...input,
              isolation: "shared",
              withEdits: false,
            })
            .pipe(Effect.flip);
          assert.equal(raced.code, "invalid_request");
          assert.include(raced.message, result.taskId);
          if (withEdits) {
            accepted = false;
            const concurrent = yield* service.delegateTask(scope, input);
            assert.equal(concurrent.taskId, result.taskId);
            assert.include(concurrent.notice, "parent's edits");
            assert.notInclude(concurrent.notice, "losing-copy");
          }
        }).pipe(
          Effect.provide(layerOrchestratorMcpWithoutScratch.pipe(Layer.provide(layerDependencies))),
        );
      }),
  );

  it.effect.each(["clean", "one-file", "check-fails"] as const)(
    "reports leftover tracked edits only when there are any (%s)",
    (kind) =>
      Effect.gen(function* () {
        const dispatched: unknown[] = [];
        const task = {
          id: taskId,
          prompt: "Review.",
          threadId: parentThreadId,
          origin: "app_owned",
          childThreadId,
          providerInstanceId: codexInstanceId,
          status: "running",
          result: null,
        };
        let accepted = false;
        const childRunId = RunId.make("run:mcp-leftover-edits-child");
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            prepareRun: () => Effect.void,
          }),
          Layer.mock(GitVcsDriver.GitVcsDriver)({
            resolveCommit: () => Effect.succeed({ commitSha: "local-commit" } as never),
            execute: () =>
              kind === "check-fails"
                ? Effect.fail(new Error("git unavailable") as never)
                : Effect.succeed({
                    exitCode: 0,
                    stdout: `# branch.oid local-commit\n# branch.head main\n${
                      kind === "one-file"
                        ? "1 .M N... 100644 100644 100644 aa aa src/only.ts\n"
                        : ""
                    }`,
                    stderr: "",
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  } as never),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.sync(() => accepted),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(accepted ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                accepted = true;
                return {
                  sequence: 1,
                  storedEvents: [
                    { event: { type: "subagent.updated", payload: task } },
                    {
                      event: {
                        type: "run.created",
                        threadId: childThreadId,
                        payload: {
                          id: childRunId,
                          workspacePreparation: {
                            type: "worktree",
                            baseRef: "local-commit",
                            startFromOrigin: false,
                          },
                        },
                      },
                    },
                  ],
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          providerRegistryLayer([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "test-model",
            }),
          ]),
          adapterRegistryLayer([codexInstanceId]),
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeed(Option.some({ workspaceRoot: "/work/repo" } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Review.",
            isolation: "worktree",
            target: { providerInstanceId: codexInstanceId, model: "test-model" },
            clientRequestId: `leftover-edits-${kind}`,
          });
          if (kind === "one-file") {
            assert.equal(result.notice, "Edits to 1 tracked file omitted. Use withEdits:true.");
          } else {
            // Clean checkouts stay quiet, and a failed check never blocks the child.
            assert.isUndefined(result.notice);
          }
          assert.equal(dispatched.length, 1);
        }).pipe(
          Effect.provide(layerOrchestratorMcpWithoutScratch.pipe(Layer.provide(layerDependencies))),
        );
      }),
  );

  it.effect.each([
    { repositoryPath: "relative/repo", isolation: "worktree" as const },
    { repositoryPath: "relative/repo", isolation: "shared" as const },
  ])("rejects a relative repository override before dispatch", (input) => {
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      layerThreadManagementMock({
        mayHaveThreadLink: () => Effect.succeed(false),
        hasReceipt: () => Effect.succeed(false),
        assertProviderInstanceEnabled: () => Effect.void,
        getThreadRecords: () => Effect.succeed(parentProjection([])),
        dispatch: () => Effect.die("invalid repository override must not dispatch"),
      }),
      ServerSettings.layerTest(),
      providerRegistryLayer([
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "test-model",
        }),
      ]),
      adapterRegistryLayer([codexInstanceId]),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const error = yield* service
        .delegateTask(scope, {
          ...input,
          task: "Review.",
          target: { providerInstanceId: codexInstanceId, model: "test-model" },
        })
        .pipe(Effect.flip);
      assert.equal(error.code, "invalid_request");
      assert.include(error.message, "absolute path");
    }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
  });

  it.effect("rejects a bad repositoryPath and starts in the corrected folder", () => {
    const dispatched: unknown[] = [];
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      layerThreadManagementMock({
        mayHaveThreadLink: () => Effect.succeed(false),
        hasReceipt: () => Effect.succeed(false),
        assertProviderInstanceEnabled: () => Effect.void,
        getThreadRecords: () => Effect.succeed(parentProjection([])),
        dispatch: (command) => {
          dispatched.push(command);
          return Effect.fail(new Error("stop after dispatch") as never);
        },
      }),
      ServerSettings.layerTest(),
      providerRegistryLayer([
        providerSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: "test-model",
        }),
      ]),
      adapterRegistryLayer([codexInstanceId]),
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeed(Option.some({ workspaceRoot: import.meta.dirname } as never)),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const target = { providerInstanceId: codexInstanceId, model: "test-model" };
      for (const isolation of ["shared", "worktree"] as const) {
        for (const repositoryPath of [
          import.meta.filename,
          `${import.meta.dirname}/does-not-exist`,
        ]) {
          const error = yield* service
            .delegateTask(scope, { repositoryPath, isolation, task: "Review.", target })
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, repositoryPath);
          assert.notInclude(error.message, 'isolation: "shared"');
          assert.isEmpty(dispatched);
        }
      }
      yield* service
        .delegateTask(scope, {
          repositoryPath: import.meta.dirname,
          isolation: "shared",
          task: "Review.",
          target,
        })
        .pipe(Effect.flip);
      assert.deepEqual((dispatched[0] as { workspaceStrategy?: unknown }).workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: import.meta.dirname,
      });
    }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
  });

  it.effect(
    "delegates to an Antigravity instance whose adapter resolves through the registry",
    () =>
      Effect.gen(function* () {
        let delegated = false;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId: antigravityInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "ant-model",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const layerDependencies = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            getThreadRecords: (threadId) =>
              Effect.succeed(
                threadId === parentThreadId
                  ? parentProjection(delegated ? [task] : [])
                  : childProjection,
              ),
            dispatch: (command) =>
              Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    delegated = true;
                  }),
                ),
                Effect.as({
                  sequence: 1,
                  storedEvents: [
                    {
                      sequence: 1,
                      commandId: null,
                      event: { type: "subagent.updated", payload: task },
                    },
                  ],
                } as never),
              ),
          }),
          ServerSettings.layerTest(),
          mockProviderRegistry({
            getProviders: Effect.succeed([
              providerSnapshot({
                instanceId: codexInstanceId,
                driver: ProviderDriverKind.make("codex"),
                model: "gpt-5.4",
              }),
              providerSnapshot({
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
                model: "ant-model",
              }),
            ]),
          }),
          adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: antigravityInstanceId, model: "ant-model" },
            mode: "async",
            clientRequestId: "delegate-antigravity-1",
          });
          assert.equal(result.status, "running");
          assert.equal(result.providerInstanceId, antigravityInstanceId);
          const commands = yield* Ref.get(dispatched);
          assert.equal(commands.length, 1);
          const request = commands[0] as {
            type: string;
            modelSelection: { instanceId: string; model: string };
          };
          assert.equal(request.type, "delegated_task.request");
          assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
          assert.equal(request.modelSelection.model, "ant-model");
        }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
      }),
  );

  it.effect("resolves a driverKind target to a capable Antigravity instance", () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId: antigravityInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "ant-model",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          isProviderInstanceEnabledForProject: () => Effect.succeed(true),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        ServerSettings.layerTest({
          providerInstances: {
            [antigravityInstanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              config: {},
            },
          },
        }),
        mockProviderRegistry({
          getProviders: Effect.succeed([
            providerSnapshot({
              instanceId: codexInstanceId,
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.4",
            }),
            providerSnapshot({
              instanceId: antigravityInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              model: "ant-model",
            }),
          ]),
        }),
        adapterRegistryLayer([codexInstanceId, antigravityInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("antigravity") },
          mode: "async",
          clientRequestId: "delegate-antigravity-driver-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, antigravityInstanceId);
        assert.equal(request.modelSelection.model, "ant-model");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("rejects delegation to a provider without a registered adapter", () =>
    Effect.gen(function* () {
      const forkOnlyInstanceId = ProviderInstanceId.make("forkOnly");
      const forkShadow = yield* buildUnavailableProviderSnapshot({
        driverKind: "forkOnly",
        instanceId: forkOnlyInstanceId,
        reason: "Driver 'forkOnly' is not registered in this build.",
        checkedAt: "2026-09-13T00:00:00.000Z",
      });
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
        }),
        ServerSettings.layerTest(),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          forkShadow,
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const byInstance = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: forkOnlyInstanceId },
            mode: "async",
            clientRequestId: "delegate-fork-1",
          })
          .pipe(Effect.flip);
        assert.equal(byInstance.code, "provider_unavailable");
        assert.isTrue(byInstance.message.includes("No V2 provider adapter is registered."));

        const byDriver = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { driverKind: ProviderDriverKind.make("forkOnly") },
            mode: "async",
            clientRequestId: "delegate-fork-2",
          })
          .pipe(Effect.flip);
        assert.equal(byDriver.code, "provider_unavailable");
        assert.isTrue(
          byDriver.message.includes("No V2 provider adapter is registered for driver forkOnly."),
        );
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("refuses delegation to a provider the project turned off", () =>
    Effect.gen(function* () {
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: () => Effect.succeed(parentProjection([])),
          // ThreadManagementService.dispatch is the chokepoint now: it is the
          // one that refuses, not a separate pre-dispatch assert.
          dispatch: () =>
            Effect.fail(
              new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                projectId,
                instanceId: codexInstanceId,
              }),
            ),
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const error = yield* service
          .delegateTask(scope, {
            task: "Summarize the diff.",
            target: { providerInstanceId: codexInstanceId },
            mode: "async",
            clientRequestId: "delegate-disabled-1",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("driver-only delegation skips an instance the project turned off", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: altInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      let delegated = false;
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId
                ? parentProjection(delegated ? [task] : [])
                : childProjection,
            ),
          // The parent's own instance is off for this project; the other
          // instance of the same driver is on.
          isProviderInstanceEnabledForProject: ({ instanceId }) =>
            Effect.succeed(instanceId !== codexInstanceId),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            instanceId === codexInstanceId
              ? Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId,
                    instanceId,
                  }),
                )
              : Effect.void,
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  delegated = true;
                }),
              ),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        providerRegistryLayer([
          providerSnapshot({
            instanceId: codexInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
          providerSnapshot({
            instanceId: altInstanceId,
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
          }),
        ]),
        adapterRegistryLayer([codexInstanceId, altInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest({
          providerInstances: {
            [altInstanceId]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              config: {},
            },
          },
        }),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-skip-disabled-1",
        });
        assert.equal(result.status, "running");
        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 1);
        const request = commands[0] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(request.modelSelection.instanceId, altInstanceId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("retrying an accepted delegation replays after its provider and model disappear", () =>
    Effect.gen(function* () {
      const altInstanceId = ProviderInstanceId.make("codex-alt");
      const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const accepted = yield* Ref.make(false);
      const everyCandidateDisabled = yield* Ref.make(false);
      let savedPlan: string | undefined;
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Summarize the diff.",
        title: null,
        model: "gpt-5.4",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          getThreadRecords: (threadId) =>
            Ref.get(accepted).pipe(
              Effect.map((isAccepted) =>
                threadId === parentThreadId
                  ? parentProjection(isAccepted ? [task] : [])
                  : childProjection,
              ),
            ),
          // A command id already accepted once, even if the project later
          // disables every candidate: its retry must replay, not re-resolve.
          hasReceipt: () => Ref.get(accepted),
          // Effective settings once the project turns every instance off,
          // ignoring the already-accepted command's replay exemption.
          isProviderInstanceEnabledForProject: () =>
            Ref.get(everyCandidateDisabled).pipe(Effect.map((disabled) => !disabled)),
          assertProviderInstanceEnabled: ({ projectId, instanceId }) =>
            Effect.all([Ref.get(accepted), Ref.get(everyCandidateDisabled)]).pipe(
              Effect.flatMap(([isAccepted, disabled]) =>
                isAccepted || !disabled
                  ? Effect.void
                  : Effect.fail(
                      new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                        projectId,
                        instanceId,
                      }),
                    ),
              ),
            ),
          dispatch: (command) =>
            Ref.update(dispatched, (commands) => [...commands, command]).pipe(
              Effect.andThen(Ref.set(accepted, true)),
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: {
                      type: "subagent.updated",
                      payload:
                        savedPlan === undefined
                          ? task
                          : {
                              ...task,
                              prompt: `${task.prompt}\n\n${savedPlan}\n\nPrevious result.`,
                            },
                    },
                  },
                  ...(savedPlan === undefined
                    ? []
                    : [
                        {
                          event: {
                            type: "message.updated",
                            payload: {
                              context: { records: [{ kind: "workflow", plan: savedPlan }] },
                            },
                          },
                        },
                      ]),
                ],
              } as never),
            ),
        }),
        mockProviderRegistry({
          getProviders: Ref.get(everyCandidateDisabled).pipe(
            Effect.map((disabled) =>
              disabled
                ? []
                : [
                    providerSnapshot({
                      instanceId: codexInstanceId,
                      driver: ProviderDriverKind.make("codex"),
                      model: "gpt-5.4",
                    }),
                    providerSnapshot({
                      instanceId: altInstanceId,
                      driver: ProviderDriverKind.make("codex"),
                      model: "gpt-5.4",
                    }),
                  ],
            ),
          ),
        }),
        adapterRegistryLayer([codexInstanceId, altInstanceId]),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        ServerSettings.layerTest(),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const first = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-retry-after-disable-1",
        });
        assert.equal(first.status, "running");

        // The project turns off every instance of this driver only after
        // the delegation above was already accepted.
        yield* Ref.set(everyCandidateDisabled, true);

        const retry = yield* service.delegateTask(scope, {
          task: "Summarize the diff.",
          target: { driverKind: ProviderDriverKind.make("codex") },
          mode: "async",
          clientRequestId: "delegate-driver-retry-after-disable-1",
        });
        assert.equal(retry.status, "running");

        const commands = yield* Ref.get(dispatched);
        assert.equal(commands.length, 2);

        // The same key with another brief starts nothing: the lead must hear so.
        const other = yield* service
          .delegateTask(scope, {
            task: "Review the diff.",
            target: { driverKind: ProviderDriverKind.make("codex") },
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          })
          .pipe(Effect.flip);
        assert.equal(
          other.message,
          `clientRequestId already started ${first.taskId} with another brief, so nothing was started. Use a new one.`,
        );
        // Another call can win the key between the initial receipt read and dispatch.
        yield* Ref.set(everyCandidateDisabled, false);
        yield* Ref.set(accepted, false);
        const racing = yield* service
          .delegateTask(scope, {
            task: "Review the diff.",
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          })
          .pipe(Effect.flip);
        assert.equal(racing.message, other.message);
        const shorter = yield* service
          .delegateTask(scope, {
            task: "Summarize",
            mode: "async",
            clientRequestId: "delegate-driver-retry-after-disable-1",
          })
          .pipe(Effect.flip);
        assert.equal(shorter.message, other.message);

        // The workflow that appended these instructions may have ended before a retry.
        savedPlan = "Workflow: Review";
        const replayed = yield* service.delegateTask(scope, {
          task: task.prompt,
          mode: "async",
          clientRequestId: "delegate-driver-retry-after-disable-1",
        });
        assert.equal(replayed.taskId, first.taskId);
        const retryCommand = commands[1] as {
          modelSelection: { instanceId: string; model: string };
        };
        assert.equal(retryCommand.modelSelection.instanceId, codexInstanceId);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect("re-probes an unavailable target once before refusing it", () =>
    Effect.gen(function* () {
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const task = {
        id: taskId,
        threadId: parentThreadId,
        runId: parentRunId,
        parentNodeId,
        origin: "app_owned",
        createdBy: "agent",
        driver: claudeDriver,
        providerInstanceId: claudeInstanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Review the diff.",
        title: null,
        model: "claude-opus-5-5",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
      };
      const healthy = providerSnapshot({
        instanceId: claudeInstanceId,
        driver: claudeDriver,
        model: "claude-opus-5-5",
      });
      const missingCli: ServerProvider = {
        ...healthy,
        installed: false,
        status: "error",
        message: "Claude Agent CLI (`claude`) was not found on PATH.",
      };
      const codex = providerSnapshot({
        instanceId: codexInstanceId,
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.4",
      });
      // The cache still says the CLI is missing; a probe reports `cliInstalled`.
      let cliInstalled = false;
      const probes = yield* Ref.make(0);
      const dispatched = yield* Ref.make(0);
      const layerDependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          assertProviderInstanceEnabled: () => Effect.void,
          getThreadRecords: (threadId) =>
            Effect.succeed(
              threadId === parentThreadId ? parentProjection([task]) : childProjection,
            ),
          dispatch: () =>
            Ref.update(dispatched, (count) => count + 1).pipe(
              Effect.as({
                sequence: 1,
                storedEvents: [
                  {
                    sequence: 1,
                    commandId: null,
                    event: { type: "subagent.updated", payload: task },
                  },
                ],
              } as never),
            ),
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({
          getProviders: Effect.succeed([codex, missingCli]),
          refreshInstance: () =>
            Ref.update(probes, (count) => count + 1).pipe(
              Effect.as([codex, cliInstalled ? healthy : missingCli]),
            ),
        }),
        adapterRegistryLayer([codexInstanceId, claudeInstanceId]),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const delegate = (clientRequestId: string) =>
          service.delegateTask(scope, {
            task: "Review the diff.",
            target: { providerInstanceId: claudeInstanceId, model: "claude-opus-5-5" },
            mode: "async",
            clientRequestId,
          });

        const error = yield* delegate("delegate-recheck-1").pipe(Effect.flip);
        assert.equal(error.code, "provider_unavailable");
        assert.equal(yield* Ref.get(probes), 1);
        assert.equal(yield* Ref.get(dispatched), 0);

        cliInstalled = true;
        const result = yield* delegate("delegate-recheck-2");
        assert.equal(result.providerInstanceId, claudeInstanceId);
        assert.equal(yield* Ref.get(probes), 2);
        assert.equal(yield* Ref.get(dispatched), 1);
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
    }),
  );

  it.effect(
    "inherits an available parent instance for driver-only targets and otherwise selects a healthy peer",
    () =>
      Effect.gen(function* () {
        const codexAltInstanceId = ProviderInstanceId.make("codex-alt");
        const driver = ProviderDriverKind.make("codex");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const parentModelSelection = {
          instanceId: codexInstanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        } as const;
        const task = {
          id: taskId,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef: null,
          prompt: "Summarize the diff.",
          title: null,
          model: "gpt-5.4",
          status: "running",
          result: null,
          startedAt: null,
          completedAt: null,
        };
        const cases = [
          {
            name: "healthy-inherited",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexInstanceId,
            candidateDriver: driver,
          },
          {
            name: "account-unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "unavailable-inherited-falls-back-to-healthy-peer",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: false,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
          {
            name: "no-available-peer",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "cross-driver-no-available-candidate",
            inheritedEnabled: false,
            peerEnabled: false,
            explicit: false,
            selectedInstanceId: null,
            candidateDriver: claudeDriver,
          },
          {
            name: "explicit-unavailable",
            inheritedEnabled: false,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: null,
            candidateDriver: driver,
          },
          {
            name: "explicit-healthy",
            inheritedEnabled: true,
            peerEnabled: true,
            explicit: true,
            selectedInstanceId: codexAltInstanceId,
            candidateDriver: driver,
          },
        ] as const;

        for (const testCase of cases) {
          const dispatched = yield* Ref.make<ReadonlyArray<unknown>>([]);
          let delegated = false;
          const layerDependencies = Layer.mergeAll(
            NodeServices.layer,
            layerThreadManagementMock({
              mayHaveThreadLink: () => Effect.succeed(false),
              hasReceipt: () => Effect.succeed(false),
              getThreadEventSequence: () => Effect.succeed(0),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadRecords: (threadId) =>
                Effect.succeed(
                  threadId === parentThreadId
                    ? parentProjection(delegated ? [task] : [], parentModelSelection)
                    : childProjection,
                ),
              dispatch: (command) =>
                Ref.update(dispatched, (commands) => [...commands, command]).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      delegated = true;
                    }),
                  ),
                  Effect.as({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: null,
                        event: { type: "subagent.updated", payload: task },
                      },
                    ],
                  } as never),
                ),
            }),
            ServerSettings.layerTest({
              balanceAccounts: true,
              providerInstances: {
                [codexAltInstanceId]: {
                  driver: testCase.candidateDriver,
                  enabled: true,
                  config: {},
                },
              },
            }),
            providerRegistryLayer([
              {
                ...providerSnapshot({
                  instanceId: codexInstanceId,
                  driver,
                  model: "gpt-5.4",
                  enabled: testCase.inheritedEnabled,
                }),
                ...(testCase.name === "account-unavailable-inherited-falls-back-to-healthy-peer"
                  ? {
                      recentFailure: {
                        kind: "billing_error" as const,
                        message: "Budget exhausted.",
                        occurredAt: "2000-01-01T00:00:00.000Z",
                        resetAt: "2999-01-01T00:00:00.000Z",
                      },
                    }
                  : {}),
              },
              providerSnapshot({
                instanceId: codexAltInstanceId,
                driver: testCase.candidateDriver,
                model: "codex-alt-model",
                enabled: testCase.peerEnabled,
              }),
            ]),
            adapterRegistryLayer([codexInstanceId, codexAltInstanceId]),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );

          yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const target = testCase.explicit
              ? ({
                  providerInstanceId:
                    testCase.selectedInstanceId === null
                      ? codexInstanceId
                      : testCase.selectedInstanceId,
                } as const)
              : ({ driverKind: testCase.candidateDriver } as const);
            if (testCase.selectedInstanceId === null) {
              const error = yield* service
                .delegateTask(scope, {
                  task: "Summarize the diff.",
                  target,
                  mode: "async",
                  clientRequestId: `delegate-select-${testCase.name}`,
                })
                .pipe(Effect.flip);
              assert.equal(error.code, "provider_unavailable", testCase.name);
              if (testCase.name === "cross-driver-no-available-candidate") {
                assert.isTrue(error.message.includes("driver claudeAgent"), testCase.name);
                const threadError = yield* service
                  .createThreads(scope, {
                    threads: [{ prompt: "Summarize the diff.", target }],
                    clientRequestId: `delegate-threads-${testCase.name}`,
                  })
                  .pipe(Effect.flip);
                assert.equal(
                  threadError.code,
                  "provider_unavailable",
                  `${testCase.name}-createThreads`,
                );
                assert.isTrue(
                  threadError.message.includes("driver claudeAgent"),
                  `${testCase.name}-createThreads`,
                );
              }
              assert.deepEqual(yield* Ref.get(dispatched), [], testCase.name);
              return;
            }
            const result = yield* service.delegateTask(scope, {
              task: "Summarize the diff.",
              target,
              mode: "async",
              clientRequestId: `delegate-select-${testCase.name}`,
            });
            assert.equal(result.status, "running", testCase.name);
            const commands = yield* Ref.get(dispatched);
            assert.equal(commands.length, 1, testCase.name);
            const request = commands[0] as {
              type: string;
              modelSelection: {
                instanceId: string;
                model: string;
                options?: ReadonlyArray<{ id: string; value: unknown }>;
              };
            };
            assert.equal(request.type, "delegated_task.request", testCase.name);
            assert.equal(
              request.modelSelection.instanceId,
              testCase.selectedInstanceId,
              testCase.name,
            );
            if (testCase.name === "healthy-inherited") {
              // A missing option catalog must not convert the parent's
              // level into an explicit override on a later turn.
              assert.deepEqual(
                request.modelSelection,
                {
                  instanceId: parentModelSelection.instanceId,
                  model: parentModelSelection.model,
                },
                testCase.name,
              );
            } else {
              assert.equal(request.modelSelection.model, "codex-alt-model", testCase.name);
            }
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(layerDependencies))));
        }
      }),
  );

  describe("scheduled tasks at modes above the caller's", () => {
    const projectId = ProjectId.make("project:scheduled");
    const boundThreadId = ThreadId.make("thread:scheduled-bound");
    const task = (overrides: Partial<ScheduledTask>): ScheduledTask => ({
      id: ScheduledTaskId.make("scheduled-task:webhook"),
      title: "On push",
      prompt: "Do {{body.instruction}}",
      enabled: true,
      schedule: { type: "webhook", signature: null },
      projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: {
        path: "/hooks/scheduled-task/secret",
        url: "https://t3.example/hooks/secret",
        hasSecret: false,
      },
      ...overrides,
    });
    const supervisedClient: McpInvocationScope = {
      environmentId: EnvironmentId.make("environment:scheduled"),
      requestNamespace: "client:scheduled",
      thread: undefined,
      client: {
        sessionId: "scheduled",
        label: "Claude Code",
        access: "approval-required",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const service = (
      tasks: ReadonlyArray<ScheduledTask>,
      boundThread: OrchestrationV2ThreadShell | null,
      upserted: Ref.Ref<number>,
    ) =>
      layerOrchestratorService.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            layerThreadManagementMock({
              mayHaveThreadLink: () => Effect.succeed(false),
              getThreadShell: (threadId) =>
                Effect.succeed(threadId === boundThreadId ? boundThread : null),
            }),
            ServerSettings.layerTest(),
            mockProviderRegistry({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.succeed({ tasks }),
              upsert: () =>
                Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: tasks[0]! })),
            }),
          ),
        ),
      );

    it.effect.each([
      { type: "root" },
      { type: "existing_worktree", worktreePath: "/worktrees/saved", branch: "saved" },
      { type: "worktree", baseRef: "release", startFromOrigin: false },
    ] as const)(
      "keeps a saved $type checkout when an edit keeps its binding",
      (workspaceStrategy) =>
        Effect.gen(function* () {
          let stored = task({ workspaceStrategy });
          const parentShell = {
            ...liveThreadShell(boundThreadId, { runtimeMode: "approval-required" }),
            projectId,
          };
          const parent = idleThreadProjection(parentShell);
          const dependencies = Layer.mergeAll(
            NodeServices.layer,
            layerThreadManagementMock({
              mayHaveThreadLink: () => Effect.succeed(false),
              getThreadRecords: () => Effect.succeed(parent),
              getThreadShell: () => Effect.succeed(parentShell),
            }),
            ServerSettings.layerTest(),
            mockProviderRegistry({ getProviders: Effect.succeed([]) }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              list: () => Effect.sync(() => ({ tasks: [stored] })),
              upsert: (input) =>
                Effect.sync(() => {
                  stored = {
                    ...stored,
                    prompt: input.prompt,
                    workspaceStrategy: input.workspaceStrategy,
                    threadId: input.threadId ?? null,
                  };
                  return { task: stored };
                }),
            }),
          );
          yield* Effect.gen(function* () {
            const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
            yield* mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: stored.id,
              prompt: "Edited",
              bindToCurrentThread: false,
            });
            assert.deepEqual(stored.workspaceStrategy, workspaceStrategy);
            stored = { ...stored, threadId: boundThreadId };
            yield* mcp.updateScheduledTask(
              {
                ...supervisedClient,
                client: undefined,
                thread: {
                  threadId: boundThreadId,
                  providerSessionId: "provider:scheduled",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
              },
              { scheduledTaskId: stored.id, bindToCurrentThread: true },
            );
            assert.deepEqual(stored.workspaceStrategy, workspaceStrategy);
            yield* mcp.updateScheduledTask(supervisedClient, {
              scheduledTaskId: stored.id,
              bindToCurrentThread: false,
            });
            assert.deepEqual(stored.workspaceStrategy, {
              type: "worktree",
              baseRef: "main",
              startFromOrigin: true,
            });
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
        }),
    );

    it.effect("lists webhook tasks without their URLs, filtered by id", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const supervised = ScheduledTaskId.make("scheduled-task:supervised");
        const [listed, one] = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            Effect.all([
              mcp.listScheduledTasks(supervisedClient, { projectId }),
              mcp.listScheduledTasks(supervisedClient, { projectId, scheduledTaskId: supervised }),
            ]),
          ),
          Effect.provide(
            service(
              [
                task({ runtimeMode: "full-access" }),
                task({ id: supervised, lastRunStatus: "succeeded", lastRunHeldByBot: true }),
              ],
              null,
              upserted,
            ),
          ),
        );
        assert.equal(one.tasks[0]?.lastRunStatus, "held until the bot resumes");
        // Even a caller allowed to run the task gets no bearer URL from a list.
        assert.deepEqual(
          listed.tasks.map((summary) => summary.webhookUrl),
          [undefined, undefined],
        );
        assert.deepEqual(
          one.tasks.map((summary) => summary.scheduledTaskId),
          [supervised],
        );
      }),
    );

    it.effect("delivers webhook setup mechanics when reading a specific webhook task", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const webhookTask = task({});
        const intervalTask = task({
          id: ScheduledTaskId.make("scheduled-task:interval"),
          schedule: { type: "interval", everyMs: 3_600_000 },
          webhook: undefined,
        });
        const [listed, webhookDetail, intervalDetail] =
          yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.flatMap((mcp) =>
              Effect.all([
                mcp.listScheduledTasks(supervisedClient, { projectId }),
                mcp.listScheduledTasks(supervisedClient, {
                  projectId,
                  scheduledTaskId: webhookTask.id,
                }),
                mcp.listScheduledTasks(supervisedClient, {
                  projectId,
                  scheduledTaskId: intervalTask.id,
                }),
              ]),
            ),
            Effect.provide(service([webhookTask, intervalTask], null, upserted)),
          );
        assert.isTrue(listed.tasks.every((entry) => entry.webhookSetup === undefined));
        const webhook = webhookDetail.tasks[0];
        const interval = intervalDetail.tasks[0];
        assert.include(webhook?.webhookSetup ?? "", "{{body.path}}");
        assert.include(webhook?.webhookSetup ?? "", "{{request}} (method, redacted headers, body)");
        assert.include(webhook?.webhookSetup ?? "", "request_secret");
        assert.isUndefined(interval?.webhookSetup);
      }),
    );

    it.effect("hides a webhook URL from a thread whose turn has ended", () =>
      Effect.gen(function* () {
        const callerId = ThreadId.make("thread:scheduled-ended");
        const shell = liveThreadShell(callerId, { activeRunId: null });
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                requestNamespace: "provider:scheduled-ended",
                thread: {
                  threadId: callerId,
                  providerSessionId: "provider:scheduled-ended",
                  providerInstanceId: shell.providerInstanceId,
                },
                client: undefined,
              },
              { projectId },
            ),
          ),
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  layerThreadManagementMock({
                    mayHaveThreadLink: () => Effect.succeed(false),
                    getThreadShell: () => Effect.succeed(null),
                    // Its turn ended: no run is active.
                    getThreadRecords: () => Effect.succeed(idleThreadProjection(shell)),
                  }),
                  ServerSettings.layerTest(),
                  mockProviderRegistry({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    list: () => Effect.succeed({ tasks: [task({})] }),
                  }),
                ),
              ),
            ),
          ),
        );
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
      }),
    );

    it.effect.each(["model", "effort", "effort and speed"] as const)(
      "schedules the inherited environment model without freezing its effort (%s)",
      (kind) =>
        Effect.gen(function* () {
          const model = {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          };
          const speed = { id: "fastMode", value: true };
          const options =
            kind === "model"
              ? undefined
              : [{ id: "effort", value: "low" }, ...(kind === "effort and speed" ? [speed] : [])];
          const environmentDefault = { ...model, ...(options && { options }) };
          const models: Array<unknown> = [];
          yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.flatMap((mcp) =>
              mcp.scheduleTask(supervisedClient, {
                projectId,
                prompt: "Check the build",
                schedule: { type: "interval", everyMs: 3_600_000 },
              }),
            ),
            Effect.provide(
              layerOrchestratorService.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    NodeServices.layer,
                    layerThreadManagementMock({
                      mayHaveThreadLink: () => Effect.succeed(false),
                      getThreadShell: () => Effect.succeed(null),
                    }),
                    ServerSettings.layerTest({ defaultModelSelection: environmentDefault }),
                    mockProviderRegistry({
                      getProviders: Effect.succeed([]),
                    }),
                    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                      list: () => Effect.succeed([]),
                    }),
                    Layer.mock(ProjectService.ProjectService)({
                      getById: () =>
                        Effect.succeedSome({
                          id: projectId,
                          workspaceRoot: "/work/scheduled",
                          defaultModelSelection: null,
                        } as never),
                    }),
                    Layer.mock(SecretRequests.SecretRequests)({}),
                    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                      upsert: (input) =>
                        Effect.sync(() => {
                          models.push(input.modelSelection);
                          return { task: task({}) };
                        }),
                    }),
                  ),
                ),
              ),
            ),
          );
          assert.deepEqual(models, [
            kind === "effort and speed" ? { ...model, options: [speed] } : model,
          ]);
        }),
    );

    it.effect("never shows a read-only client a webhook URL", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const listed = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.flatMap((mcp) =>
            mcp.listScheduledTasks(
              {
                ...supervisedClient,
                client: { sessionId: "scheduled", label: "Claude Code", access: "read-only" },
              },
              { projectId },
            ),
          ),
          Effect.provide(service([task({})], null, upserted)),
        );
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
      }),
    );

    it.effect("checks a bound task against its thread's current modes", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        // Scheduled while the thread was Supervised; the thread now runs in full access.
        const bound = task({ threadId: boundThreadId });
        const layer = service(
          [bound],
          liveThreadShell(boundThreadId, { runtimeMode: "full-access" }),
          upserted,
        );
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(layer),
        );
        const listed = yield* mcp.listScheduledTasks(supervisedClient, { projectId });
        assert.equal(listed.tasks[0]?.webhookUrl, undefined);
        const error = yield* mcp
          .updateScheduledTask(supervisedClient, {
            scheduledTaskId: bound.id,
            prompt: "Something else",
          })
          .pipe(Effect.flip);
        assert.equal(error.code, "runtime_mode_escalation_denied");
        assert.equal(yield* Ref.get(upserted), 0);
      }),
    );

    it.effect("reports a saved task even when its bound thread cannot be read", () =>
      Effect.gen(function* () {
        const upserted = yield* Ref.make(0);
        const bound = task({ threadId: boundThreadId });
        const lookups = yield* Ref.make(0);
        // The edit's own check reads the thread; the read after the save fails.
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            layerOrchestratorService.pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  layerThreadManagementMock({
                    mayHaveThreadLink: () => Effect.succeed(false),
                    getThreadShell: (threadId) =>
                      Ref.getAndUpdate(lookups, (count) => count + 1).pipe(
                        Effect.flatMap((count) =>
                          count === 0
                            ? Effect.succeed(
                                liveThreadShell(threadId, { runtimeMode: "approval-required" }),
                              )
                            : Effect.fail(new OrchestratorProjectionError({ threadId })),
                        ),
                      ),
                  }),
                  ServerSettings.layerTest(),
                  mockProviderRegistry({
                    getProviders: Effect.succeed([]),
                  }),
                  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
                    list: () => Effect.succeed([]),
                  }),
                  Layer.mock(ProjectService.ProjectService)({}),
                  Layer.mock(SecretRequests.SecretRequests)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
                    list: () => Effect.succeed({ tasks: [bound] }),
                    upsert: () =>
                      Ref.update(upserted, (count) => count + 1).pipe(Effect.as({ task: bound })),
                  }),
                ),
              ),
            ),
          ),
        );
        const updated = yield* mcp.updateScheduledTask(supervisedClient, {
          scheduledTaskId: bound.id,
          prompt: "Something else",
        });
        assert.equal(yield* Ref.get(upserted), 1);
        assert.equal(updated.scheduledTaskId, bound.id);
        assert.equal(updated.webhookUrl, undefined);
      }),
    );
  });

  describe("resolveRuntimeMode", () => {
    // Muse offers only these two, and runs any other mode as Supervised.
    const muse = {
      modelSelection: { instanceId: ProviderInstanceId.make("muse"), model: "muse-model" },
      supportedRuntimeModes: ["approval-required", "full-access"] as const,
    };

    it.effect("refuses an explicit mode the target provider does not offer", () =>
      Effect.gen(function* () {
        const error = yield* DelegationModes.resolveRuntimeMode(
          "full-access",
          "auto-accept-edits",
          muse,
        ).pipe(Effect.flip);
        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "approval-required, full-access");
      }),
    );

    it.effect("steps an inherited mode down to the broadest one the provider offers", () =>
      Effect.gen(function* () {
        assert.equal(
          yield* DelegationModes.resolveRuntimeMode("full-access", "inherit", muse),
          "full-access",
        );
        assert.equal(
          yield* DelegationModes.resolveRuntimeMode("auto", undefined, muse),
          "approval-required",
        );
      }),
    );
  });
});

it.effect("reports held sends and cancels only the owning parent's queued message", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("held-owner");
    const childId = ThreadId.make("held-child");
    const command = "command:mcp:owner:thread-send:followup";
    const taskId = NodeId.make(`node:delegated-task:${encodeURIComponent(command)}`);
    const childShell = liveThreadShell(childId);
    const now = DateTime.makeUnsafe("2026-10-27T19:50:12.004Z");
    const queued = {
      id: RunId.make("held-send"),
      threadId: childId,
      ordinal: 2,
      status: "queued" as const,
      queueHeld: true,
      userMessageId: MessageId.make("message:mcp:owner:thread-send:followup"),
      delegatedTaskId: taskId,
      requestedAt: now,
      startedAt: null,
      completedAt: null,
      restartCancelledBackgroundWork: undefined,
    } as OrchestrationV2ThreadProjection["runs"][number];
    const child = {
      ...idleThreadProjection(childShell),
      thread: {
        ...idleThreadProjection(childShell).thread,
        lineage: {
          rootThreadId: parentId,
          parentThreadId: parentId,
          relationshipToParent: "subagent" as const,
        },
      },
      runs: [
        queued,
        {
          ...queued,
          id: RunId.make("other-sender"),
          ordinal: 3,
          delegatedTaskId: NodeId.make("other-task"),
          userMessageId: MessageId.make("message:mcp:other:thread-send:followup"),
        },
      ],
    };
    const parent = {
      ...idleThreadProjection(liveThreadShell(parentId)),
      subagents: [
        {
          id: taskId,
          threadId: parentId,
          origin: "app_owned",
          childThreadId: childId,
          driver: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          model: null,
          result: null,
          prompt: "followup",
          status: "running",
          startedAt: now,
          completedAt: null,
          completionDelivery: { state: "pending" },
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const stranger = idleThreadProjection(liveThreadShell(ThreadId.make("stranger")));
    const childState = yield* Ref.make<OrchestrationV2ThreadProjection>(child);
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const dependencies = Layer.mergeAll(
      NodeServices.layer,
      layerThreadManagementMock({
        mayHaveThreadLink: () => Effect.succeed(false),
        getThreadRecords: (id) =>
          id === childId
            ? Ref.get(childState)
            : Effect.succeed(id === parentId ? parent : stranger),
        recoverDelegatedTask: () => Effect.void,
        delegatedTaskResultPending: () => Effect.succeed(false),
        getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
        dispatch: (command) =>
          Effect.gen(function* () {
            yield* Ref.update(commands, (all) => [...all, command]);
            if (command.type === "queued-run.cancel") {
              yield* Ref.update(childState, (projection) => ({
                ...projection,
                runs: projection.runs.map((run) =>
                  run.id === command.runId ? { ...run, status: "cancelled" as const } : run,
                ),
              }));
            }
            return {} as never;
          }),
      }),
      ServerSettings.layerTest(),
      mockProviderRegistry({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    );
    const scope: McpInvocationScope = {
      environmentId: EnvironmentId.make("held-env"),
      requestNamespace: "owner-session",
      thread: {
        threadId: parentId,
        providerSessionId: "owner-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      assert.equal((yield* service.taskStatus(scope, taskId)).status, "held");
      const denied = yield* service
        .cancelTask(
          { ...scope, thread: { ...scope.thread!, threadId: stranger.thread.id } },
          { taskId },
        )
        .pipe(Effect.flip);
      assert.equal(denied.code, "task_not_found");
      assert.deepEqual(yield* Ref.get(commands), []);
      assert.equal(
        (yield* service.cancelTask(scope, { taskId, clientRequestId: "cancel-held" })).status,
        "cancelled",
      );
      yield* service.cancelTask(scope, { taskId, clientRequestId: "cancel-held" });
      const dispatched = yield* Ref.get(commands);
      const cancelled = dispatched.filter((command) => command.type === "queued-run.cancel");
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0]?.runId, queued.id);
      assert.equal(cancelled[0]?.threadId, childId);
      assert.isFalse(dispatched.some((command) => command.type === "thread.stop"));
    }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));
  }),
);

it.effect(
  "delegate_task inherits the latest workflow context by turn-item order when message timestamps tie",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:workflow-order");
      const threadId = ThreadId.make("thread:workflow-order");
      const runId = RunId.make("run:workflow-order:1");
      const rootNodeId = NodeId.make("node:workflow-order:root");
      const originalMessageId = MessageId.make("z-original-review");
      const steerMessageId = MessageId.make("a-steer-review");
      const modelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      };
      const originalContext = {
        version: 1 as const,
        records: [
          {
            version: 1 as const,
            contextId: ComposerContextId.make("ctx_wf_original"),
            label: "original-review",
            kind: "workflow" as const,
            workflowId: WorkflowId.make("wf_def_original"),
            runId: WorkflowRunId.make("wf_original"),
          },
        ],
      };
      const steerContext = {
        version: 1 as const,
        records: [
          {
            version: 1 as const,
            contextId: ComposerContextId.make("ctx_wf_steer"),
            label: "steer-review",
            kind: "workflow" as const,
            workflowId: WorkflowId.make("wf_def_steer"),
            runId: WorkflowRunId.make("wf_steer"),
          },
        ],
      };

      yield* store.apply({
        id: EventId.make("event:wf-order:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId,
          title: "Workflow order",
          branch: null,
          worktreePath: null,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdBy: "user",
          creationSource: "web",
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
        id: EventId.make("event:wf-order:run"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          userMessageId: originalMessageId,
          rootNodeId,
          activeAttemptId: null,
          providerThreadId: null,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          queuePosition: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      // Both user messages share the exact same createdAt; SQLite's (created_at, message_id)
      // order puts a-steer-review BEFORE z-original-review, while turn-item ordinal puts
      // z-original-review (ordinal 1) BEFORE a-steer-review (ordinal 2).
      yield* store.apply({
        id: EventId.make("event:wf-order:msg-original"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: originalMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "Original prompt",
          attachments: [],
          context: originalContext,
          createdBy: "user",
          creationSource: "web",
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:wf-order:msg-steer"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: steerMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "Steer prompt",
          attachments: [],
          context: steerContext,
          createdBy: "user",
          creationSource: "web",
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:wf-order:item-original"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:wf-order:1"),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: originalMessageId,
          inputIntent: "turn_start",
          text: "Original prompt",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* store.apply({
        id: EventId.make("event:wf-order:item-steer"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:wf-order:2"),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: steerMessageId,
          inputIntent: "steer",
          text: "Steer prompt",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const observedContexts = yield* Ref.make<Array<unknown>>([]);
      const workflowsLayer = Layer.mock(WorkflowsService.WorkflowsService)({
        delegate: (_parentThreadId, _commandId, _input, _inherited, _create, context) =>
          Ref.update(observedContexts, (all) => [...all, context]).pipe(
            Effect.as({
              taskId: NodeId.make("task:wf-order:1"),
              childThreadId: ThreadId.make("thread:wf-order:child"),
              status: "running",
            } as never),
          ),
      });
      const dependencies = Layer.mergeAll(
        NodeServices.layer,
        layerThreadManagementMock({
          mayHaveThreadLink: () => Effect.succeed(false),
          hasReceipt: () => Effect.succeed(false),
          getThreadRecords: (id, fields, filter) =>
            store.getThreadRecords(id, fields, filter) as never,
          getThreadShell: (id) => store.getThreadShell(id) as never,
        }),
        ServerSettings.layerTest(),
        mockProviderRegistry({
          getProviders: Effect.succeed([
            {
              instanceId: modelSelection.instanceId,
              driver: ProviderDriverKind.make("codex"),
              label: "Codex",
              enabled: true,
              status: "ready",
              models: [
                {
                  slug: modelSelection.model,
                  name: modelSelection.model,
                  supportsReasoning: true,
                  supportsImages: true,
                  options: [],
                },
              ],
            } as unknown as ServerProvider,
          ]),
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          list: () => Effect.succeed([]),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        workflowsLayer,
      );
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("wf-order-env"),
        requestNamespace: "wf-order-session",
        thread: {
          threadId,
          providerSessionId: "wf-order-session",
          providerInstanceId: modelSelection.instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* service.delegateTask(scope, {
          task: "Review changes",
          clientRequestId: "wf-order-delegate-1",
        });
      }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(dependencies))));

      const seen = yield* Ref.get(observedContexts);
      assert.deepEqual(seen, [steerContext]);
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
);

it.effect(
  "taskStatus falls back past silent wake turns with run labels, excluding monitor-progress runs and preserving council silence",
  () =>
    Effect.gen(function* () {
      const parentThreadId = ThreadId.make("parent-silent-wake");
      const childThreadId = ThreadId.make("child-silent-wake");
      const parentRunId = RunId.make("parent-run-silent-wake");
      const taskId = NodeId.make("task-silent-wake");
      const instanceId = ProviderInstanceId.make("codex");
      const modelSelection = { instanceId, model: "gpt-5.3-codex" };
      const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 4, 3, minute, 0));

      const makeRun = (ordinal: number, userMessageId: MessageId, minute: number) =>
        ({
          id: RunId.make(`child-run-${ordinal}`),
          threadId: childThreadId,
          ordinal,
          userMessageId,
          rootNodeId: NodeId.make(`root-${ordinal}`),
          providerInstanceId: instanceId,
          status: "completed" as const,
          requestedAt: at(minute),
          startedAt: at(minute),
          completedAt: at(minute + 1),
        }) as unknown as OrchestrationV2ThreadProjection["runs"][number];

      const run1 = makeRun(1, MessageId.make("msg-1"), 0);
      const run4 = makeRun(4, MessageId.make("msg-4"), 5);
      const run6 = makeRun(6, MessageId.make("msg-6"), 10);
      const run7MonitorProgress = makeRun(7, MessageId.make("msg-7-monitor"), 15);
      const run8Silent = makeRun(8, MessageId.make("msg-8"), 20);

      const makeAssistantMsg = (
        run: OrchestrationV2ThreadProjection["runs"][number],
        text: string,
      ) => ({
        id: MessageId.make(`asst-${run.ordinal}`),
        threadId: childThreadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        role: "assistant" as const,
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: run.completedAt!,
        updatedAt: run.completedAt!,
      });

      const userMessages = [
        {
          id: MessageId.make("msg-7-monitor"),
          threadId: childThreadId,
          runId: run7MonitorProgress.id,
          nodeId: run7MonitorProgress.rootNodeId,
          role: "user" as const,
          text: "Monitor progress output",
          attachments: [],
          streaming: false,
          createdBy: "system" as const,
          creationSource: "server" as const,
          notification: {
            source: { kind: "monitor" as const },
            outcome: "updated" as const,
            summary: "progress line",
          },
          createdAt: at(15),
          updatedAt: at(15),
        },
      ];

      const runCase = (opts: {
        readonly runs: ReadonlyArray<OrchestrationV2ThreadProjection["runs"][number]>;
        readonly assistantMessages: ReadonlyArray<ReturnType<typeof makeAssistantMsg>>;
        readonly settledResult: string | null;
        readonly seen?: { readonly commands: number; readonly files: ReadonlyArray<string> };
      }) =>
        Effect.gen(function* () {
          const allMessages = [...userMessages, ...opts.assistantMessages];
          const delegated = opts.runs.find((run) => run.delegatedTaskId === taskId) ?? run1;
          const task = {
            id: taskId,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            model: modelSelection.model,
            title: "Child task",
            prompt: "Do work",
            status: delegated.status,
            childThreadId,
            childRunId: delegated.id,
            result: opts.settledResult,
            ...(opts.seen === undefined
              ? {}
              : {
                  seen: {
                    commands: opts.seen.commands,
                    failedCommands: 0,
                    files: opts.seen.files,
                    commits: [],
                    lastCheck: null,
                  },
                }),
            createdAt: at(0),
            updatedAt: at(25),
          };
          const parentProj = {
            thread: {
              id: parentThreadId,
              projectId: ProjectId.make("proj-silent-wake"),
              title: "Lead",
              worktreePath: "/repo",
              branch: "main",
              modelSelection,
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              lineage: {
                rootThreadId: parentThreadId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              deletedAt: null,
            },
            runs: [],
            subagents: [
              task,
              ...opts.runs.flatMap((run) =>
                run.delegatedTaskId === undefined || run.delegatedTaskId === taskId
                  ? []
                  : [{ ...task, id: run.delegatedTaskId, childRunId: run.id }],
              ),
            ],
            contextTransfers: [],
          };
          const childProj = {
            thread: {
              id: childThreadId,
              projectId: ProjectId.make("proj-silent-wake"),
              title: "Child",
              worktreePath: "/repo",
              branch: "main",
              modelSelection,
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              lineage: {
                rootThreadId: parentThreadId,
                parentThreadId,
                relationshipToParent: "subagent" as const,
              },
              deletedAt: null,
            },
            runs: opts.runs,
            messages: allMessages,
            turnItems: [],
            runtimeRequests: [],
            subagents: [],
            providerThreads: [],
            contextTransfers: [],
          };
          const deps = Layer.mergeAll(
            NodeServices.layer,
            layerThreadManagementMock({
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadRecords: (id, _fields, filter) => {
                if (id === parentThreadId) return Effect.succeed(parentProj as never);
                const roles = filter?.messageRoles;
                const runIds = filter?.messageRunIds;
                const messages = allMessages.filter(
                  (m) =>
                    (roles === undefined || roles.includes(m.role)) &&
                    (runIds === undefined || (m.runId !== null && runIds.includes(m.runId))),
                );
                return Effect.succeed({ ...childProj, messages } as never);
              },
              dispatch: () => Effect.succeed({ sequence: 0, storedEvents: [] } as never),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([]),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("env-silent-wake"),
            requestNamespace: "silent-wake-session",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "silent-wake-session",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          return yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.taskStatus(scope, taskId);
          }).pipe(Effect.provide(layerOrchestratorService.pipe(Layer.provide(deps))));
        });

      // A queued task can be cancelled while an earlier task is still writing its reply.
      const cancelled = {
        ...run4,
        status: "cancelled" as const,
        startedAt: null,
        delegatedTaskId: taskId,
      };
      const earlier = { ...run1, completedAt: at(9), delegatedTaskId: NodeId.make("earlier") };
      for (const runs of [
        [earlier, cancelled],
        [earlier, cancelled, run6],
      ]) {
        const status = yield* runCase({
          runs,
          assistantMessages: [
            makeAssistantMsg(earlier, "Earlier reply."),
            makeAssistantMsg(run6, "Another task."),
          ],
          settledResult: null,
        });
        assert.equal(status.status, "cancelled");
        assert.isUndefined(status.latestTerminalRunId);
        assert.isUndefined(status.latestTerminalSummary);
        assert.notEqual(status.latestTerminalStatus, "completed");
      }

      // 1. Positive + negative (monitor-progress exclusion): run 8 is silent, run 7 is a
      // monitor-progress wake with text (must be skipped), run 6 is a real follow-up reply.
      const fallback = yield* runCase({
        runs: [run1, run6, run7MonitorProgress, run8Silent],
        assistantMessages: [
          makeAssistantMsg(run1, "Initial summary."),
          makeAssistantMsg(run6, "All 122 thread-launch tests now pass."),
          makeAssistantMsg(run7MonitorProgress, "Interim monitor update noise."),
        ],
        settledResult: "Initial summary.",
      });
      assert.equal(
        fallback.latestTerminalSummary,
        "[From run #6; latest run #8 had no assistant reply]\n\nAll 122 thread-launch tests now pass.",
      );

      // 2. Negative: if only a monitor-progress run had text between run 1 and silent run 8,
      // omit latestTerminalSummary instead of surfacing monitor-progress noise or empty fallback.
      const monitorOnly = yield* runCase({
        runs: [run1, run7MonitorProgress, run8Silent],
        assistantMessages: [
          makeAssistantMsg(run1, "Initial summary."),
          makeAssistantMsg(run7MonitorProgress, "Interim monitor update noise."),
        ],
        settledResult: "Initial summary.",
      });
      assert.isUndefined(monitorOnly.latestTerminalSummary);

      // 3. Negative: when the latest run has its own assistant reply, return it verbatim with no label.
      const directReply = yield* runCase({
        runs: [run1, run6, run8Silent],
        assistantMessages: [
          makeAssistantMsg(run1, "Initial summary."),
          makeAssistantMsg(run6, "Earlier reply."),
          makeAssistantMsg(run8Silent, "Final reply on run 8."),
        ],
        settledResult: "Initial summary.",
      });
      assert.equal(directReply.latestTerminalSummary, "Final reply on run 8.");

      const revision = { ...run8Silent, delegatedTaskId: NodeId.make("revision") };
      const longReply = yield* runCase({
        runs: [run1, revision],
        assistantMessages: [makeAssistantMsg(revision, "🧭".repeat(15_360))],
        settledResult: "Initial summary.",
      });
      assert.equal(longReply.summary, "Initial summary.");
      assert.equal(longReply.latestTerminalSummary, 'Read task_status({taskId:"revision"}).');
      const silent = makeRun(9, MessageId.make("msg-9"), 22);
      const afterWake = yield* runCase({
        runs: [run1, revision, silent],
        assistantMessages: [makeAssistantMsg(revision, "🧭".repeat(15_360))],
        settledResult: "Initial summary.",
      });
      assert.equal(afterWake.latestTerminalRunId, silent.id);
      assert.equal(afterWake.latestTerminalSummary, 'Read task_status({taskId:"revision"}).');

      // 4. Negative: if the newest prior later run's text is already in summary (run 6), stop
      // there (break, not continue) rather than falling through to an even older run (run 4).
      const duplicateSummary = yield* runCase({
        runs: [run1, run4, run6, run8Silent],
        assistantMessages: [
          makeAssistantMsg(run1, "Initial summary."),
          makeAssistantMsg(run4, "Older follow-up reply."),
          makeAssistantMsg(run6, "All 122 thread-launch tests now pass."),
        ],
        settledResult: "All 122 thread-launch tests now pass.",
      });
      assert.isUndefined(duplicateSummary.latestTerminalSummary);

      // 5. Negative: a completed primary run with tool work (seen) but no assistant text
      // stays exact EMPTY_CHILD_RESULT_TEXT so council silence detection stays intact.
      const silentPrimary = yield* runCase({
        runs: [run1],
        assistantMessages: [],
        settledResult: null,
        seen: { commands: 3, files: ["a.ts"] },
      });
      assert.equal(silentPrimary.summary, "Child task completed without an assistant result.");
    }),
);

it.effect(
  "caps blocking waits at 150 s for Antigravity callers without changing other drivers or shorter explicit timeouts",
  () =>
    Effect.gen(function* () {
      const antigravityInstanceId = ProviderInstanceId.make("antigravity");
      const codexInstanceId = ProviderInstanceId.make("codex");
      const parentThreadId = ThreadId.make("thread-ag-wait-parent");
      const childThreadId = ThreadId.make("thread-ag-wait-child");
      const parentRunId = RunId.make("run-ag-wait-parent");
      const projectId = ProjectId.make("project-ag-wait");
      const taskId = NodeId.make("node:delegated-task:ag-wait-1");

      const runDelegateWait = (input: {
        readonly instanceId: ProviderInstanceId;
        readonly driver: string;
        readonly timeoutMs?: number;
        readonly advanceSeconds: number;
      }) =>
        Effect.gen(function* () {
          const subscribed = yield* Deferred.make<void>();
          const dispatched: string[] = [];
          const task = {
            id: taskId,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: NodeId.make("root-ag-wait"),
            childThreadId,
            driver: ProviderDriverKind.make(input.driver),
            providerInstanceId: input.instanceId,
            origin: "app_owned" as const,
            status: "running" as const,
            title: "Long worker",
            startedAt: DateTime.makeUnsafe(0),
            completedAt: null,
            updatedAt: DateTime.makeUnsafe(0),
          };
          const parentShell = {
            ...liveThreadShell(parentThreadId, { activeRunId: parentRunId }),
            projectId,
            providerInstanceId: input.instanceId,
            modelSelection: { instanceId: input.instanceId, model: "model-a" },
          };
          const deps = Layer.mergeAll(
            NodeServices.layer,
            layerNoScratchFolders,
            layerThreadManagementMock({
              mayHaveThreadLink: () => Effect.succeed(false),
              hasReceipt: () => Effect.succeed(false),
              assertProviderInstanceEnabled: () => Effect.void,
              isProviderInstanceEnabledForProject: () => Effect.succeed(true),
              getThreadShell: (id) =>
                Effect.succeed(
                  id === parentThreadId
                    ? parentShell
                    : { ...liveThreadShell(childThreadId), projectId },
                ),
              getThreadEventSequence: () => Effect.succeed(0),
              recoverDelegatedTask: () => Effect.void,
              delegatedTaskResultPending: () => Effect.succeed(false),
              getThreadRecords: (id) =>
                Effect.succeed(
                  id === parentThreadId
                    ? ({
                        thread: {
                          id: parentThreadId,
                          projectId,
                          providerInstanceId: input.instanceId,
                          modelSelection: { instanceId: input.instanceId, model: "model-a" },
                          runtimeMode: "full-access",
                          interactionMode: "default",
                          worktreePath: null,
                          lineage: {
                            rootThreadId: parentThreadId,
                            parentThreadId: null,
                            relationshipToParent: null,
                          },
                          deletedAt: null,
                          archivedAt: null,
                        },
                        runs: [
                          {
                            id: parentRunId,
                            ordinal: 1,
                            status: "running",
                            rootNodeId: NodeId.make("root-ag-wait"),
                            providerInstanceId: input.instanceId,
                          },
                        ],
                        subagents: [task],
                        contextTransfers: [],
                      } as never)
                    : ({
                        thread: { id: childThreadId, projectId, worktreePath: null },
                        runs: [{ id: RunId.make("run-child-1"), ordinal: 1, status: "running" }],
                        messages: [],
                        turnItems: [],
                        runtimeRequests: [],
                        subagents: [],
                        contextTransfers: [],
                        providerTurns: [],
                        providerThreads: [],
                      } as never),
                ),
              streamStoredEventsFrom: (opts) =>
                opts?.threadId === parentThreadId && opts.eventType === "subagent.updated"
                  ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                      Stream.drain,
                      Stream.concat(Stream.never),
                    )
                  : Stream.never,
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command.type);
                  return {
                    sequence: 1,
                    storedEvents: [{ event: { type: "subagent.updated", payload: task } }],
                  } as never;
                }),
            }),
            ServerSettings.layerTest(),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                {
                  instanceId: input.instanceId,
                  driver: ProviderDriverKind.make(input.driver),
                  enabled: true,
                  installed: true,
                  status: "ready",
                  auth: { status: "authenticated" },
                  models: [{ slug: "model-a", name: "Model A", isCustom: false }],
                } as never,
              ]),
              getModelFailures: Effect.succeed(new Map()),
              refreshInstance: () =>
                Effect.succeed([
                  {
                    instanceId: input.instanceId,
                    driver: ProviderDriverKind.make(input.driver),
                    enabled: true,
                    installed: true,
                    status: "ready",
                    auth: { status: "authenticated" },
                    models: [{ slug: "model-a", name: "Model A", isCustom: false }],
                  } as never,
                ]),
            }),
            Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
              list: () => Effect.succeed([input.instanceId]),
              get: () =>
                Effect.succeed({
                  instanceId: input.instanceId,
                  driver: ProviderDriverKind.make(input.driver),
                  capabilities: {
                    supportedRuntimeModes: [
                      "approval-required",
                      "auto-accept-edits",
                      "full-access",
                    ],
                  },
                } as never),
            }),
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(SecretRequests.SecretRequests)({}),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("env-ag-wait"),
            requestNamespace: "session-ag-wait",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "session-ag-wait",
              providerInstanceId: input.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          return yield* Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const waiting = yield* service
              .delegateTask(scope, {
                task: "Slow work",
                mode: "wait",
                ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
              })
              .pipe(Effect.forkChild);
            yield* Effect.raceFirst(
              Deferred.await(subscribed),
              Fiber.join(waiting).pipe(Effect.asVoid),
            );
            const probe = yield* Fiber.join(waiting).pipe(
              Effect.timeoutOption(Duration.seconds(input.advanceSeconds)),
              Effect.forkChild,
            );
            yield* TestClock.adjust(Duration.seconds(input.advanceSeconds));
            const settled = yield* Fiber.join(probe);
            if (Option.isNone(settled)) yield* Fiber.interrupt(waiting);
            return { settled, dispatched };
          }).pipe(Effect.provide(layerWithProviderStubs.pipe(Layer.provide(deps))));
        });

      // 1. Antigravity caller with default timeoutMs (4m) or explicit 300s returns waitTimedOut at 150s (< 180s Go deadline) with a clear limit notice.
      const agDefault = yield* runDelegateWait({
        instanceId: antigravityInstanceId,
        driver: "antigravity",
        advanceSeconds: 151,
      });
      assert.isTrue(Option.isSome(agDefault.settled));
      if (Option.isSome(agDefault.settled)) {
        assert.isTrue(agDefault.settled.value.waitTimedOut);
        assert.include(
          agDefault.settled.value.notice ?? "",
          "Wait limit 150s. Still running. Completion wakes you.",
        );
      }
      assert.include(agDefault.dispatched, "delegated_task.wake-policy");

      const agExplicitLong = yield* runDelegateWait({
        instanceId: antigravityInstanceId,
        driver: "antigravity",
        timeoutMs: 300_000,
        advanceSeconds: 151,
      });
      assert.isTrue(Option.isSome(agExplicitLong.settled));
      if (Option.isSome(agExplicitLong.settled)) {
        assert.isTrue(agExplicitLong.settled.value.waitTimedOut);
        assert.include(
          agExplicitLong.settled.value.notice ?? "",
          "Wait limit 150s. Still running. Completion wakes you.",
        );
      }

      // 2. Negative: Antigravity caller with a shorter explicit timeout (10s) times out at 10s without claiming the agent's limit ended it.
      const agShort = yield* runDelegateWait({
        instanceId: antigravityInstanceId,
        driver: "antigravity",
        timeoutMs: 10_000,
        advanceSeconds: 11,
      });
      assert.isTrue(Option.isSome(agShort.settled));
      if (Option.isSome(agShort.settled)) {
        assert.isTrue(agShort.settled.value.waitTimedOut);
        assert.notInclude(agShort.settled.value.notice ?? "", "this agent's limit");
      }

      // 3. Negative: Codex caller is NOT capped at 150s (still waiting at 151s).
      const codexDefault = yield* runDelegateWait({
        instanceId: codexInstanceId,
        driver: "codex",
        advanceSeconds: 151,
      });
      assert.isTrue(Option.isNone(codexDefault.settled));

      // 4. waitForThread caps at 150s for local Antigravity waits with a notice.
      const observedWaits: Array<{
        readonly driver: string;
        readonly target: "local";
        readonly timeoutMs: number;
        readonly notice?: string;
      }> = [];
      for (const [instanceId, driver] of [
        [antigravityInstanceId, "antigravity"],
        [codexInstanceId, "codex"],
      ] as const) {
        let lastLocalTimeout = 0;
        const deps = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/unused",
            isScratchProject: () => Effect.succeed(false),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadEventSequence: () => Effect.succeed(0),
            getThreadRecords: (id) =>
              Effect.succeed({
                thread: {
                  ...liveThreadShell(id, { activeRunId: parentRunId }),
                  projectId,
                  providerInstanceId: instanceId,
                  deletedAt: null,
                  archivedAt: null,
                },
                runs: [
                  {
                    id: parentRunId,
                    ordinal: 1,
                    status: "running",
                    providerInstanceId: instanceId,
                    userMessageId: MessageId.make("msg-lead-1"),
                  },
                ],
                messages: [{ id: MessageId.make("msg-lead-1") }],
                subagents: [],
                contextTransfers: [],
              } as never),
            getThreadShell: (id) =>
              Effect.succeed({
                ...liveThreadShell(id, { activeRunId: parentRunId }),
                projectId,
                providerInstanceId: instanceId,
                modelSelection: { instanceId, model: "model-a" },
                deletedAt: null,
                archivedAt: null,
              }),
            getProjectThreadRecords: () =>
              Effect.succeed({
                thread: { id: childThreadId, projectId },
                runs: [{ id: RunId.make("run-child-1"), ordinal: 1, status: "running" }],
              } as never),
            streamStoredEventsFrom: () => Stream.never,
            waitForThread: (req) =>
              Effect.sync(() => {
                lastLocalTimeout = req.timeoutMs;
                // A failed turn whose retry is still due.
                const run = { id: RunId.make("run-child-1"), status: "failed" } as never;
                return { threadId: req.threadId, run, timedOut: true };
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              {
                instanceId,
                driver: ProviderDriverKind.make(driver),
                enabled: true,
                status: "ready",
                models: [{ slug: "model-a", name: "Model A" }],
              } as never,
            ]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([]),
          }),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("env-ag-wait"),
          requestNamespace: "session-ag-wait",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session-ag-wait",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const localRes = yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.waitForThread(scope, { threadId: childThreadId });
        }).pipe(Effect.provide(layerWithProviderStubs.pipe(Layer.provide(deps))));
        assert.include(localRes, { status: "waiting", timedOut: true });
        observedWaits.push({
          driver,
          target: "local",
          timeoutMs: lastLocalTimeout,
          ...(localRes.notice === undefined ? {} : { notice: localRes.notice }),
        });
      }
      assert.deepEqual(observedWaits, [
        {
          driver: "antigravity",
          target: "local",
          timeoutMs: 150_000,
          notice: "Wait limit 150s. Still running.",
        },
        { driver: "codex", target: "local", timeoutMs: 600_000 },
      ]);

      // 5. Single call-start deadline: setup time before waiting counts against the 150 s
      // Antigravity limit, and council's limit notice points at member taskIds instead of "Wait again.".
      for (const firstReady of [false, true]) {
        const subscribed = yield* Deferred.make<void>();
        const councilTasks = [
          NodeId.make("node:delegated-task:council-dl-1"),
          NodeId.make("node:delegated-task:council-dl-2"),
        ];
        let spawned = 0;
        const acknowledged: NodeId[] = [];
        const completed = (id: NodeId) => firstReady && id === councilTasks[0];
        const makeMemberTask = (id: NodeId) => ({
          id,
          threadId: parentThreadId,
          runId: parentRunId,
          parentNodeId: NodeId.make("root-ag-wait"),
          childThreadId: ThreadId.make(`thread-${id}`),
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId: antigravityInstanceId,
          origin: "app_owned" as const,
          status: completed(id) ? "completed" : "running",
          result: completed(id) ? "Answer before deadline." : null,
          title: "Council member",
          startedAt: DateTime.makeUnsafe(0),
          completedAt: completed(id) ? DateTime.makeUnsafe(1) : null,
          updatedAt: DateTime.makeUnsafe(0),
        });
        const tasksById = new Map(councilTasks.map((id) => [id, makeMemberTask(id)]));
        const deps = Layer.mergeAll(
          NodeServices.layer,
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/unused",
            isScratchProject: () => Effect.succeed(false),
          }),
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            hasReceipt: () => Effect.succeed(false),
            assertProviderInstanceEnabled: () => Effect.void,
            isProviderInstanceEnabledForProject: () => Effect.succeed(true),
            getThreadShell: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? {
                      ...liveThreadShell(parentThreadId, { activeRunId: parentRunId }),
                      projectId,
                      providerInstanceId: antigravityInstanceId,
                      modelSelection: { instanceId: antigravityInstanceId, model: "model-a" },
                    }
                  : { ...liveThreadShell(id), projectId },
              ),
            getThreadEventSequence: () => Effect.succeed(0),
            recoverDelegatedTask: () => Effect.void,
            delegatedTaskResultPending: () => Effect.succeed(false),
            getThreadRecords: (id) =>
              Effect.succeed(
                id === parentThreadId
                  ? ({
                      thread: {
                        id: parentThreadId,
                        projectId,
                        providerInstanceId: antigravityInstanceId,
                        modelSelection: { instanceId: antigravityInstanceId, model: "model-a" },
                        runtimeMode: "full-access",
                        interactionMode: "default",
                        worktreePath: "/repo",
                        lineage: {
                          rootThreadId: parentThreadId,
                          parentThreadId: null,
                          relationshipToParent: null,
                        },
                        deletedAt: null,
                        archivedAt: null,
                      },
                      runs: [
                        {
                          id: parentRunId,
                          ordinal: 1,
                          status: "running",
                          rootNodeId: NodeId.make("root-ag-wait"),
                          providerInstanceId: antigravityInstanceId,
                        },
                      ],
                      subagents: [...tasksById.values()],
                      contextTransfers: [],
                    } as never)
                  : ({
                      thread: { id, projectId, worktreePath: null },
                      runs: [
                        {
                          id: RunId.make(`run-${id}`),
                          ordinal: 1,
                          status:
                            firstReady && id === `thread-${councilTasks[0]}`
                              ? "completed"
                              : "running",
                        },
                      ],
                      messages: [],
                      turnItems: [],
                      runtimeRequests: [],
                      subagents: [],
                      contextTransfers: [],
                      providerTurns: [],
                      providerThreads: [],
                    } as never),
              ),
            streamStoredEventsFrom: (opts) =>
              opts?.threadId === parentThreadId && opts.eventType === "subagent.updated"
                ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                    Stream.drain,
                    Stream.concat(Stream.never),
                  )
                : Stream.never,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type === "delegated_task.completion-delivery.acknowledge")
                  acknowledged.push(command.taskId);
                if (command.type === "delegated_task.request") {
                  // Simulate 50 s of member creation/setup before waiting begins.
                  yield* Effect.sleep("50 seconds");
                  const nextId = councilTasks[spawned++] ?? councilTasks[0]!;
                  return {
                    sequence: 1,
                    storedEvents: [
                      { event: { type: "subagent.updated", payload: tasksById.get(nextId)! } },
                    ],
                  } as never;
                }
                return { sequence: 1, storedEvents: [] } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              {
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                installed: true,
                status: "ready",
                auth: { status: "authenticated" },
                models: [{ slug: "model-a", name: "Model A", isCustom: false }],
              } as never,
            ]),
            getModelFailures: Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([antigravityInstanceId]),
            get: () =>
              Effect.succeed({
                instanceId: antigravityInstanceId,
                driver: ProviderDriverKind.make("antigravity"),
                capabilities: {
                  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
                },
              } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeed(Option.some({ id: projectId, workspaceRoot: "/repo" } as never)),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("env-ag-wait"),
          requestNamespace: "session-ag-deadline",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session-ag-deadline",
            providerInstanceId: antigravityInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const councilFiber = yield* service
            .council(scope, {
              question: "Which design?",
              members: [
                { providerInstanceId: antigravityInstanceId, model: "model-a" },
                { providerInstanceId: antigravityInstanceId, model: "model-a" },
              ],
            })
            .pipe(Effect.forkChild);
          // 50 s setup + 100 s remaining wait = 150 s total (NOT 50 + 150 = 200 s).
          yield* TestClock.adjust("50 seconds");
          yield* Deferred.await(subscribed);
          yield* TestClock.adjust("100 seconds");
          const councilResult = yield* Fiber.join(councilFiber);
          assert.include(councilResult.note, "Waited 150 s (this agent's limit)");
          assert.include(councilResult.note, "t3_thread_wait");
          assert.notInclude(councilResult.note, "Wait again.");
          assert.deepEqual(acknowledged, firstReady ? [councilTasks[0]!] : []);
          if (firstReady) {
            assert.equal(councilResult.answers[0]?.answer, "Answer before deadline.");
            assert.notInclude(councilResult.note, taskReference(councilTasks[0]!));
          }
          for (const id of councilTasks.filter((id) => !completed(id))) {
            assert.include(councilResult.note, taskReference(id));
          }
        }).pipe(Effect.provide(layerWithProviderStubs.pipe(Layer.provide(deps))));
      }
    }),
);

describe("sendToThread missing worktree guard", () => {
  it.effect(
    "refuses t3_thread_send when a target worktree is missing and its branch is gone, while allowing recreatable or existing worktrees",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-send-wt-repo-" });
        const nonGitRepoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-send-wt-nongit-" });
        const liveWorktreeDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-send-wt-live-",
        });
        const missingWorktreeDir = `${repoDir}/removed-worktree`;

        const realGitLayer = GitVcsDriver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeServices.layer,
              ServerConfig.layerTest(repoDir, { prefix: "send-missing-wt-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const git = yield* GitVcsDriver.GitVcsDriver;
          const runGit = (args: ReadonlyArray<string>) =>
            git.execute({ operation: "test.setup", cwd: repoDir, args });
          yield* runGit(["init", "-b", "main"]);
          yield* runGit(["config", "user.name", "Test"]);
          yield* runGit(["config", "user.email", "test@example.com"]);
          yield* runGit(["commit", "--allow-empty", "-m", "initial"]);
          yield* runGit(["branch", "t3/still-here"]);
          yield* runGit(["update-ref", "refs/remotes/origin/t3/remote-only", "HEAD"]);
          yield* runGit(["update-ref", "refs/remotes/origin/t3/two-remotes", "HEAD"]);
          yield* runGit(["update-ref", "refs/remotes/upstream/t3/two-remotes", "HEAD"]);
        }).pipe(Effect.provide(realGitLayer));

        const projectId = ProjectId.make("project:send-missing-wt");
        const nonGitProjectId = ProjectId.make("project:send-missing-wt:nongit");
        const parentThreadId = ThreadId.make("thread:send-missing-wt:parent");
        const goneBranchChildId = ThreadId.make("thread:send-missing-wt:gone-branch");
        const twoRemotesChildId = ThreadId.make("thread:send-missing-wt:two-remotes");
        const liveBranchChildId = ThreadId.make("thread:send-missing-wt:live-branch");
        const remoteOnlyBranchChildId = ThreadId.make("thread:send-missing-wt:remote-only");
        const unknownGitChildId = ThreadId.make("thread:send-missing-wt:git-unknown");
        const liveWorktreeChildId = ThreadId.make("thread:send-missing-wt:live-wt");
        const nonGitMissingChildId = ThreadId.make("thread:send-missing-wt:no-branch");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const parentRunId = RunId.make("run:send-missing-wt:parent");
        const sentTo: Array<ThreadId> = [];

        const makeChildShell = (
          id: ThreadId,
          worktreePath: string,
          branch: string | null,
          childProjectId: ProjectId = projectId,
        ): OrchestrationV2ThreadShell =>
          ({
            ...liveThreadShell(id),
            projectId: childProjectId,
            providerInstanceId,
            worktreePath,
            branch,
            lineage: {
              rootThreadId: parentThreadId,
              parentThreadId,
              relationshipToParent: "subagent",
            },
          }) as OrchestrationV2ThreadShell;

        const parentShell: OrchestrationV2ThreadShell = {
          ...liveThreadShell(parentThreadId),
          projectId,
          providerInstanceId,
          worktreePath: repoDir,
          branch: "main",
        };
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [parentThreadId, parentShell],
          [goneBranchChildId, makeChildShell(goneBranchChildId, missingWorktreeDir, "t3/merged")],
          [
            twoRemotesChildId,
            makeChildShell(twoRemotesChildId, missingWorktreeDir, "t3/two-remotes"),
          ],
          [
            liveBranchChildId,
            makeChildShell(liveBranchChildId, missingWorktreeDir, "t3/still-here"),
          ],
          [
            remoteOnlyBranchChildId,
            makeChildShell(remoteOnlyBranchChildId, missingWorktreeDir, "t3/remote-only"),
          ],
          [
            unknownGitChildId,
            makeChildShell(unknownGitChildId, missingWorktreeDir, "t3/unknown", nonGitProjectId),
          ],
          [liveWorktreeChildId, makeChildShell(liveWorktreeChildId, liveWorktreeDir, "t3/live")],
          [nonGitMissingChildId, makeChildShell(nonGitMissingChildId, missingWorktreeDir, null)],
        ]);

        const deps = Layer.mergeAll(
          NodeServices.layer,
          layerThreadManagementMock({
            mayHaveThreadLink: () => Effect.succeed(false),
            getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
            getThreadProjection: (id) =>
              Effect.sync(() => {
                const thread = shells.get(id);
                if (!thread) throw new Error(`unexpected thread ${id}`);
                return {
                  thread,
                  runs:
                    id === parentThreadId
                      ? [
                          {
                            id: parentRunId,
                            threadId: parentThreadId,
                            ordinal: 1,
                            providerInstanceId,
                            status: "running",
                          },
                        ]
                      : [],
                  messages: [],
                  subagents: [],
                  turnItems: [],
                  nodes: [],
                  attempts: [],
                  runtimeRequests: [],
                  providerThreads: [],
                  providerTurns: [],
                  checkpoints: [],
                  contextHandoffs: [],
                  contextTransfers: [],
                } as never;
              }),
            getThreadRecords: (id) =>
              Effect.succeed({
                thread: shells.get(id)!,
                runs:
                  id === parentThreadId
                    ? [
                        {
                          id: parentRunId,
                          threadId: parentThreadId,
                          ordinal: 1,
                          providerInstanceId,
                          status: "running",
                        },
                      ]
                    : [],
                messages: [],
                subagents: [],
                turnItems: [],
                nodes: [],
                attempts: [],
                runtimeRequests: [],
                providerThreads: [],
                providerTurns: [],
                checkpoints: [],
                contextHandoffs: [],
                contextTransfers: [],
              } as never),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed({
                thread: shells.get(id)!,
                runs:
                  id === parentThreadId
                    ? [
                        {
                          id: parentRunId,
                          threadId: parentThreadId,
                          ordinal: 1,
                          providerInstanceId,
                          status: "running",
                        },
                      ]
                    : [],
                messages: [],
                subagents: [],
                turnItems: [],
                nodes: [],
                attempts: [],
                runtimeRequests: [],
                providerThreads: [],
                providerTurns: [],
                checkpoints: [],
                contextHandoffs: [],
                contextTransfers: [],
              } as never),
            sendToThread: (input) =>
              Effect.sync(() => {
                sentTo.push(input.threadId);
                return {
                  delivery: "started" as const,
                  message: {
                    id: input.messageId,
                    notifySenderOnCompletion: input.notifySenderOnCompletion,
                  },
                  run: {
                    id: RunId.make(`run:sent:${input.threadId}`),
                    status: "running" as const,
                  },
                } as never;
              }),
          }),
          ServerSettings.layerTest(),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            getModelFailures: Effect.succeed(new Map()),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([providerInstanceId]),
            get: () =>
              Effect.succeed({
                instanceId: providerInstanceId,
                driver: ProviderDriverKind.make("codex"),
                capabilities: {
                  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
                },
              } as never),
          }),
          Layer.mock(ProjectService.ProjectService)({
            getById: (id) =>
              Effect.succeed(
                Option.some({
                  id,
                  workspaceRoot: id === nonGitProjectId ? nonGitRepoDir : repoDir,
                } as never),
              ),
          }),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(LocalFiles.LocalFileAttachments)({}),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          layerNoScratchFolders,
          realGitLayer,
        );
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("env-send-missing-wt"),
          requestNamespace: "session-send-missing-wt",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "session-send-missing-wt",
            providerInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;

          // 1. Missing worktree + deleted branch -> refused immediately, no run dispatched.
          const goneFailure = yield* service
            .sendToThread(scope, { threadId: goneBranchChildId, message: "Follow up" })
            .pipe(Effect.flip);
          assert.equal(goneFailure.code, "invalid_request");
          assert.include(goneFailure.message, "no longer exists");
          assert.include(goneFailure.message, "t3/merged is gone");
          assert.include(goneFailure.message, "delegate_task");

          // 2. Missing worktree + branch on TWO remotes (ambiguous for git worktree add) -> refused.
          const twoRemotesFailure = yield* service
            .sendToThread(scope, { threadId: twoRemotesChildId, message: "Follow up" })
            .pipe(Effect.flip);
          assert.equal(twoRemotesFailure.code, "invalid_request");
          assert.include(twoRemotesFailure.message, "no longer exists");
          assert.include(twoRemotesFailure.message, "t3/two-remotes is gone");
          assert.include(twoRemotesFailure.message, "delegate_task");

          // 3. Missing non-git worktree (branch: null) -> refused immediately.
          const nonGitFailure = yield* service
            .sendToThread(scope, { threadId: nonGitMissingChildId, message: "Follow up" })
            .pipe(Effect.flip);
          assert.equal(nonGitFailure.code, "invalid_request");
          assert.include(nonGitFailure.message, "no longer exists");
          assert.include(nonGitFailure.message, "delegate_task");
          assert.deepEqual(sentTo, []);

          // 4. Negative: missing worktree whose branch STILL exists locally -> allowed.
          const recreatable = yield* service.sendToThread(scope, {
            threadId: liveBranchChildId,
            message: "Follow up on surviving branch",
          });
          assert.equal(recreatable.delivery, "started");

          // 5. Negative: missing worktree whose branch exists on exactly one remote -> allowed.
          const remoteOnly = yield* service.sendToThread(scope, {
            threadId: remoteOnlyBranchChildId,
            message: "Follow up on single-remote branch",
          });
          assert.equal(remoteOnly.delivery, "started");

          // 6. Negative: git exits non-0/non-1 (not a git repo -> exit 128) -> fails open.
          const unknownGit = yield* service.sendToThread(scope, {
            threadId: unknownGitChildId,
            message: "Follow up when git probe is inconclusive",
          });
          assert.equal(unknownGit.delivery, "started");

          // 7. Negative: existing worktree -> allowed without needing git branch lookup.
          const existing = yield* service.sendToThread(scope, {
            threadId: liveWorktreeChildId,
            message: "Follow up on live worktree",
          });
          assert.equal(existing.delivery, "started");
          assert.deepEqual(sentTo, [
            liveBranchChildId,
            remoteOnlyBranchChildId,
            unknownGitChildId,
            liveWorktreeChildId,
          ]);
        }).pipe(Effect.provide(OrchestratorMcpService.layer.pipe(Layer.provide(deps))));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
